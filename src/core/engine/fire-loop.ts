import { safeLogger } from "./safe-logger.js";
import { describeError } from "./describe-error.js";
import type { ClockWarning } from "../clock/clock-math.js";
import { engineConfig } from "../config.js";
import type { Classification } from "../lpis/classify.js";
import type { PageClass, PageSnapshot } from "../lpis/model.js";
import { deadlineAt, isNetworkError, type Clock, type FireLastAnswer, type Logger, type Result } from "../ports.js";
import { chooseTarget, evaluateDocument, type DocumentContext } from "./evaluate-document.js";
import { isUnclearStart, nextLoadAt, retryPause, type CourseTarget, type RequestGate } from "./request-gate.js";

export { chooseTarget, nextLoadAt, retryPause };

export interface FireJob {
  /** Kurs-URL mit Session-Epoche (OR-N3 §1.5). */
  readonly target: CourseTarget;
  /** Wunschgruppen (LV-Nummern) in Reihenfolge. */
  readonly groups: readonly string[];
  /** Anker A der Öffnung (aus der Bindung des Gates); Fenster und Budget liest das Gate selbst (LB-51). */
  readonly fireAt: number;
  /**
   * D-347 A3: Sendezeit des ersten Reloads mit Vorlauf (≤ fireAt; fehlt = fireAt). Vor dem Anker geht höchstens dieser
   * eine Request; kommt seine Antwort vor dem Anker zurück (gesperrt o. Ä.), folgt der nächste erst am Anker.
   */
  readonly sendAt?: number;
  /** Präzises Warten bis zum Anker nach einer frühen Antwort (ClockService.waitPrecisely); sonst grober Schlaf. */
  readonly waitPrecisely?: (deadline: number) => Promise<unknown>;
  readonly waitlist: "firstChoice" | "none";
  /** Warnungen der Uhrmessung, aus der fireAt stammt (B8); landen unverändert im Bericht. */
  readonly clockWarnings?: readonly ClockWarning[];
  /** Bisherige Klicks je Gruppe (aus dem Auftragszustand); zählen über eine Erholung hinweg (D-056). */
  readonly clicksByGroup?: Readonly<Record<string, number>>;
  /** Meldet jeden ausgelösten Klick (der JobRunner führt `clicksByGroup` im Zustand). */
  readonly onClick?: (lv: string) => void;
  /** OR-SESSION-C §3: unerwartete Seite im Feuern (erfolgloser Versuch, normales Backoff); der Runner warnt laut. */
  readonly onUnexpectedPage?: (pageClass: PageClass) => void;
  /** LB-VORLAUF (04 §4.4 Punkt 6): Offset der Uhrmessung (LPIS-Zeit = Engine-Zeit + Offset) für die Messwerte. */
  readonly lpisOffset?: number;
  /** LB-VORLAUF: gewählter Ankunftsversatz des Auftrags (Sekunden relativ zur Öffnung), nur für die Messwerte. */
  readonly arrivalOffset?: number;
}

/** Zustand der ersten Antwort im Feuern (04 §4.4 Punkt 6): Seite offen (Klickziel), gesperrt oder etwas anderes. */
export type FirstAnswerState = "open" | "locked" | "other";

/**
 * LB-VORLAUF (04 §4.4 Punkt 6, Messpflicht): Zeiten eines Laufs, je in Engine-Zeit und LPIS-Zeit (Unix-Sekunden).
 * `null`, wenn der Schritt nicht vorkam. Die Feuer-Schleife schreibt sie als Felder von `fire.finished` in die Timeline.
 */
export interface FireTiming {
  readonly arrivalOffset: number | null;
  readonly lpisOffset: number | null;
  readonly firstSendAt: number | null;
  readonly firstSendLpis: number | null;
  readonly firstAnswerAt: number | null;
  readonly firstAnswerLpis: number | null;
  /** Antwortzeit des ersten Fire-Loads (Antwort − Senden). */
  readonly firstResponseTime: number | null;
  readonly firstAnswerState: FirstAnswerState | null;
  /** D-347 A6: Anker (Standard-Feuerzeitpunkt) und ob die erste Antwort vor ihm ankam. */
  readonly anchorAt: number;
  readonly anchorLpis: number | null;
  readonly firstAnswerBeforeAnchor: boolean | null;
  readonly clickAt: number | null;
  readonly clickLpis: number | null;
  /** Zeit von der Antwort mit dem Klickziel bis zum Start des Klicks (04 §6: Ziel 20–40 ms). */
  readonly timeToClick: number | null;
  /** Antwortzeit auf den ersten Klick (Start bis Antwortseite). */
  readonly clickResponseTime: number | null;
}

