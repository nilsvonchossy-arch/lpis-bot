import type { ClockWarning } from "../clock/clock-math.js";
import { engineConfig } from "../config.js";
import type { GroupRow, PageSnapshot } from "../lpis/model.js";
import type { Clock, Logger, PageAdapter, Result } from "../ports.js";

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
  | { readonly kind: "REGISTERED" | "WAITLISTED"; readonly lv: string }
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

function settled(rows: Groups["rowsByLv"], groups: readonly string[]): FireResult | null {
  for (const lv of groups) {
    const button = rows[lv]?.button;
    const action = button?.verdict === "forbidden" ? button.action : null;
    if (action === "unregister") {
      return { kind: "REGISTERED", lv };
    }
    if (action === "leave-waitlist") {
      return { kind: "WAITLISTED", lv };
    }
  }
  return null;
}

/** Gruppenwahl (04 §7, vereinfacht): erste Wunschgruppe mit Platz, sonst Warteliste der Erstwahl. */
export function chooseTarget(
  job: Pick<FireJob, "groups" | "waitlist">,
  rows: Groups["rowsByLv"],
  tries: ReadonlyMap<string, number>,
): { readonly lv: string; readonly action: "register" | "waitlist" } | null {
  const candidates = job.groups.filter((lv) => {
    const row = rows[lv];
    return row?.button?.verdict === "allowed" && row.button.enabled && (tries.get(lv) ?? 0) < engineConfig.triesPerGroup;
  });
  const seat = candidates.find((lv) => {
    const row = rows[lv] as GroupRow;
    return row.button?.action === "register" && (row.free === null || row.free > 0);
  });
  if (seat) {
    return { lv: seat, action: "register" };
  }
  const first = job.groups[0];
  if (job.waitlist === "firstChoice" && first !== undefined && candidates.includes(first) &&
    rows[first]?.button?.action === "waitlist") {
    return { lv: first, action: "waitlist" };
  }
  return null;
}

function allLocked(rows: Groups["rowsByLv"], groups: readonly string[]): boolean {
  return groups.every((lv) => rows[lv]?.button?.verdict !== "allowed" || rows[lv]?.button?.enabled !== true);
}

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

  /** Behandelt ein gelesenes Dokument; liefert ein Ergebnis, wenn der Lauf endet. */
  async function handle(snapshot: PageSnapshot): Promise<FireResult | null> {
    if (snapshot.kind === "LOGGED_OUT") {
      return { kind: "LOGGED_OUT" };
    }
    if (snapshot.kind === "NO_TABLE") {
      return { kind: "LAYOUT" };
    }
    if (snapshot.kind !== "GROUPS") {
      return null;
    }
    // Ein frisch geladenes Dokument; die Klickantwort (rekursiver Aufruf) ist schon als afterClick vermerkt.
    if (last?.snapshot !== snapshot) {
      last = { snapshot, afterClick: false };
    }
    // B1/L5: Ein mehrdeutiger Button einer Wunschgruppe ist weder Erfolg noch Klickziel; laut abbrechen.
    const unclear = job.groups.find((lv) => snapshot.rowsByLv[lv]?.button?.verdict === "ambiguous");
    if (unclear !== undefined) {
      logger?.log("fire.ambiguous", { lv: unclear });
      return { kind: "CLICK_REFUSED", lv: unclear, reason: "ambiguous-button" };
    }
    const done = settled(snapshot.rowsByLv, job.groups);
    if (done) {
      return done;
    }
    const target = chooseTarget(job, snapshot.rowsByLv, tries);
    if (!target) {
      return allLocked(snapshot.rowsByLv, job.groups) && clock.now() > job.fireAt + engineConfig.giveUpIfLocked
        ? { kind: "NEVER_OPENED" }
        : null;
    }
    // B6 (AC-08): Die Frist gilt auch unmittelbar vor dem Klick, nicht nur vor dem Laden.
    if (clock.now() >= deadline) {
      logger?.log("fire.deadline-before-click", { lv: target.lv });
      return { kind: "GAVE_UP" };
    }
    tries.set(target.lv, (tries.get(target.lv) ?? 0) + 1);
    // Ein Aktionslink lädt per GET eine Bestätigungsseite (S24); das zählt wie ein Seitenaufruf ins Budget (L3).
    const viaLink = snapshot.rowsByLv[target.lv]?.button?.verdict === "link";
    if (viaLink && clock.now() < job.fireAt + engineConfig.openingWindow) {
      loadsInWindow += 1;
    }
    const after = await page.clickAndWait({ snapshotId: snapshot.snapshotId, ...target });
    if (!after.ok && after.error.code === "invalid-state" && after.error.details === "stale-snapshot") {
      // Das Dokument hat sich seit dem Scan geändert, es wurde nicht geklickt (B2): neu laden, Versuch zählt nicht.
      tries.set(target.lv, (tries.get(target.lv) ?? 1) - 1);
      logger?.log("fire.click-stale", { lv: target.lv });
      return null;
    }
    if (!after.ok && after.error.code === "invalid-state") {
      const reason = after.error.details ?? "invalid-state";
      logger?.log("fire.click-refused", { lv: target.lv, action: target.action, reason });
      return { kind: "CLICK_REFUSED", lv: target.lv, reason };
    }
    clicks += 1;
    logger?.log("fire.click", { lv: target.lv, action: target.action, ok: after.ok });
    if (!after.ok || after.value.kind !== "GROUPS") {
      return null;
    }
    last = { snapshot: after.value, afterClick: true };
    const result = settled(after.value.rowsByLv, job.groups);
    // Bestätigungsseite nach einem Aktionslink: im selben Versuch auf dem neuen Dokument weiter (begrenzt durch
    // TRIES_PER_GROUP); nach einem Formular-Klick dagegen erst nach der Retry-Pause neu laden (L3).
    return result ?? (viaLink ? handle(after.value) : null);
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
    if (loaded.ok && loaded.value.kind === "BUSY") {
      loaded = await waitWhileBusy(loaded);
    }
    if (loaded.ok) {
      const result = await handle(loaded.value);
      if (result) {
        return report(result);
      }
    }
    await clock.sleepUntil(nextLoadAt(job.fireAt, started, clock.now(), loadsInWindow));
  }
  return report({ kind: "GAVE_UP" });
}
