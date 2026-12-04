import type { ClockWarning } from "../clock/clock-math.js";
import { engineConfig } from "../config.js";
import type { Classification } from "../lpis/classify.js";
import type { PageSnapshot } from "../lpis/model.js";
import type { Clock, Logger, PageAdapter, Result } from "../ports.js";
import { chooseTarget, evaluateDocument, type DocumentContext } from "./evaluate-document.js";

export { chooseTarget };

export interface FireJob {
  readonly url: string;
  /** Wunschgruppen (LV-Nummern) in Reihenfolge. */
  readonly groups: readonly string[];
  readonly fireAt: number;
  readonly waitlist: "firstChoice" | "none";
  /** Warnungen der Uhrmessung, aus der fireAt stammt (B8); landen unverändert im Bericht. */
  readonly clockWarnings?: readonly ClockWarning[];
}

export type FireResult =
  /** Zeile zeigt Fixplatz bzw. Warteliste; `classification` stammt aus `evaluateDocument` (AC-09, K1.2). */
  | { readonly kind: "REGISTERED" | "WAITLISTED"; readonly lv: string; readonly classification: Classification }
  | { readonly kind: "NEVER_OPENED" | "GAVE_UP" | "LAYOUT" | "LOGGED_OUT" }
  /** Die Klicksperre (oder der In-Page-Klick) hat verweigert: sofort und laut abbrechen, nie wiederholen (L2, L5). */
  | { readonly kind: "CLICK_REFUSED"; readonly lv: string; readonly reason: string };

export interface FireReport {
  readonly result: FireResult;
  readonly loads: number;
  readonly clicks: number;
  /** Tatsächlicher Start des ersten Reloads relativ zu fireAt (Sekunden). */
  readonly firstLoadLate: number | null;
  /** Uhrwarnungen des Laufs (B8), damit sie mit dem Ergebnis angezeigt werden können. */
  readonly clockWarnings: readonly ClockWarning[];
  /** Letztes gelesenes Gruppen-Dokument und ob es die Antwort auf einen Klick war (für classify, AC-09, LB-15). */
  readonly last: { readonly snapshot: Groups; readonly afterClick: boolean } | null;
}

/** Backoff nach Zeit seit fireAt (L3, AC-08); nie unter `minRetryPause`. */
export function retryPause(sinceFire: number): number {
  const step = engineConfig.retryPauses.find(({ until }) => sinceFire < until);
  return Math.max(step?.pause ?? engineConfig.minRetryPause, engineConfig.minRetryPause);
}

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

/**
 * Zeitpunkt des nächsten Seitenaufrufs (L3, AC-08). Grundtakt `retryPause` ab Start des letzten Aufrufs. In den
 * ersten `openingWindow` Sekunden gilt zusätzlich das Budget `openingLoadBudget`: Im Burst (bis zur ersten
 * Pausenstufe, 2 s) höchstens Budget − Reserve Aufrufe, danach verteilen sich die restlichen gleichmäßig bis zum
 * Fensterende; ist das Budget verbraucht, erst nach dem Fenster wieder.
 */
export function nextLoadAt(fireAt: number, lastStarted: number, now: number, loadsInWindow: number): number {
  const since = now - fireAt;
  const paced = lastStarted + retryPause(since);
  const windowEnd = fireAt + engineConfig.openingWindow;
  if (now >= windowEnd) {
    return paced;
  }
  const burstEnd = engineConfig.retryPauses[0]?.until ?? 0;
  const burstLimit = engineConfig.openingLoadBudget - engineConfig.openingLoadReserve;
  if (since < burstEnd && loadsInWindow < burstLimit) {
    return paced;
  }
  const remaining = engineConfig.openingLoadBudget - loadsInWindow;
  if (remaining <= 0) {
    return Math.max(paced, windowEnd);
  }
  return Math.max(paced, now + (windowEnd - now) / (remaining + 1));
}

/**
 * Feuer-Schleife eines Auftrags (04 §6, vereinfacht): wartet bis fireAt, lädt die Seite frisch, klickt über den
 * Adapter (der `checkClick` erzwingt, L1/L2) und wartet sanft (L3, Lastbudget nach AC-08). Eine Warteseite wird
 * auf dem geladenen Dokument abgewartet, ohne neu zu laden (B4, S12). Ein Aufruf nach dem anderen, nie parallel.
 */