type LoggedOutPage = Extract<PageSnapshot, { kind: "LOGGED_OUT" }>;

export type FireResult =
  /** Zeile zeigt Fixplatz bzw. Warteliste; `classification` stammt aus `evaluateDocument` (AC-09, K1.2). */
  | { readonly kind: "REGISTERED" | "WAITLISTED"; readonly lv: string; readonly classification: Classification }
  | { readonly kind: "NEVER_OPENED" | "GAVE_UP" | "LAYOUT" }
  /** GP43 F3 (OR-SESSION-C §3, D-113): zweite unerwartete Seite in Folge ohne Klick → laut anhalten beim Runner. */
  | { readonly kind: "UNEXPECTED_PAGES"; readonly pageClass: PageClass }
  /**
   * Ausgeloggt (Erholung beim Runner). `page`: das positiv erkannte Dokument (Quelle des Belegs, OR-SESSION-C); `null`
   * bei `session-changed` (nie ein Beleg, nur Neuauflösung). `epoch`: Epoche, mit der die Anfrage dieses Dokuments
   * zugelassen wurde (GP43 F2: vor dem `await` festgehalten, nie die beim Melden aktuelle).
   */
  | { readonly kind: "LOGGED_OUT"; readonly page: LoggedOutPage | null; readonly epoch: number | null }
  /** Session-Fehlerbremse ausgelöst (D-049 a): keine Navigation mehr, laut anhalten (L5). */
  | { readonly kind: "SESSION_BRAKE" }
  /** GP11 R1: Der Adapter hat ohne Zulassung möglicherweise geladen (Vertragsbruch): keine Navigation mehr, laut anhalten. */
  | { readonly kind: "UNCLEAR_START" }
  /** Die Klicksperre (oder der In-Page-Klick) hat verweigert: sofort und laut abbrechen, nie wiederholen (L2, L5). */
  | { readonly kind: "CLICK_REFUSED"; readonly lv: string; readonly reason: string };

export interface FireReport {
  readonly result: FireResult;
  readonly loads: number;
  readonly clicks: number;
  /** Tatsächlicher Start des ersten Reloads relativ zu seiner Sollzeit (sendAt, ohne Vorlauf fireAt), Sekunden. */
  readonly firstLoadLate: number | null;
  /** Uhrwarnungen des Laufs (B8), damit sie mit dem Ergebnis angezeigt werden können. */
  readonly clockWarnings: readonly ClockWarning[];
  /** Letztes gelesenes Gruppen-Dokument und ob es die Antwort auf einen Klick war (für classify, AC-09, LB-15). */
  readonly last: { readonly snapshot: Groups; readonly afterClick: boolean } | null;
  readonly lastAnswer?: FireLastAnswer;
  /** LB-VORLAUF (04 §4.4 Punkt 6): Messwerte des Laufs. */
  readonly timing?: FireTiming;
}

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

/**
 * Feuer-Schleife eines Auftrags (04 §6, vereinfacht): wartet bis fireAt, lädt die Seite frisch und klickt, beides nur
 * über das `RequestGate` (einziger Netzweg, gemeinsames L3-Budget, Warteseite ohne neues Laden). Jedes Dokument geht
 * durch `evaluateDocument` (K1.2). Ein Aufruf nach dem anderen, nie parallel.
 */