export async function runFireLoop(
  job: FireJob,
  page: PageAdapter,
  clock: Clock,
  waitUntil: (deadline: number) => Promise<unknown> = (deadline) => clock.sleepUntil(deadline),
  logger?: Logger,
): Promise<FireReport> {
  await waitUntil(job.fireAt);
  const tries = new Map<string, number>();
  const deadline = job.fireAt + engineConfig.giveUpAfter;
  let loads = 0;
  let loadsInWindow = 0;
  let clicks = 0;
  let firstLoadLate: number | null = null;
  let last: FireReport["last"] = null;
  const report = (result: FireResult): FireReport => {
    logger?.log("fire.finished", { kind: result.kind, loads, clicks });
    return { result, loads, clicks, firstLoadLate, clockWarnings: job.clockWarnings ?? [], last };
  };

  /** Warteseite: dasselbe Dokument erneut lesen (kein Netz), bis die Tabelle steht oder `busyTimeout` abläuft. */
  async function waitWhileBusy(first: Result<PageSnapshot>): Promise<Result<PageSnapshot>> {
    const until = Math.min(clock.now() + engineConfig.busyTimeout, deadline);
    let current = first;
    while (current.ok && current.value.kind === "BUSY" && clock.now() < until) {
      await clock.sleepUntil(Math.min(clock.now() + engineConfig.busyPoll, until));
      current = await page.scan();
    }
    logger?.log("fire.busy-ended", { kind: current.ok ? current.value.kind : current.error.code });
    return current;
  }

  /**
   * Behandelt ein gelesenes Dokument über die einzige Auswertung `evaluateDocument` (K1.2); liefert ein Ergebnis,
   * wenn der Lauf endet. Kein eigener Weg zu einem Endzustand, auch nicht für die Klickantwort.
   */
  async function handle(snapshot: PageSnapshot, context: DocumentContext): Promise<FireResult | null> {
    if (snapshot.kind === "GROUPS") {
      last = { snapshot, afterClick: context === "click-response" };
    }
    const verdict = evaluateDocument(snapshot, job, tries, context, clicks > 0);
    logger?.log("fire.verdict", { context, kind: verdict.kind });
    switch (verdict.kind) {
      case "logged-out":
        return { kind: "LOGGED_OUT" };
      case "layout":
        return { kind: "LAYOUT" };
      case "busy":
        return null;
      case "settled":
        return { kind: verdict.row, lv: verdict.lv, classification: verdict.classification };
      case "refused":
        // L2/L5: mehrdeutige Bedienung oder Anmeldung nur per Link (D-054) — laut abbrechen, nie klicken.
        logger?.log("fire.refused", { lv: verdict.lv, reason: verdict.reason });
        return { kind: "CLICK_REFUSED", lv: verdict.lv, reason: verdict.reason };
      case "none":
        return verdict.allLocked && clock.now() > job.fireAt + engineConfig.giveUpIfLocked ? { kind: "NEVER_OPENED" } : null;
      case "target":
        break;
    }
    if (snapshot.kind !== "GROUPS" || context === "click-response") {
      // Nach einem Klick nie im selben Durchlauf erneut klicken; erst nach der Retry-Pause neu laden (L1, L3).
      return null;
    }
    // B6 (AC-08): Die Frist gilt auch unmittelbar vor dem Klick, nicht nur vor dem Laden.
    if (clock.now() >= deadline) {
      logger?.log("fire.deadline-before-click", { lv: verdict.lv });
      return { kind: "GAVE_UP" };
    }
    tries.set(verdict.lv, (tries.get(verdict.lv) ?? 0) + 1);
    const after = await page.clickAndWait({ snapshotId: snapshot.snapshotId, lv: verdict.lv, action: verdict.action });
    if (!after.ok && after.error.code === "invalid-state" && after.error.details === "stale-snapshot") {
      // Das Dokument hat sich seit dem Scan geändert, es wurde nicht geklickt (B2): neu laden, Versuch zählt nicht.
      tries.set(verdict.lv, (tries.get(verdict.lv) ?? 1) - 1);
      logger?.log("fire.click-stale", { lv: verdict.lv });
      return null;
    }
    if (!after.ok && after.error.code === "invalid-state") {
      const reason = after.error.details ?? "invalid-state";
      logger?.log("fire.click-refused", { lv: verdict.lv, action: verdict.action, reason });
      return { kind: "CLICK_REFUSED", lv: verdict.lv, reason };
    }
    clicks += 1;
    logger?.log("fire.click", { lv: verdict.lv, action: verdict.action, ok: after.ok });
    return after.ok ? handle(after.value, "click-response") : null;
  }

  while (clock.now() < deadline) {
    const started = clock.now();
    firstLoadLate ??= started - job.fireAt;
    let loaded = await page.loadAndScan(job.url);
    loads += 1;
    if (started < job.fireAt + engineConfig.openingWindow) {
      loadsInWindow += 1;
    }
    logger?.log("fire.load", { dt: clock.now() - started, ok: loaded.ok, kind: loaded.ok ? loaded.value.kind : loaded.error.code });
    let context: DocumentContext = "initial";
    if (loaded.ok && loaded.value.kind === "BUSY") {
      loaded = await waitWhileBusy(loaded);
      context = "after-busy";
    }
    if (loaded.ok) {
      const result = await handle(loaded.value, context);
      if (result) {
        return report(result);
      }
    }
    await clock.sleepUntil(nextLoadAt(job.fireAt, started, clock.now(), loadsInWindow));
  }
  return report({ kind: "GAVE_UP" });
}