export async function runFireLoop(
  job: FireJob,
  gate: RequestGate,
  clock: Clock,
  waitUntil: (deadline: number) => Promise<unknown> = (deadline) => clock.sleepUntil(deadline),
  unsafeLogger?: Logger,
): Promise<FireReport> {
  const logger = safeLogger(unsafeLogger);
  const sendAt = Math.min(job.sendAt ?? job.fireAt, job.fireAt);
  await waitUntil(sendAt);
  const tries = new Map<string, number>(Object.entries(job.clicksByGroup ?? {}));
  const clickedEarlier = [...tries.values()].some((count) => count > 0);
  const deadline = job.fireAt + engineConfig.giveUpAfter;
  /** OR-GP18 §2: dieselbe Feuerfrist als Wert für Gate und Adapter. */
  const fireDeadline = deadlineAt(deadline, "fire-deadline");
  const loadsBefore = gate.stats.loads;
  let clicks = 0;
  let firstLoadLate: number | null = null;
  /**
   * D-052 (1): NEVER_OPENED zählt ab der ersten gesperrten **Antwort** (Zeit des Lesens), nicht ab fireAt. Bei 15–35 s
   * Ladezeit gäbe der Bezug fireAt nach dem ersten Load auf, obwohl die Öffnung noch nicht sichtbar sein konnte.
   */
  let firstLockedAt: number | null = null;
  let last: FireReport["last"] = null;
  let lastAnswer: FireLastAnswer = "none";
  /** GP43 F3: unerwartete Seiten in Folge (eine Kursseite setzt zurück). */
  let unexpectedInRow = 0;
  /** LB-VORLAUF (04 §4.4 Punkt 6): Messwerte; `answeredAt` ist die Ankunft des zuletzt gelesenen Dokuments. */
  let answeredAt: number | null = null;
  let firstSendAt: number | null = null;
  let firstAnswerAt: number | null = null;
  let firstAnswerState: FirstAnswerState | null = null;
  let clickAt: number | null = null;
  let timeToClick: number | null = null;
  let clickResponseTime: number | null = null;
  const lpis = (at: number | null) => (at === null || job.lpisOffset === undefined ? null : at + job.lpisOffset);
  const timing = (): FireTiming => ({
    arrivalOffset: job.arrivalOffset ?? null, lpisOffset: job.lpisOffset ?? null,
    firstSendAt, firstSendLpis: lpis(firstSendAt), firstAnswerAt, firstAnswerLpis: lpis(firstAnswerAt),
    firstResponseTime: firstSendAt === null || firstAnswerAt === null ? null : firstAnswerAt - firstSendAt,
    firstAnswerState, anchorAt: job.fireAt, anchorLpis: lpis(job.fireAt),
    firstAnswerBeforeAnchor: firstAnswerAt === null ? null : firstAnswerAt < job.fireAt, clickAt, clickLpis: lpis(clickAt), timeToClick, clickResponseTime,
  });
  const report = (result: FireResult): FireReport => {
    const loads = gate.stats.loads - loadsBefore;
    const measured = timing();
    // LB-VORLAUF: Messwerte als Felder des Schlussereignisses (eine Zeile je Lauf in der Timeline).
    logger?.log("fire.finished", { kind: result.kind, loads, clicks, ...measured });
    return {
      result, loads, clicks, firstLoadLate, clockWarnings: job.clockWarnings ?? [], last,
      ...(result.kind === "GAVE_UP" ? { lastAnswer } : {}),
      timing: measured,
    };
  };

  /**
   * Behandelt ein gelesenes Dokument über die einzige Auswertung `evaluateDocument` (K1.2); liefert ein Ergebnis,
   * wenn der Lauf endet. Kein eigener Weg zu einem Endzustand, auch nicht für die Klickantwort.
   */
  async function handle(snapshot: PageSnapshot, context: DocumentContext, requestEpoch: number): Promise<FireResult | null> {
    if (snapshot.kind === "GROUPS") {
      unexpectedInRow = 0;
      last = { snapshot, afterClick: context === "click-response" };
      // Nur eine explizite Null für jede Wunschgruppe belegt „voll“. Ein neuer Klickkandidat kann bis zum
      // nächsten zulässigen Klick weiter an einem ausgetauschten Button scheitern (Budgetablehnung zählt nicht).
      if (job.groups.length > 0 && job.groups.every((lv) => snapshot.rowsByLv[lv]?.free === 0)) {
        lastAnswer = "full";
      } else if (lastAnswer !== "button-changed" || context === "click-response") {
        lastAnswer = "none";
      }
    }
    const verdict = evaluateDocument(snapshot, job, tries, context, clickedEarlier || clicks > 0);
    logger?.log("fire.verdict", { context, kind: verdict.kind });
    if (firstAnswerState === null && context !== "click-response") {
      firstAnswerAt = answeredAt;
      firstAnswerState = verdict.kind === "target" ? "open" : verdict.kind === "none" && verdict.allLocked ? "locked" : "other";
    }
    switch (verdict.kind) {
      case "logged-out":
        return { kind: "LOGGED_OUT", page: snapshot.kind === "LOGGED_OUT" ? snapshot : null, epoch: requestEpoch };
      case "unexpected":
        logger?.log("fire.unexpected-page", { context, pageClass: verdict.pageClass });
        if (context === "click-response") {
          // B10: Nach einem ausgelösten Klick ohne erkennbare Antwortseite gilt der Ausgang als unklar (kein zweiter Klick).
          return { kind: "CLICK_REFUSED", lv: [...tries.keys()].at(-1) ?? job.groups[0] ?? "", reason: "click-outcome-unknown" };
        }
        if (++unexpectedInRow >= 2) {
          return { kind: "UNEXPECTED_PAGES", pageClass: verdict.pageClass };
        }
        try {
          job.onUnexpectedPage?.(verdict.pageClass);
        } catch (error) {
          logger?.log("fire.notify-failed", { error: describeError(error) });
        }
        return null;
      case "layout":
        return { kind: "LAYOUT" };
      case "busy":
        lastAnswer = "none";
        return null;
      case "settled":
        return { kind: verdict.row, lv: verdict.lv, classification: verdict.classification };
      case "refused":
        // L2/L5: mehrdeutige Bedienung oder Anmeldung nur per Link (D-054) — laut abbrechen, nie klicken.
        logger?.log("fire.refused", { lv: verdict.lv, reason: verdict.reason });
        return { kind: "CLICK_REFUSED", lv: verdict.lv, reason: verdict.reason };
      case "none": {
        if (lastAnswer === "button-changed") lastAnswer = "none";
        if (!verdict.allLocked) {
          return null;
        }
        const lockedAt = clock.now();
        // D-347 A4: Gesperrte Antworten vor dem Anker (Vorlauf) zählen nicht; die Frist beginnt mit der ersten gesperrten
        // Antwort am oder nach dem Anker.
        if (lockedAt < job.fireAt) {
          return null;
        }
        firstLockedAt ??= lockedAt;
        return lockedAt > firstLockedAt + engineConfig.giveUpIfLocked ? { kind: "NEVER_OPENED" } : null;
      }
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
    let after: Result<PageSnapshot>;
    const submitEpoch = job.target.epoch;
    const submitAt = clock.now();
    try {
      // OR-N5 (D-215): Die Antwort eines ausgelösten Klicks hat ihre eigene Frist (Klickstart + navTimeout), auch über die
      // Feuerfrist hinaus; währenddessen kein weiterer Request. Danach gilt der Ausgang als unklar.
      after = await gate.submit({ snapshotId: snapshot.snapshotId, lv: verdict.lv, action: verdict.action }, submitEpoch, fireDeadline);
    } catch (error) {
      // GP2: Eine Ausnahme nach dem Start des Submits kann nach einem ausgelösten Klick kommen: zählen, unklar enden.
      logger?.log("fire.submit-exception", { lv: verdict.lv, error: describeError(error) });
      after = { ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } };
    }
    if (!after.ok && after.error.code === "invalid-state" && after.error.details === "session-brake") {
      return { kind: "SESSION_BRAKE" };
    }
    if (!after.ok && after.error.code === "invalid-state" && after.error.details === "session-changed") {
      // N2 (LB-40b-N3): Session erneuert, Klick vor dem Auslösen abgelehnt; der Runner löst die URL neu auf.
      tries.set(verdict.lv, (tries.get(verdict.lv) ?? 1) - 1);
      logger?.log("fire.session-changed", { lv: verdict.lv, at: "submit" });
      return { kind: "LOGGED_OUT", page: null, epoch: null };
    }
    if (!after.ok && (after.error.code === "timeout" || after.error.code === "invalid-state") && after.error.details === "late-start") {
      // F5 (OR-N3 §1.6): Frist zwischen Prüfung und Zulassung verstrichen. Sicherer Abbruch vor dem Klick: kein Klick
      // gezählt, kein Unknown; der nächste Versuch folgt dem Takt (hier endet die Schleife an der Frist).
      tries.set(verdict.lv, (tries.get(verdict.lv) ?? 1) - 1);
      logger?.log("fire.click-skipped", { lv: verdict.lv, reason: "late-start" });
      return null;
    }
    if (!after.ok && after.error.code === "invalid-state" &&
      (after.error.details === "stale-snapshot" || after.error.details === "button-changed" || after.error.details === "budget")) {
      // Bei Änderung von Dokument oder Knoten (B2/B9) und bei erschöpftem Budget geht der nächste Load über das Gate.
      // In diesen Fällen wurde kein Klick ausgelöst.
      tries.set(verdict.lv, (tries.get(verdict.lv) ?? 1) - 1);
      if (after.error.details !== "budget") {
        lastAnswer = after.error.details === "button-changed" ? "button-changed" : "none";
      }
      logger?.log("fire.click-skipped", { lv: verdict.lv, reason: after.error.details });
      return null;
    }
    if (!after.ok && (after.error.code === "busy" ||
      (after.error.code === "invalid-state" && after.error.details !== "click-outcome-unknown"))) {
      const reason = after.error.details ?? after.error.code;
      logger?.log("fire.click-refused", { lv: verdict.lv, action: verdict.action, reason });
      return { kind: "CLICK_REFUSED", lv: verdict.lv, reason };
    }
    clicks += 1;
    if (clickAt === null) {
      clickAt = submitAt;
      timeToClick = answeredAt === null ? null : submitAt - answeredAt;
      clickResponseTime = clock.now() - submitAt;
    }
    answeredAt = clock.now();
    job.onClick?.(verdict.lv);
    logger?.log("fire.click", { lv: verdict.lv, action: verdict.action, ok: after.ok });
    // Nach Übertragungsfehlern oder weiterem BUSY kann der Submit weiterhin verarbeitet werden (B7/B10).
    if (!after.ok || after.value.kind === "BUSY") {
      return { kind: "CLICK_REFUSED", lv: verdict.lv, reason: "click-outcome-unknown" };
    }
    return handle(after.value, "click-response", submitEpoch);
  }

  while (clock.now() < deadline) {
    if (gate.nextAt() >= deadline) {
      // Nach der Frist wird nicht mehr geladen (AC-08: Aufgabe nach 120 s).
      await clock.sleepUntil(deadline);
      break;
    }
    if (gate.stats.loads > loadsBefore && clock.now() < job.fireAt) {
      // D-347 A3 (L3): Die Vorlauf-Antwort kam vor dem Anker zurück. Kein zweiter Request vor dem Anker; ab ihm gilt der
      // normale Burst/Backoff wie ohne Vorlauf (der nächste Reload kommt wie der Standard bei +20 ms an).
      logger?.log("fire.wait-anchor", { remaining: job.fireAt - clock.now() });
      await (job.waitPrecisely ?? ((deadline: number) => clock.sleepUntil(deadline)))(job.fireAt);
      continue;
    }
    const busyBefore = gate.stats.loads;
    const loadEpoch = job.target.epoch;
    const loaded = await gate.load(job.target, "fire", fireDeadline);
    const started = gate.lastStartedAt;
    firstLoadLate ??= started - sendAt;
    answeredAt = clock.now();
    if (gate.stats.loads > busyBefore) {
      // Nur ein tatsächlich gestarteter Fire-Load zählt als Sendezeit (nicht der Start einer früheren Vorbereitung).
      firstSendAt ??= started;
    }
    logger?.log("fire.load", { dt: clock.now() - started, ok: loaded.ok, kind: loaded.ok ? loaded.value.kind : loaded.error.code });
    if (!loaded.ok && loaded.error.code === "invalid-state" && loaded.error.details === "session-brake") {
      return report({ kind: "SESSION_BRAKE" });
    }
    if (isUnclearStart(loaded)) {
      return report({ kind: "UNCLEAR_START" });
    }
    if (!loaded.ok && loaded.error.code === "invalid-state" && loaded.error.details === "session-changed") {
      // N2: Die alte Kurs-URL wird nicht geladen; der Runner löst sie neu auf (laut und weiter).
      logger?.log("fire.session-changed", { at: "load" });
      return report({ kind: "LOGGED_OUT", page: null, epoch: null });
    }
    const context: DocumentContext = gate.lastSettledBusy ? "after-busy" : "initial";
    if (gate.stats.loads === busyBefore) {
      // Auch die kleinere Gate-Frist beendet die Schleife bei belegtem Nichtstart.
      if (!loaded.ok && loaded.error.code === "timeout" && loaded.error.details === "late-start") break;
      // Das Gate hat nicht geladen (belegt); nicht in eine Schleife ohne Pause laufen.
      const now = clock.now();
      if (now >= deadline) break;
      await clock.sleepUntil(Math.min(deadline, now + engineConfig.minRetryPause));
      continue;
    }
    if (loaded.ok) {
      const result = await handle(loaded.value, context, loadEpoch);
      if (result) {
        return report(result);
      }
    } else {
      lastAnswer = isNetworkError(loaded) ? "network" : "none";
    }
  }
  return report({ kind: "GAVE_UP" });
}
