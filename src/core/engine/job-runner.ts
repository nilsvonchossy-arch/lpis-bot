import { safeLogger } from "./safe-logger.js";
import type { ClockService, MeasuredSync } from "../clock/clock-service.js";
import { clockConfig, engineConfig, maxSessionTtl, type SessionTtlMode } from "../config.js";
import type { PageClass, PageSnapshot } from "../lpis/model.js";
import { evidenceClass, logoutEvidence, type LogoutEvidence } from "../lpis/session-evidence.js";
import type { ExactInstant, Opening } from "../lpis/opening.js";
import { deadlineAt, earlier, expired, isNetworkError, type Clock, type Deadline, type EngineEventSink, type FireLastAnswer, type Logger, type PageAdapter, type PortError, type Result } from "../ports.js";
import { evaluateDocument } from "./evaluate-document.js";
import type { FireGateHandle, FireRelease } from "./fire-gate.js";
import { runFireLoop, type FireReport } from "./fire-loop.js";
import { OpeningBinding, OpeningRegister, type OpeningAnchor } from "./opening-binding.js";
import { isUnclearStart, RequestGate, type CourseTarget } from "./request-gate.js";
import { openingKey, type OpeningKey, type SessionBrake } from "./session-brake.js";
import { clickSignatures, liveSignatureWarning, type ClickMode, type ClickSignature } from "../lpis/click-signatures.js";
import type { Classification, WaitlistPosition } from "../lpis/classify.js";
import { describeError } from "./describe-error.js";
import { jobArrivalOffset } from "../clock/clock-math.js";
import {
  initialJobState, isTerminal, transitionJob, type AttentionReason, type JobEvent, type JobOutcome, type JobPhase, type JobState,
} from "./job-machine.js";
import type { LoginRequest, SessionManager } from "./session-manager.js";

/** Ein Auftrag (04 §1): Planpunkt, Wunschgruppen in Reihenfolge, Wartelistenregel, Öffnung (LPIS-Zeit, optional). */
export interface JobSpec {
  readonly id: string;
  readonly sppId: string;
  readonly groups: readonly string[];
  readonly waitlist: "firstChoice" | "none";
  /** Exakte Öffnung (manuell oder Test, nur über `exactInstant`, D-047); sonst der minutengenaue Seitenwert. */
  readonly opensAt?: ExactInstant | null;
  /**
   * LB-VORLAUF (D-346): Ankunftsversatz dieses Auftrags in Sekunden relativ zur Öffnung, −3 s … +0,02 s
   * (`arrivalOffsetRange`). Ohne Angabe gilt `clockConfig.arrivalOffset` (−2 s, D-348). Alle Aufträge einer Öffnung teilen
   * einen Anker (D-128): Der Scheduler lehnt einen abweichenden Wert in derselben bekannten Öffnung laut ab.
   */
  readonly arrivalOffset?: number | null;
}

/** Zeitplan eines Laufs in Sekunden (04 §5, §10); Standard aus `engineConfig`, kürzer nur in Tests. */
export interface JobTimeline {
  readonly preflightBefore: number;
  readonly keepaliveEvery: number;
  readonly finalSyncBefore: number;
  /** Angenommene Session-Lebensdauer (Standard `engineConfig.sessionTtl`), für die Prüfung bei FINAL_SYNC (D-048). */
  readonly sessionTtl?: number;
  readonly earlyRenewLead?: number;
  /** D-098 Punkt 1/5: Ablaufmodell (Standard `engineConfig.sessionTtlMode`). */
  readonly sessionTtlMode?: SessionTtlMode;
}

/** Was der JobRunner von der Uhr braucht; der Scheduler reicht eine geteilte Messung für alle Aufträge durch. */
export type JobClock = Pick<ClockService, "fireAt" | "waitPrecisely"> & {
  /** Frist auch bei Wiederverwendung einer Messung, falls zuerst auf eine laufende Messung gewartet wird. */
  current(deadline: Deadline, signal?: AbortSignal): Promise<MeasuredSync>;
  /** OR-GP18 §2.2, PR-43 A1: Messung mit Pflichtfrist als `Deadline` (Engine-Uhr), keine Zahl, keine Überladung. */
  measure(deadline: Deadline, signal?: AbortSignal): Promise<MeasuredSync>;
  /** Letzte Messung ohne neue (LB-51: erste Schätzung der Öffnung auf der Engine-Uhr); fehlt sie, gilt Offset 0. */
  readonly latest?: MeasuredSync | null;
};

export interface JobRunnerDeps {
  readonly clock: Clock;
  readonly page: PageAdapter;
  readonly session: SessionManager;
  readonly clockService: JobClock;
  readonly sink?: EngineEventSink;
  readonly logger?: Logger;
  readonly timeline?: JobTimeline;
  /** Andere aktive Aufträge desselben Planpunkts (L6); der Scheduler liefert sie, Standard: keine. */
  readonly conflicts?: () => readonly string[];
  /**
   * Versatz des gesamten Fristankers in Sekunden (nur Tests). Er verschiebt Freigabe, Gate-Fenster, Feuer-Schleife und
   * Erholung gemeinsam (R2); die Auslösereihenfolge bei gleicher Öffnung ordnet der Wartepunkt (`fireGate`, D-109).
   */
  readonly fireOffset?: number;
  /** Gemeinsamer Wartepunkt je Öffnung (D-109, AC-10), vom Scheduler; ohne ihn wartet der Auftrag allein präzise. */
  readonly fireGate?: FireGateHandle;
  /**
   * Register der Öffnungen (Zählfenster Z und Anker A je OpeningKey, LB-51), vom Scheduler für alle Aufträge der Session
   * geteilt; ohne ihn ein eigenes Register für diesen Auftrag.
   */
  readonly openings?: OpeningRegister;
  /** Stopp durch den Nutzer (Scheduler.stop); direkt nach der Freigabe geprüft, dann kein Request (A3). */
  readonly stopRequested?: () => boolean;
  /**
   * LB-40c-A-N4 (OR-HOST §3, D-191): Stopp-Signal des Auftrags. Löst es aus, enden alle Wartestellen sofort (Schlaf,
   * Uhrmessung, präzises Warten, Wartepunkt), die Zulassung lehnt jede Navigation ab, und es gibt keine Erholung und
   * kein Login-Fenster mehr. Eine schon gesendete Anfrage läuft zu Ende; danach folgt nichts.
   */
  readonly stopSignal?: AbortSignal;
  /** Wird bei jedem Zustandswechsel gerufen (Scheduler: Belegung der Planpunkte für L6). */
  readonly onPhase?: (phase: JobPhase) => void;
  /** Erzeugt nach einem Tab-Absturz einen neuen Tab (AC-29); ohne diese Funktion bleibt der Fehler bestehen. */
  readonly recreatePage?: () => PageAdapter;
  /** Session-Fehlerbremse über alle Tabs (D-049 a), vom Scheduler geteilt. */
  readonly brake?: SessionBrake;
  /**
   * LB-28b/D-114 (LB-40c-A): Klickmodus des Tabs für die Signaturwarnung beim Scharfschalten (Standard `live`, also
   * laut, wenn eine erkundete Signatur fehlt). Die Klicksperre selbst bleibt in der Feuer-Schleife.
   */
  readonly clickMode?: ClickMode;
  /** Bekannte Klicksignaturen (Standard: `clickSignatures`); nur Tests setzen sie. */
  readonly signatures?: readonly ClickSignature[];
  /**
   * E-031 (D-172): Platz für einen weiteren Auftrag dieser Öffnung (höchstens `maxJobsPerOpening`). Der Scheduler
   * vergibt ihn; `false` = voll (laut ablehnen, nicht scharf, kein weiterer Load).
   */
  readonly claimOpening?: (key: OpeningKey) => boolean;
}

export interface JobRunReport {
  readonly state: JobState;
  readonly phases: readonly JobPhase[];
  readonly fire: FireReport | null;
}

/** Kurs-URL eines Planpunkts im aktuellen Session-Pfad (LpisNavigator, vereinfacht). */
export const courseUrl = (baseUrl: string, sppId: string) => `${baseUrl}DLVO?SPP=${encodeURIComponent(sppId)}`;

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;
type LoggedOut = Extract<PageSnapshot, { kind: "LOGGED_OUT" }>;

/**
 * D-347 A3: Sendezeit des ersten Reloads. Ohne Vorlauf (oder Anker ohne Vorlauf: geschätzt, „Jetzt anmelden“) genau der
 * Anker; mit Vorlauf um den Unterschied zum Standard-Ankunftsversatz früher (−2 s → 2,02 s vor dem Anker).
 */
export function sendTimeOf(anchor: Pick<OpeningAnchor, "start" | "arrivalOffset">): number {
  const arrival = anchor.arrivalOffset;
  const anchorArrival = clockConfig.arrivalOffsetMax;
  return arrival === undefined || arrival === anchorArrival ? anchor.start : anchor.start + (arrival - anchorArrival);
}

/** Endzustand aus Feuer-Schleife und Klassifikation der Zielzeile (K7-3, AC-09). */
export function outcomeOf(fire: FireReport): { outcome: JobOutcome; lv: string | null; alert: string | null; position?: WaitlistPosition | null } {
  const { result, last } = fire;
  switch (result.kind) {
    case "REGISTERED":
    case "WAITLISTED": {
      // Die Einstufung stammt aus der einzigen Auswertung `evaluateDocument` (K1.2); hier nur Abbildung.
      const { classification } = result;
      const outcome: JobOutcome = classification.kind === "NOT_REGISTERED_RETRY" ? "UNCLEAR" : classification.kind;
      return { outcome, lv: result.lv, alert: classification.alert, position: positionOf(classification) };
    }
    case "NEVER_OPENED":
    case "GAVE_UP":
      return { outcome: result.kind, lv: null, alert: last?.snapshot.alert ?? null };
    case "LAYOUT":
      return { outcome: "UNCLEAR", lv: null, alert: null };
    case "CLICK_REFUSED":
      return { outcome: "UNCLEAR", lv: result.lv, alert: last?.snapshot.alert ?? null };
    case "SESSION_BRAKE":
    case "UNCLEAR_START":
    case "UNEXPECTED_PAGES":
      // Wird vom JobRunner vorher als NEEDS_ATTENTION behandelt; hier nur als letzter Ausweg laut.
      return { outcome: "UNCLEAR", lv: null, alert: null };
    case "LOGGED_OUT":
      // Wird vom JobRunner vorher über die Session-Erholung behandelt; hier nur als letzter Ausweg laut.
      return { outcome: "UNCLEAR", lv: null, alert: null };
  }
}

/**
 * Zeigt die Seite eine andere konkrete Öffnung als erwartet? Ohne Seitenwert kein Widerspruch. Eine Stelle für erste
 * Seite, Preflight/Keepalive und Erholung (GP15 F1, GP3 F4); strenger Vergleich wie bisher in `checkPage`.
 */
function openingDiffers(expected: Opening, page: Opening | null): boolean {
  return page !== null && page !== expected;
}

/** LB-41/D-114 (LB-40c-A): Wartelistenposition aus der Klassifikation; ohne Positionsfeld `null` (laut und weiter). */
function positionOf(classification: Classification): WaitlistPosition | null {
  return classification.kind === "WAITLISTED" ? classification.position : null;
}

/**
 * JobRunner (04 §5, §6, §9): führt einen Auftrag durch die Zustände des Auftragsautomaten. Jeder Übergang geht durch
 * `transitionJob`; abgelehnte Übergänge werden laut gemeldet (L5). Bei ausgeloggter Seite: Session-Erholung über den
 * SessionManager (stiller Re-Login, neuer Session-Pfad, Kurs-URL neu), dann weiter. Der JobRunner löst nie selbst
 * einen Login aus und meldet nie ab (L2/L4).
 */
/**
 * OR-GP18 §2.4 (LB-40c-A-N5): Der Auftrag ist schon laut beendet (Session-Einstieg nach der Feuerfrist); wird bis an den
 * Rand von `runJob` durchgereicht, damit kein Pfad danach noch lädt.
 */
class JobEnded extends Error {
  constructor() {
    super("Auftrag beendet");
    this.name = "JobEnded";
  }
}

/** Abbruch eines Laufs durch den Nutzer (Entschärfen); wird bis an den Rand von `runJob` durchgereicht. */
class JobStopped extends Error {
  constructor() {
    super("Auftrag gestoppt");
    this.name = "JobStopped";
  }
}

export async function runJob(spec: JobSpec, deps: JobRunnerDeps): Promise<JobRunReport> {
  const { session } = deps;
  const logger = safeLogger(deps.logger);
  const stopSignal = deps.stopSignal;
  const isStopped = (): boolean => stopSignal?.aborted === true || deps.stopRequested?.() === true;
  /**
   * OR-HOST §3: Jede Wartestelle endet sofort mit dem Stopp (Wurf `JobStopped`, gefangen am Rand von runJob). `start`
   * wird nach dem Stopp gar nicht erst aufgerufen (keine Messung, kein Login, kein Schlaf mehr).
   */
  const untilStopped = <T>(start: () => Promise<T>): Promise<T> => {
    if (isStopped()) {
      return Promise.reject(new JobStopped());
    }
    const promise = start();
    if (stopSignal === undefined) {
      return promise;
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new JobStopped());
      stopSignal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => { stopSignal.removeEventListener("abort", onAbort); resolve(value); },
        (error: unknown) => { stopSignal.removeEventListener("abort", onAbort); reject(error); },
      );
    });
  };
  /** Uhr und Uhrdienst des Laufs mit Stopp-Wirkung; das Gate behält die rohe Uhr (Abwarten nach einem Klick bleibt). */
  const clock: Clock = { now: () => deps.clock.now(), sleepUntil: (deadline, signal) => untilStopped(() => deps.clock.sleepUntil(deadline, signal)) };
  const clockService: JobClock = {
    measure: (deadline) => untilStopped(() => deps.clockService.measure(deadline, stopSignal)),
    current: (deadline) => untilStopped(() => deps.clockService.current(deadline, stopSignal)),
    fireAt: (opensAt, sync, fireUrl, arrivalOffset) => deps.clockService.fireAt(opensAt, sync, fireUrl, arrivalOffset),
    waitPrecisely: (deadline) => untilStopped(() => deps.clockService.waitPrecisely(deadline)),
    get latest() {
      return deps.clockService.latest ?? null;
    },
  };
  /** Nach dem Stopp keine Erholung, kein Login-Fenster, keine neue URL. */
  const stopGuard = (): void => {
    if (isStopped()) {
      throw new JobStopped();
    }
  };
  const timeline = deps.timeline ?? engineConfig;
  let state = initialJobState;
  const phases: JobPhase[] = [];
  let fire: FireReport | null = null;
  let releaseRenewalBarrier: (() => void) | undefined;

  const notify = (level: "info" | "result" | "alarm", code: string) => {
    try {
      deps.sink?.report({ kind: "notify", source: "job", jobId: spec.id, level, code });
    } catch (error) {
      logger?.log("job.sink-failed", { error: describeError(error) });
    }
  };
  const ttlMode: SessionTtlMode = timeline.sessionTtlMode ?? engineConfig.sessionTtlMode;
  const requestedTtl = timeline.sessionTtl ?? engineConfig.sessionTtl;
  const ttl = Number.isFinite(requestedTtl) && requestedTtl > 0 ? Math.min(requestedTtl, maxSessionTtl) : engineConfig.sessionTtl;
  if (ttl !== requestedTtl) {
    logger?.log("job.session-ttl-capped", { job: spec.id, requested: requestedTtl, ttl });
    notify("info", "job.session-ttl-capped");
  }
  const step = (event: JobEvent): boolean => {
    const result = transitionJob(state, event);
    if (!result.ok) {
      logger?.log("job.rejected", { ...result.error, problems: "problems" in result.error ? result.error.problems.join(",") : "" });
      notify("alarm", result.error.code === "guard-failed" ? "job.guard-failed" : "job.invalid-transition");
      return false;
    }
    state = result.state;
    // Der Klickzähler ist kein Phasenwechsel (FIRING bleibt FIRING); nur echte Übergänge in die Historie.
    if (event.type !== "clicked") {
      phases.push(state.phase);
    }
    // OR-HOST §3 (b), D-193: jeder Übergang synchron (FIRING vor der Zulassung des ersten Feuer-Loads); der Klickzähler
    // ist kein Phasenwechsel. Der Rückruf unterbricht die Engine nie (Fehler nur protokolliert).
    if (event.type !== "clicked") {
      try {
        deps.onPhase?.(state.phase);
      } catch (error) {
        logger?.log("job.on-phase-failed", { phase: state.phase, error: describeError(error) });
      }
    }
    for (const effect of result.effects) {
      if (effect.type === "notify") {
        notify(effect.level, effect.code);
      }
    }
    return true;
  };
  const done = (): JobRunReport => ({ state, phases, fire });
  /**
   * N3-Aufruf (LB-28b, D-098/D-114): Beim Scharfschalten je Zielaktion prüfen, ob eine erkundete Klicksignatur bekannt
   * ist; sonst Alarm vor dem Feuern. Gibt keinen Klick frei (die Sperre in der Feuer-Schleife bleibt).
   */
  const warnSignatures = (): void => {
    const actions = spec.waitlist === "none" ? (["register"] as const) : (["register", "waitlist"] as const);
    const codes = new Set(actions.map((action) => liveSignatureWarning(deps.clickMode ?? "live", action, deps.signatures ?? clickSignatures)));
    for (const code of codes) {
      if (code !== null) {
        logger?.log("job.signature-warning", { code });
        notify("alarm", code);
      }
    }
  };
  /** E-031: Platz in der Öffnung beim Scharfschalten (Schlüssel aus der Bindung bzw. `opensAt`); voll → laut, kein Arm. */
  const claimOpening = (opensAt: Opening): boolean => {
    const key = binding.key ?? openingKey(opensAt, spec.id);
    if (!deps.claimOpening || deps.claimOpening(key)) {
      return true;
    }
    logger?.log("scheduler.opening-full", { job: spec.id, key, limit: engineConfig.maxJobsPerOpening });
    notify("alarm", "job.opening-full");
    return false;
  };

  /**
   * LB-51 (OR-N3 §1.1): Eine Bindung je Runner, vor jedem Load. Mit `opensAt` steht der Schlüssel `opens:<opensAt>` samt
   * Zählfenster Z jetzt fest (Schätzung: LPIS-Zeit, bis die erste Uhrmessung sie umrechnet). Ohne `opensAt` legt die
   * erste Seite den Schlüssel einmal fest (`opens:` aus dem Seitenwert oder `now:` für „Jetzt anmelden“); ein Wechsel
   * ist ausgeschlossen.
   */
  const openings = deps.openings ?? new OpeningRegister(clock, logger, deps.sink);
  const explicit = spec.opensAt ?? null;
  // Erste Schätzung E auf der Engine-Uhr: LPIS-Zeit − letzter bekannter Offset (ohne Messung 0; eine spätere Messung
  // außerhalb von Z erweitert Z laut).
  const estimateOf = (lpis: number) => lpis - (clockService.latest?.offset ?? 0);
  const binding = new OpeningBinding(openings, explicit === null ? null : openingKey(explicit, spec.id),
    explicit === null ? undefined : estimateOf(explicit));

  // Tab-Absturz beim Laden (AC-29): neuen Tab erzeugen und über das Gate fortsetzen. Ein möglicher Klick beim
  // Absturz zählt und beendet den Lauf unklar (B10). Jede Navigation dieses
  // Auftrags läuft über ein einziges RequestGate (L3.1/L3.2); den PageAdapter selbst ruft der JobRunner nie auf.
  const gate = new RequestGate(deps.page, deps.clock, binding, {
    stopped: isStopped,
    ...(logger ? { logger } : {}),
    onCrash: () => {
      if (!deps.recreatePage) {
        return null;
      }
      if (!step({ type: "tabCrashed" })) {
        notify("info", "job.tab-recreated");
      }
      return deps.recreatePage();
    },
    ...(deps.brake ? { brake: { brake: deps.brake, jobId: spec.id } } : {}),
    session,
    // OR-SESSION-E (R2-Rest): Beleg nach Fristablauf wird aufgezeichnet (synchron, fristunabhängig); der Login folgt mit
    // demselben Beleg beim nächsten Session-Einstieg dieses Auftrags.
    evidenceUsable: () => !session.foreignProtection(spec.id),
    onLateLogout: (page, requestEpoch) => {
      const evidence = logoutEvidence(page, requestEpoch);
      // LB-OBS1 (D-284): Belegereignis mit der Klasse (nur Auswahlwert, P-003), auch für den späten Beleg.
      if (evidence !== null) logger?.log("session.logout-observed", { evidence: evidenceClass(page) ?? evidence.evidence, phase: state.phase, late: true });
      if (evidence !== null && session.reportEvidence(evidence, spec.id)) {
        lateEvidence = evidence;
      }
    },
  });

  /**
   * OR-HOST §3: Jeder Load des Runners über das Gate. Lehnt die Zulassung wegen des Stopps ab (nichts gestartet), endet
   * der Lauf still über den Stopp; ein Ergebnis einer schon gesendeten Anfrage wird angenommen, danach folgt nichts.
   */
  /**
   * GP43 F2 (OR-SESSION-C §1): Epoche, mit der die Anfrage einer gelesenen Seite zugelassen wurde – vor dem `await`
   * festgehalten und an die Seite gebunden. Ein Beleg trägt nur diese Epoche, nie die beim Melden aktuelle.
   */
  const requestEpochOf = new WeakMap<PageSnapshot, number>();
  const loadGate = async (...args: Parameters<RequestGate["load"]>): Promise<Result<PageSnapshot>> => {
    const requestEpoch = args[0].epoch;
    const loaded = await gate.load(...args);
    if (!loaded.ok && loaded.error.code === "invalid-state" && loaded.error.details === "stopped") {
      throw new JobStopped();
    }
    if (loaded.ok) requestEpochOf.set(loaded.value, requestEpoch);
    if (isSuspect(loaded.ok ? loaded.value : null)) {
      await untilStopped(() => suspectRenewal());
    }
    return loaded;
  };
  const isSuspect = (page: PageSnapshot | null): boolean => page?.kind === "UNEXPECTED_PAGE" && page.pageClass === "session-suspect";
  /**
   * OR-SESSION-E: Abweisung wahrscheinlich, aber nicht zuordenbar (`session-suspect`): kein Beleg, stattdessen eine
   * planmäßige Erneuerung über die Lease. Ohne fremdes Schutzfenster startet sie sofort (Einzelauftrag: AC-11), sonst
   * wird sie verschoben (Schutz geht vor, D-098 Punkt 3). Die Seite zählt als unerwartete Seite (Folgezähler D-113).
   */
  const suspectRenewal = async (): Promise<void> => {
    if (session.current.phase !== "LOGGED_IN") {
      logger?.log("job.session-suspect", { outcome: "no-session" });
      return;
    }
    const renewed = await session.renewScheduled({ jobId: spec.id, kind: "suspect", deadline: notAfter(), clock: deps.clock });
    const outcome = renewed === "deferred" || renewed === "kept" ? renewed : renewed.ok ? "renewed" : "failed";
    logger?.log("job.session-suspect", { outcome });
  };
  /** OR-SESSION-E (R2-Rest): nach Fristablauf aufgezeichneter Beleg, für den nächsten Session-Einstieg. */
  let lateEvidence: LogoutEvidence | null = null;
  /**
   * OR-GP18 §2.3: späteste Feuerfrist der Bindung als Wert; Pflichtfrist jedes Session-Einstiegs und Obergrenze aller
   * Vorbereitungs-Loads (das Gate verkürzt nach Zweck weiter).
   */
  const notAfter = (): Deadline => deadlineAt(binding.latestFireDeadline(), "fire-deadline");
  /** Beginn dieses Laufs; entscheidet, ob ein Vorbereitungs-Load nach Plan vor der Öffnung liegt (PR-41 M-1). */
  const runStartedAt = clock.now();
  /**
   * PR-41 M-1 (OR-N5 Auflage 2): Frist eines Vorbereitungs-Loads. Ist das Zählfenster bekannt und hat der Lauf vor
   * Z.start − tabReplaceReserve begonnen (normaler Zeitplan), endet jeder Vorbereitungs-Load spätestens dort, auch aus der
   * Erholung in HOLDING oder FINAL_SYNC; der Tab ist dann für den ersten Fire-Load frei. Den langen Rahmen bis `notAfter`
   * bekommen nur Läufe, die erst danach beginnen (Z3: Seite schon offen, spät angelegter Auftrag).
   */
  const prepDeadline = (): Deadline => {
    const zoneStart = binding.window()?.start;
    if (zoneStart === undefined || runStartedAt >= zoneStart - engineConfig.tabReplaceReserve) {
      return notAfter();
    }
    return earlier(notAfter(), deadlineAt(zoneStart - engineConfig.tabReplaceReserve, "final-sync"));
  };
  /**
   * OR-GP18 §2.4: Session-Einstieg nach der Feuerfrist abgelehnt → laut und anhalten. Vor dem Scharfschalten (Entwurf,
   * READY) wie ein zu später Start (NEEDS_ATTENTION `started-too-late`), sonst `tooLate` (GAVE_UP bzw. UNCLEAR nach
   * Klick) mit Endmeldung. Danach kein Pfad mehr (`JobEnded`).
   */
  const tooLateForLogin = (details: string): never => {
    logger?.log("job.too-late-for-login", { phase: state.phase, details, deadline: binding.latestFireDeadline() });
    // In der Feuerphase gilt der bisherige laute Abschluss (K1/K2, PR-17): ohne Klick GAVE_UP `job.recovery-deadline`,
    // mit Klick UNCLEAR. Aus NEEDS_ATTENTION der Feuerphase über RECOVERING (die Mini-Vorprüfung entfällt, keine Navigation).
    const from = state.phase === "NEEDS_ATTENTION" ? state.attention?.from : state.phase;
    if (from === "FIRING" || from === "RECOVERING") {
      if (state.phase === "NEEDS_ATTENTION") {
        step({ type: "resume" });
      }
      // PR-41 G-3: immer terminal. `ensure` lehnt erst ab der Frist ab, die Uhr steht also an oder hinter ihr; liefe sie
      // dennoch davor (andere Uhrquelle), endet der Lauf trotzdem laut über K1/K2 statt in einer offenen Phase.
      deadlinePassed(clockService.latest?.warnings ?? [], Math.min(notAfter().at, clock.now()));
      throw new JobEnded();
    }
    if (state.phase === "DRAFT" || state.phase === "READY") {
      step({ type: "halt", reason: "started-too-late" });
    } else if (step({ type: "tooLate" }) && isTerminal(state.phase)) {
      try {
        deps.sink?.report({
          kind: "job-finished", jobId: spec.id, outcome: state.phase, lv: null, alert: null, position: null,
          ...(state.phase === "GAVE_UP" ? { lastAnswer: "none" } : {}),
          clockWarnings: clockService.latest?.warnings ?? [],
        });
      } catch (error) {
        logger?.log("job.sink-failed", { error: describeError(error) });
      }
    }
    throw new JobEnded();
  };
  /** Kurs-URL mit der Epoche, zu der sie aufgelöst wurde (OR-N3 §1.5); vor der ersten Auflösung ungültig. */
  let target: CourseTarget = { url: "", epoch: -1 };
  /**
   * Session-Pfad holen bzw. erneuern und die Kurs-URL neu auflösen (04 §9). N2: Pfad und Epoche werden als ein Stand
   * gelesen (nach dem Warten auf `ensure`), damit die URL nie einer neueren Epoche zugeschrieben wird.
   */
  const resolve = async (request?: LoginRequest): Promise<boolean> => {
    stopGuard();
    // OR-GP18 §2.3 (F3): einziger Session-Einstieg des Auftrags, mit der spätesten Feuerfrist der Bindung als Pflicht.
    // LB-34-AUDIT-N3 (OR-SESSION §3.1/§3.4): Ein Login startet nur mit Grund (`initial`, Logout-Beleg der Epoche der
    // gelesenen Seite); ohne Grund (URL-Neuauflösung) übernimmt `ensure` nur eine Session bzw. tritt einem Login bei,
    // sonst planmäßig mit freier Lease.
    let effective = request;
    if (effective === undefined && lateEvidence !== null && session.current.phase !== "LOGGED_IN") {
      effective = { reason: "logout-observed", evidence: lateEvidence };
    }
    lateEvidence = null;
    const base = await untilStopped(() => session.ensure(spec.id, notAfter(), deps.clock, effective));
    if (!base.ok && base.error.code === "timeout" && base.error.details?.startsWith("too-late") === true) {
      tooLateForLogin(base.error.details);
    }
    if (base.ok) {
      const now = session.snapshot();
      target = { url: courseUrl(now.baseUrl ?? base.value, spec.sppId), epoch: now.epoch };
    }
    return base.ok;
  };
  /**
   * OR-SESSION-C §1: Logout-Beleg nur aus einem positiv erkannten Dokument (`classifyDocument`) mit der Epoche der
   * Anfrage (GP43 F2: an die Seite gebunden, `requestEpochOf`). Ohne erkanntes Dokument oder ohne bekannte
   * Anfrage-Epoche (z. B. `session-changed`, verlorene Session aus dem Zustand) gibt es keinen Beleg, nur die
   * Neuauflösung (D-260).
   */
  const logoutSeen = (page: PageSnapshot | null): LoginRequest | undefined => {
    if (page?.kind === "LOGGED_OUT" && page.loginHostLoaded === true) {
      // OR-SESSION-D D4: Der Kurs-Tab hat den Login-Host geladen – der Netzfilter hätte das sperren müssen (laut).
      logger?.log("course-tab.login-host-loaded", { phase: state.phase });
      notify("info", "course-tab.login-host-loaded");
    }
    const requestEpoch = page === null ? undefined : requestEpochOf.get(page);
    if (requestEpoch === undefined) return undefined;
    const evidence = logoutEvidence(page, requestEpoch);
    if (evidence === null) return undefined;
    // LB-OBS1 (D-284): Belegereignis mit der Klasse `login-document` / `logout-document` / `navigation` (D-269).
    logger?.log("session.logout-observed", { evidence: (page === null ? null : evidenceClass(page)) ?? evidence.evidence, phase: state.phase, late: false });
    return { reason: "logout-observed", evidence };
  };
  /** Session wurde erneuert oder verlassen (OR-N3 §1.5): laut und weiter, neue URL (die alte wird nie geladen). */
  const rebaseUrl = async (): Promise<boolean> => {
    logger?.log("job.session-changed", { from: target.epoch, to: session.epoch });
    notify("info", "job.session-changed");
    return resolve();
  };
  const isError = (loaded: Result<PageSnapshot>, code: string, details: string): boolean =>
    !loaded.ok && loaded.error.code === code && loaded.error.details === details;
  const changed = (loaded: Result<PageSnapshot>): boolean => isError(loaded, "invalid-state", "session-changed");
  /**
   * GP11 R1: Der Adapter hat ohne Zulassung möglicherweise navigiert (Port-Vertragsbruch). Kein Netzfehler im Sinn von
   * D-113: laut anhalten (Alarm über NEEDS_ATTENTION `exception`), kein weiteres Keepalive oder Feuern.
   */
  const unclearStart = (loaded: Result<PageSnapshot>): boolean => {
    if (!isUnclearStart(loaded)) {
      return false;
    }
    logger?.log("job.unclear-start", { phase: state.phase });
    step({ type: "problem", reason: "unclear-start" });
    return true;
  };
  /**
   * Laut, aber kein Stopp (D-113, D-173): erste Störung Warnung, ab der zweiten in Folge Alarm; der Auftrag bleibt
   * scharf. Eigene Texte (1a): `job.attention.network` bleibt den echten NEEDS_ATTENTION-Fällen vorbehalten.
   */
  const networkWarning = (at: "preflight" | "keepalive" | "final-sync", loaded: { ok: false; error: PortError }, count: number) => {
    logger?.log("job.network-error", { at, code: loaded.error.code, details: loaded.error.details ?? "", count });
    notify(count >= 2 ? "alarm" : "info", count >= 2 ? "job.network-alarm" : "job.network-warning");
  };
  /**
   * Folgezähler reiner Netzfehler (Preflight und Keepalive gemeinsam, D-173) und letzter Vorbereitungsversuch: das
   * Keepalive-Raster folgt dem letzten Start bzw. Versuch (D-116), auch wenn der Versuch nicht gebucht wurde (L3).
   */
  let networkFailures = 0;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  /**
   * Vorbereitungs-Load (Preflight, Keepalive, FINAL_SYNC; OR-N3 §1.4): startet nur vor Z.start, was das Gate erst am
   * Navigationspunkt prüft. Nur diese Ablehnung (`timeout/late-start`) heißt „unterdrückt“ (still und weiter, der erste
   * Fire-Load ersetzt ihn); ein Timeout des Adapters nach der Zulassung ist ein Netzfehler (F6). Session gewechselt:
   * neue URL, ein weiterer Versuch.
   */
  const prepLoad = async (until: Deadline = prepDeadline()): Promise<Result<PageSnapshot> | "suppressed"> => {
    for (let attempt = 0; ; attempt++) {
      // `until` (OR-FS §3.2, OR-GP18): Frist für Start, Adapter-Budget, Warteseite und Annahme; das Gate kürzt auf Z.start.
      const loaded = await loadGate(target, "prep", until);
      if (isError(loaded, "timeout", "late-start")) {
        logger?.log("job.prep-suppressed", { phase: state.phase });
        return "suppressed";
      }
      if (changed(loaded) && attempt === 0 && (await rebaseUrl())) {
        continue;
      }
      return loaded;
    }
  };
  /**
   * OR-GP18 §2.4: Ergebnis nach der Frist verworfen (`timeout/deadline`, gestartet und gebucht) → still und weiter wie ein
   * unterdrückter Vorbereitungs-Load (der nächste Load bzw. der erste Fire-Load prüft frisch), kein Netzfehler.
   */
  const discardLate = (loaded: Result<PageSnapshot> | "suppressed"): Result<PageSnapshot> | "suppressed" => {
    if (loaded !== "suppressed" && isError(loaded, "timeout", "deadline")) {
      logger?.log("job.prep-late-result", { phase: state.phase });
      return "suppressed";
    }
    return loaded;
  };
  /** Erster Load mit einmaliger Session-Erholung, falls die Seite ausgeloggt ist (vor ARMED, ohne Zustandswechsel). */
  const loadFresh = async (): Promise<Result<PageSnapshot>> => {
    let first = await loadGate(target, "prep", prepDeadline());
    if (changed(first) && (await rebaseUrl())) {
      first = await loadGate(target, "prep", prepDeadline());
    }
    if (!first.ok || first.value.kind !== "LOGGED_OUT") {
      return first;
    }
    return (await resolve(logoutSeen(first.value))) ? loadGate(target, "prep", prepDeadline()) : first;
  };
  /**
   * Session-Erholung aus einer aktiven Phase (AC-11): NEEDS_ATTENTION mit Alarm, Re-Login über den SessionManager
   * (bei interaktivem Login wartet er auf den Nutzer), neue Kurs-URL, dann `resume` zurück (PREFLIGHT bzw. FIRING).
   */
  const recover = async (reason: AttentionReason, page: PageSnapshot | null): Promise<boolean> => {
    stopGuard();
    if (!step({ type: "problem", reason })) {
      return false;
    }
    // N2: Die ausgeloggte Seite gehört zur Epoche der URL; ist die Session schon erneuert, bleibt sie gültig (ein Beleg
    // einer älteren Epoche entwertet nichts und startet keinen Login, OR-SESSION §3.1).
    if (!(await resolve(logoutSeen(page)))) {
      return false;
    }
    return step({ type: "resume" });
  };
  /** Endzustand setzen und melden (Feuer-Schleife oder Mini-Vorprüfung). */
  const finish = (outcome: JobOutcome, lv: string | null, alert: string | null, clockWarnings: FireReport["clockWarnings"],
    position: WaitlistPosition | null = null, lastAnswer: FireLastAnswer = "none"): void => {
    step({ type: "finished", outcome, lv, alert, position });
    try {
      deps.sink?.report({
        kind: "job-finished", jobId: spec.id, outcome, lv, alert, position, clockWarnings,
        ...(outcome === "GAVE_UP" ? { lastAnswer } : {}),
      });
    } catch (error) {
      logger?.log("job.sink-failed", { error: describeError(error) });
    }
  };
  /**
   * D-056: Mini-Vorprüfung in RECOVERING (nach Unterbrechung in FIRING). Session ist erneuert, die URL neu aufgelöst;
   * die Seite geht über das Gate und `evaluateDocument` („recovering“). Zeigt die Zielzeile schon Fixplatz oder
   * Warteliste (der Klick ging vor dem Logout durch), wird der Endzustand übernommen, ohne zweiten Klick. Die Klicks je
   * Gruppe zählen weiter (`clicksByGroup`). Ergebnis: weiter feuern, fertig oder gescheitert (laut).
   * GP5 (LB-42): Die absolute Feuerfrist gilt auch hier. Sie wird vor jedem Versuch geprüft (also nach jeder
   * Session-Erholung, die z. B. auf einen interaktiven Login warten kann) und bis ins Gate gereicht. Ist sie abgelaufen,
   * endet der Auftrag laut, ohne weitere Kursnavigation (L3, L5, AC-08): ohne bisherigen Klick GAVE_UP mit eigenem Hinweis
   * `job.recovery-deadline` (K2, D-120); nach einem Klick UNCLEAR mit Alarm (K1, PR-17), weil der Klick durchgegangen
   * sein kann und ohne Nachsehen kein sicheres „kein Platz“ gilt.
   */
  /**
   * K1/K2 (LB-42b, GP3 F1, GP15 F3): Ist die Feuer-Frist vorbei, gibt es keinen weiteren Login-Einstieg (kein
   * `rebaseUrl`, kein `recover`): mit Klick UNCLEAR, ohne Klick GAVE_UP, laut. Liefert `true`, wenn beendet.
   */
  const deadlinePassed = (clockWarnings: FireReport["clockWarnings"], deadline: number): boolean => {
    if (clock.now() < deadline) {
      return false;
    }
    const clicked = Object.values(state.clicksByGroup).some((count) => count > 0);
    logger?.log("job.recovery-deadline", { over: clock.now() - deadline, clicked });
    if (clicked) {
      notify("alarm", "job.click-outcome-unknown");
      finish("UNCLEAR", null, null, clockWarnings);
    } else {
      notify("alarm", "job.recovery-deadline");
      finish("GAVE_UP", null, null, clockWarnings);
    }
    return true;
  };
  const recoveryCheck = async (clockWarnings: FireReport["clockWarnings"], deadline: number, opensAt: Opening | null): Promise<"fire" | "done" | "failed"> => {
    // T1 (D-128): Die Bremse der Öffnung gilt auch hier (Fenster ab dem Anker aktiv): laut anhalten, keine Navigation.
    const braked = (loaded: Result<PageSnapshot>): boolean => {
      if (loaded.ok || loaded.error.code !== "invalid-state" || loaded.error.details !== "session-brake") {
        return false;
      }
      logger?.log("job.session-brake", { phase: state.phase });
      step({ type: "problem", reason: "load-brake" });
      return true;
    };
    const expired = (): boolean => deadlinePassed(clockWarnings, deadline);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (expired()) {
        return "done";
      }
      const loaded = await loadGate(target, "fire", deadlineAt(deadline, "fire-deadline"));
      if (!loaded.ok && loaded.error.code === "timeout" && expired()) {
        return "done";
      }
      if (braked(loaded)) {
        return "failed";
      }
      if (changed(loaded)) {
        // GP15 F3: Auch ein verzögert gemeldeter Sessionwechsel prüft die Frist vor dem nächsten Login-Einstieg.
        if (expired()) {
          return "done";
        }
        if (!(await rebaseUrl())) {
          step({ type: "problem", reason: "login" });
          return "failed";
        }
        continue;
      }
      if (unclearStart(loaded)) {
        return "failed";
      }
      if (!loaded.ok) {
        step({ type: "problem", reason: "network", details: loaded.error.code });
        return "failed";
      }
      const clicked = Object.values(state.clicksByGroup).some((count) => count > 0);
      const verdict = evaluateDocument(loaded.value, spec, new Map(Object.entries(state.clicksByGroup)), "recovering", clicked);
      logger?.log("job.recovery-check", { kind: verdict.kind, attempt });
      switch (verdict.kind) {
        case "logged-out":
          // GP3 F1: Nach Fristende kein neuer Login mehr; K1/K2 statt Erholung (mit Klick UNCLEAR, ohne GAVE_UP).
          if (expired()) {
            return "done";
          }
          if (!(await recover("login", loaded.value))) {
            return "failed";
          }
          continue;
        case "unexpected":
          // OR-SESSION-C §3: wie ein erfolgloser Versuch (laut, Folgezähler), der nächste Load im regulären Takt.
          if (!unexpectedPage(verdict.pageClass, "recovering")) {
            return "failed";
          }
          continue;
        case "layout":
          step({ type: "problem", reason: "layout" });
          return "failed";
        case "settled": {
          const outcome: JobOutcome = verdict.classification.kind === "NOT_REGISTERED_RETRY" ? "UNCLEAR" : verdict.classification.kind;
          finish(outcome, verdict.lv, verdict.classification.alert, clockWarnings, positionOf(verdict.classification));
          return "done";
        }
        case "refused":
          logger?.log("job.click-refused", { lv: verdict.lv, reason: verdict.reason });
          notify("alarm", "job.click-refused");
          finish("UNCLEAR", verdict.lv, null, clockWarnings);
          return "done";
        default: {
          // B11: „recovered“ nur mit gefundener Zielzeile, sonst laut wie in der regulären Vorprüfung (lv-missing).
          const page = loaded.value;
          if (page.kind !== "GROUPS" || !spec.groups.some((lv) => page.rowsByLv[lv])) {
            step({ type: "problem", reason: "lv-missing", details: page.kind === "GROUPS" ? null : page.kind });
            return "failed";
          }
          // GP3 F4 (N-2): Zeigt die Seite eine andere Öffnungszeit, wird nicht weiter gefeuert (laut anhalten).
          if (opensAt !== null && openingDiffers(opensAt, page.opensAt)) {
            step({ type: "problem", reason: "opening-changed" });
            return "failed";
          }
          // Mini-Vorprüfung ohne Unterbrechung (Generationswechsel in FIRING): direkt weiter feuern.
          return state.phase !== "RECOVERING" || step({ type: "recovered" }) ? "fire" : "failed";
        }
      }
    }
    step({ type: "problem", reason: "login" });
    return "failed";
  };
  /**
   * OR-SESSION-C §3 (laut und weiter, L5): Antwort außerhalb des Session-Präfixes ohne Beleg. Keine Entwertung, kein
   * Login; der nächste Load folgt dem regulären Takt (kein Zusatz-Request, L3). Folgezähler wie D-113: die erste
   * Abweichung warnt, ab der zweiten in Folge NEEDS_ATTENTION mit Alarm (`layout`, Details `unexpected-page`).
   * Liefert false, wenn der Auftrag angehalten wurde.
   */
  let unexpectedPages = 0;
  const unexpectedPage = (pageClass: PageClass, at: string): boolean => {
    unexpectedPages += 1;
    logger?.log("job.unexpected-page", { at, pageClass, count: unexpectedPages });
    if (unexpectedPages >= 2) {
      step({ type: "problem", reason: "layout", details: "unexpected-page" });
      return false;
    }
    notify("info", "job.unexpected-page");
    return true;
  };
  /**
   * Prüfung einer schon geladenen Seite vor dem Feuern (Preflight, Keepalive, FINAL_SYNC; 04 §9, L5): Netzfehler,
   * Layout, fehlende Wunsch-LV und verschobene Öffnung → NEEDS_ATTENTION (laut). Lädt selbst nichts (L3).
   * Liefert die Seite, die ausgeloggte Seite (Erholung beim Aufrufer, sie ist die Quelle des Belegs), „unexpected“
   * (OR-SESSION-C §3: laut und weiter im regulären Takt) oder null (Problem gemeldet).
   */
  const checkPage = (loaded: Result<PageSnapshot> | "suppressed", opensAt: Opening | null): Groups | LoggedOut | "unexpected" | "suppressed" | null => {
    if (loaded === "suppressed") {
      return loaded;
    }
    if (!loaded.ok && loaded.error.code === "invalid-state" && loaded.error.details === "session-brake") {
      step({ type: "problem", reason: "load-brake" });
      return null;
    }
    if (unclearStart(loaded)) {
      return null;
    }
    if (!loaded.ok) {
      step({ type: "problem", reason: "network", details: loaded.error.code });
      return null;
    }
    const snapshot = loaded.value;
    if (snapshot.kind === "LOGGED_OUT") {
      return snapshot;
    }
    if (snapshot.kind === "UNEXPECTED_PAGE") {
      return unexpectedPage(snapshot.pageClass, state.phase) ? "unexpected" : null;
    }
    if (snapshot.kind !== "GROUPS") {
      step({ type: "problem", reason: "layout", details: snapshot.kind });
      return null;
    }
    unexpectedPages = 0;
    if (!spec.groups.some((lv) => snapshot.rowsByLv[lv])) {
      step({ type: "problem", reason: "lv-missing" });
      return null;
    }
    if (opensAt !== null && openingDiffers(opensAt, snapshot.opensAt)) {
      step({ type: "problem", reason: "opening-changed" });
      return null;
    }
    return snapshot;
  };
  /**
   * Preflight-Prüfung der Seite; nach Erholung erneut. Liefert die Seite oder null (dann NEEDS_ATTENTION). D-173: Ein
   * reiner Netzfehler hält nicht an (Warnung bzw. Alarm im gemeinsamen Folgezähler), der Auftrag geht nach HOLDING; die
   * Inhaltsprüfung holt der nächste Keepalive bzw. FINAL_SYNC nach („unchecked“).
   */
  const preflight = async (opensAt: Opening | null): Promise<Groups | "suppressed" | "unchecked" | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      lastAttempt = clock.now();
      const loaded = discardLate(await prepLoad());
      if (loaded !== "suppressed" && isNetworkError(loaded)) {
        networkFailures += 1;
        networkWarning("preflight", loaded, networkFailures);
        logger?.log("job.preflight-unchecked", { reason: "network", note: "Inhalt seit dem ersten Load nicht neu geprüft" });
        return "unchecked";
      }
      if (loaded !== "suppressed") {
        networkFailures = 0;
      }
      const checked = checkPage(loaded, opensAt);
      if (checked !== null && typeof checked === "object" && checked.kind === "LOGGED_OUT") {
        if (!(await recover("login", checked))) {
          return null;
        }
        continue;
      }
      if (checked === "unexpected") {
        // OR-SESSION-C §3: laut und weiter wie ein ungeprüfter Preflight (D-173); der nächste Takt prüft erneut.
        logger?.log("job.preflight-unchecked", { reason: "unexpected-page", note: "Inhalt seit dem ersten Load nicht neu geprüft" });
        return "unchecked";
      }
      return checked;
    }
    step({ type: "problem", reason: "login" });
    return null;
  };

  /** Ablauf des Auftrags; eine unerwartete Ausnahme setzt nur diesen Auftrag auf NEEDS_ATTENTION (AC-29). */
  const body = async (): Promise<void> => {
    // LB-VORLAUF (D-346): Vorlauf vor jedem Request prüfen; unzulässig → Ausnahme (laut, NEEDS_ATTENTION, kein Load).
    const arrival = jobArrivalOffset(spec.arrivalOffset);
    // 1. Session, Seite, Validierung (READY verlangt keine Kollision im Planpunkt, L6).
    if (!(await resolve({ reason: "initial" }))) {
      notify("alarm", "job.session-unavailable");
      return;
    }
    const scanned = await loadFresh();
    if (isUnclearStart(scanned)) {
      // GP11 R1, PR-24b G2: vor READY laut anhalten (NEEDS_ATTENTION, eigener Text), keine weitere Navigation.
      logger?.log("job.unclear-start", { phase: state.phase });
      step({ type: "halt", reason: "unclear-start" });
      return;
    }
    if (explicit !== null && (isError(scanned, "timeout", "late-start") || isError(scanned, "timeout", "deadline"))) {
      // OR-N3 §1.4: Der erste Load einer bekannten Öffnung startet nie in Z. Hat der Auftrag erst ab Z.start begonnen,
      // hält er laut an (kein Load, NEEDS_ATTENTION, PR-24 H5/H6); „Jetzt anmelden“ legt der Nutzer neu an (AC-26).
      logger?.log("job.opening-passed", { at: "initial-load" });
      step({ type: "halt", reason: "started-too-late" });
      return;
    }
    const snapshot = scanned.ok && scanned.value.kind === "GROUPS" ? scanned.value : null;
    // Offen ohne „ab …“ mit Klickziel nach der einzigen Auswertung (K1.2).
    const pageOpen = snapshot !== null && snapshot.opensAt === null &&
      evaluateDocument(snapshot, spec, new Map(), "initial").kind === "target";
    // „Jetzt anmelden“ (AC-26) nur ohne bekannte Öffnung; mit `opensAt` gibt es keinen Wechsel auf `now:` (F2).
    const openNow = explicit === null && pageOpen;
    if (snapshot?.openingRejected && explicit === null) {
      // D-047/L5: Ein nicht minutengenauer „ab …“-Wert wird nie gerundet, sondern laut gemeldet.
      logger?.log("job.opening-rejected", { text: snapshot.openingRejected });
      notify("alarm", "job.opening-rejected");
      return;
    }
    const opensAt: Opening | null = explicit ?? snapshot?.opensAt ?? null;
    if (explicit !== null && snapshot !== null && openingDiffers(explicit, snapshot.opensAt)) {
      // GP15 F1: Die erste Seite zeigt eine andere Öffnung als der Auftrag. Nicht still mit `spec.opensAt` weiter, denn
      // ein späterer ungeprüfter Preflight (D-173) könnte sie sonst nie mehr sehen: laut anhalten (opening-changed).
      logger?.log("job.opening-mismatch", { at: "initial-load", expected: explicit, page: snapshot.opensAt });
      step({ type: "halt", reason: "opening-changed", details: "initial-load" });
      return;
    }
    const conflicts = deps.conflicts?.() ?? [];
    if (!step({
      type: "validate",
      check: {
        planPointFound: snapshot !== null && spec.groups.some((lv) => snapshot.rowsByLv[lv]),
        groups: spec.groups.length, opensAt: openNow ? null : opensAt, openNow, conflicts,
      },
    })) {
      return;
    }
    // Bindung einmal festlegen (ohne `opensAt` aus der ersten Seite); mit `opensAt` ist sie schon gesetzt. „Jetzt
    // anmelden“ bindet direkt vor dem ersten Fire-Load (Z um den Anker „jetzt“).
    if (!openNow && opensAt !== null) {
      binding.settle(openingKey(opensAt, spec.id), estimateOf(opensAt));
    }
    // OR-N3 §1.1: `opens:`-Auftrag, die Seite ist schon offen. In Z: feuern unter demselben Schlüssel (der Anker steht ab
    // Z.start fest). Hinter Z: laut anhalten, kein Load mehr. Vor Z: regulär scharf, gefeuert wird am Anker.
    const window = binding.window();
    const passed = explicit !== null && pageOpen && window !== null && clock.now() >= window.end;
    const lateOpen = explicit !== null && pageOpen && window !== null && !passed && clock.now() >= window.start;

    let sync: MeasuredSync;
    let fireAt: number;
    // B12: Die Öffnung für die Session-Bremse kommt aus der Bindung (opensAt des Auftrags), nie aus dem gestaffelten fireAt.
    let anchor: OpeningAnchor;
    if (passed) {
      if (step({ type: "arm", conflicts })) {
        // Laut und anhalten (OR-N3 §1.8): NEEDS_ATTENTION mit Alarm; der Hinweis auf „Jetzt anmelden“ folgt als Info.
        logger?.log("job.opening-passed", { at: "page-open" });
        step({ type: "problem", reason: "opening-changed", details: "opening-passed" });
        notify("info", "job.missed");
      }
      return;
    }
    const reportTruncatedSync = (measured: MeasuredSync) => {
      if (!measured.truncated) return;
      logger?.log("job.clock-measure-truncated", {
        phase: state.phase,
        fallback: measured.fallback ?? "samples",
        ...(state.phase === "FINAL_SYNC" ? { budgetMs: engineConfig.finalSyncMeasureBudgetMs } : {}),
      });
      notify("info", "job.clock-measure-truncated");
    };
    if (openNow || lateOpen) {
      // OR-SESSION §3.3: Sofortauftrag betritt sein Schutzfenster (bricht eine fremde planmäßige Lease sofort ab).
      releaseRenewalBarrier = session.enterProtection(spec.id, clock.now());
      // „Jetzt anmelden“ (AC-26) bzw. bekannte Öffnung schon offen (in Z): PREFLIGHT → FIRING sofort.
      if (!step({ type: "fireNow", opensAt: snapshot?.opensAt ?? null, buttonActive: true, conflicts })) {
        return;
      }
      warnSignatures();
      const deadline = earlier(notAfter(), deadlineAt(clock.now() + engineConfig.finalSyncMeasureBudgetMs / 1000, "measure"));
      sync = await clockService.current(deadline);
      reportTruncatedSync(sync);
      if (!step({ type: "preflightOk" })) {
        return;
      }
      fireAt = clock.now();
      if (openNow) {
        binding.settle(openingKey(null, spec.id), fireAt + (deps.fireOffset ?? 0));
      }
      anchor = binding.fixOpen(openNow ? fireAt + (deps.fireOffset ?? 0) : fireAt) ?? binding.fix(fireAt);
    } else {
      if (opensAt === null || !claimOpening(opensAt) || !step({ type: "arm", conflicts })) {
        return;
      }
      warnSignatures();
      // 2. Zeitplan auf der Engine-Uhr (P-009): LPIS-Zeit − Offset.
      // OR-GP18 §2.2: auch die erste Messung mit Frist (spätestens Z.start; kein Vorbereitungsschritt startet danach).
      sync = await clockService.measure(earlier(deadlineAt(binding.window()?.start ?? Number.POSITIVE_INFINITY, "measure"), notAfter()));
      reportTruncatedSync(sync);
      const engineAt = (lpis: number) => lpis - sync.offset;
      // Bessere Schätzung der Öffnung: Z wird nur erweitert, nie verkleinert (OR-N3 §1.2).
      binding.refine(engineAt(opensAt));
      await clock.sleepUntil(engineAt(opensAt - timeline.preflightBefore));
      if (!step({ type: "preflightDue" }) || !(await preflight(opensAt))) {
        return;
      }
      if (!step({ type: "preflightOk" })) {
        return;
      }
      // LB-40c-A-N5: Beginn von HOLDING. Liegt er nach der geplanten FINAL_SYNC-Zeit (kurzfristig angelegter Auftrag),
      // beginnt FINAL_SYNC planmäßig sofort; das ist kein verspätetes Aufwachen (I1b).
      const holdingSince = clock.now();
      // 3. HOLDING: Keepalive-Reload; dabei Login, Tabelle, Wunsch-LV, Öffnungszeit und Netz prüfen (04 §9, N-2).
      const finalSyncAt = () => engineAt(opensAt - timeline.finalSyncBefore);
      releaseRenewalBarrier = session.protectRenewalFrom(finalSyncAt(), spec.id);
      const renewLead = timeline.earlyRenewLead ?? engineConfig.earlyRenewLead;
      // D-098 Punkt 5: Im Modus sliding entfällt die frühe Erneuerung; es zählt nur die letzte bestätigte Aktivität.
      let renewAt = ttlMode === "sliding" ? Number.POSITIVE_INFINITY : engineAt(opensAt - renewLead);
      let earlyRenewalFailed = false;
      // N5: Das Raster folgt dem tatsächlichen letzten Start (auch nach Erholung, verspätetem Keepalive oder Ersatz-Load).
      // D-113 (GP10 F6): Ein reiner Netzfehler stoppt nicht. Erster Fehler Warnung, ab dem zweiten in Folge Alarm; der
      // nächste Versuch kommt mit dem regulären Takt (ab dem letzten Versuch, auch wenn er nicht gebucht wurde, L3).
      const nextKeepalive = () => Math.max(gate.lastStartedAt, lastAttempt) + timeline.keepaliveEvery;
      let keepalives = 0;
      for (;;) {
        const next = nextKeepalive();
        const wake = Math.min(next, renewAt);
        if (wake >= finalSyncAt()) break;
        await clock.sleepUntil(wake);
        if (renewAt <= clock.now()) {
          renewAt = Number.POSITIVE_INFINITY;
          const until = earlier(notAfter(), deadlineAt(finalSyncAt() - engineConfig.tabReplaceReserve, "session-renewal"));
          const renewed = await untilStopped(() => session.renewEarly({
            jobId: spec.id, opening: opensAt, deadline: until, clock: deps.clock,
            neededUntil: engineAt(opensAt + engineConfig.giveUpAfter + engineConfig.openingUncertainty),
            ttl, margin: engineConfig.sessionRenewMargin,
          }));
          if (renewed?.ok === false) {
            // Laut und weiter: kein vorgezogener Zweitversuch; FINAL_SYNC übernimmt die Prüfung.
            logger?.log("job.early-session-renewal-failed", { code: renewed.error.code, deadline: until.at });
            notify("info", "job.early-session-renewal-failed");
            earlyRenewalFailed = true;
            break;
          }
          if (renewed?.ok === true) {
            const fresh = session.snapshot();
            if (fresh.baseUrl !== null) target = { url: courseUrl(fresh.baseUrl, spec.sppId), epoch: fresh.epoch };
          }
          continue;
        }
        lastAttempt = clock.now();
        // D-115/Z2: Protokoll direkt vor dem Keepalive-Load (nur Keepalive, nicht Preflight, FINAL_SYNC oder Fire).
        keepalives += 1;
        logger?.log("job.keepalive", { job: spec.id, n: keepalives, sinceLast: lastAttempt - gate.lastStartedAt });
        const loaded = discardLate(await prepLoad());
        if (loaded !== "suppressed" && isNetworkError(loaded)) {
          networkFailures += 1;
          networkWarning("keepalive", loaded, networkFailures);
          continue;
        }
        networkFailures = 0;
        const kept = checkPage(loaded, opensAt);
        if (kept === null) {
          return;
        }
        if (kept === "suppressed") {
          break;
        }
        if (kept === "unexpected") {
          // OR-SESSION-C §3: keine Aktivität bestätigt, kein Login; nächster Keepalive im regulären Takt.
          continue;
        }
        if (kept.kind === "LOGGED_OUT") {
          if (!(await recover("login", kept)) || !(await preflight(opensAt)) || !step({ type: "preflightOk" })) {
            return;
          }
        } else if (loaded !== "suppressed") {
          // D-098 Punkt 5: erfolgreicher Keepalive mit angemeldeter Seite = bestätigte Aktivität (ab Start des Loads).
          session.confirmActivity(target.epoch, lastAttempt);
        }
      }
      // 4. FINAL_SYNC: Uhr neu messen, fireAt neu berechnen, letzter Reload mit Session-Prüfung.
      await clock.sleepUntil(finalSyncAt());
      if (!step({ type: "finalSyncDue" })) {
        return;
      }
      // OR-SESSION §3.3: Beginn des Schutzfensters (FINAL_SYNC bis Ende FIRING); synchron, bricht eine fremde
      // planmäßige Lease ab. Die Ankündigung ab HOLDING bleibt bis zum Ende des Auftrags bestehen.
      const releaseAnnounced = releaseRenewalBarrier;
      const releaseEntered = session.enterProtection(spec.id, clock.now());
      releaseRenewalBarrier = () => {
        releaseAnnounced?.();
        releaseEntered();
      };
      // GP17 I1b, OR-GP18 §2.3: Die Messfrist rechnet ab dem geplanten Beginn von FINAL_SYNC (nicht ab dem Aufwachen),
      // also auch vor einer möglichen Session-Erneuerung; nie später als Z.start − tabReplaceReserve.
      const plannedFinalSync = Math.max(finalSyncAt(), holdingSince);
      const measureDeadline = earlier(
        deadlineAt(plannedFinalSync + engineConfig.finalSyncMeasureBudgetMs / 1000, "measure"),
        deadlineAt((binding.window()?.start ?? Number.POSITIVE_INFINITY) - engineConfig.tabReplaceReserve, "final-sync"),
      );
      if (clock.now() > plannedFinalSync + 1) {
        logger?.log("job.final-sync-late-wake", { late: clock.now() - plannedFinalSync });
      }
      // D-048: kostenlose Prüfung ohne Request. Ist die Session älter als TTL − Marge (gemessen ab dem Login, also
      // auch für absolute Abläufe sicher), erneuern wir sie jetzt, damit die Erholung nicht erst in FIRING nötig wird.
      // D-098 Punkt 4/6: absolute → Login-Alter oder letzte bestätigte Aktivität älter als TTL − Marge (Wortlaut D-048);
      // sliding → nur die letzte bestätigte Aktivität.
      const current = session.current;
      const activity = session.lastActivity();
      const limit = ttl - engineConfig.sessionRenewMargin;
      const loginOld = ttlMode === "absolute" && current.since !== null && clock.now() - current.since > limit;
      const activityOld = activity !== null && clock.now() - activity > limit;
      // LB-34-AUDIT-N2 (GP39 R1/R2): planmäßiger Login (Altersrückfall oder Wiederholung nach gescheiterter
      // Früh-Erneuerung ohne Logout-Befund) nur über den einen Eingang `renewScheduled`: Frist bis zur frühesten fremden
      // Schutzgrenze für Start, Dauer und Ergebnisannahme. Verschoben → bestehende Session weiter (D-098 Punkt 3);
      // ohne Session laut anhalten (kein Login im Schutzfenster eines anderen Auftrags).
      const due = current.phase === "LOGGED_IN" && (loginOld || activityOld);
      // OR-SESSION §3.4: Eine gescheiterte Früh-Erneuerung lässt die Session bestehen; die Wiederholung (sie reicht sonst
      // nicht bis zum Ende des Feuerfensters, LB-TTL1) ist ebenfalls planmäßig und läuft über denselben Eingang.
      // Nur solange die Session noch nicht bis zum Ende des Feuerfensters reicht (z. B. nicht inzwischen durch einen
      // anderen Auftrag oder die sichtbare Anmeldung erneuert, D-098 T-b).
      const expiry = session.absoluteExpiry(ttl);
      const neededUntil = engineAt(opensAt + engineConfig.giveUpAfter + engineConfig.openingUncertainty);
      // Wartet die Session schon auf die sichtbare Anmeldung, bringt ein weiterer stiller Login nichts (L3).
      const retry = !due && earlyRenewalFailed && !session.awaitingUserLogin &&
        !(expiry !== null && neededUntil < expiry - engineConfig.sessionRenewMargin);
      if (due || retry) {
        const ages = { age: clock.now() - (current.since ?? clock.now()), activityAge: clock.now() - (activity ?? clock.now()), ttl, mode: ttlMode };
        logger?.log(due ? "job.session-renew" : "job.session-renew-retry", ages);
        // OR-GP18 F3: Nach der Feuerfrist kein Login-Einstieg; auch die gemeinsame Session wird dann nicht verworfen.
        if (expired(notAfter(), clock.now())) {
          tooLateForLogin("too-late:fire-deadline");
        }
        stopGuard();
        const renewed = await untilStopped(() => session.renewScheduled({ jobId: spec.id, kind: due ? "final-sync" : "retry", deadline: notAfter(), clock: deps.clock }));
        if (renewed === "deferred" || renewed === "kept") {
          // OR-SESSION §3.4: verschoben oder nicht übernommen (gescheitert, abgebrochen) → bestehende Session weiter.
          logger?.log(renewed === "deferred" ? "job.session-renew-deferred" : "job.session-renew-kept", { job: spec.id, ...ages });
          if (session.current.phase !== "LOGGED_IN") {
            step({ type: "problem", reason: "login" });
            return;
          }
          // Bestehende Session weiter; die Kurs-URL bleibt nur in derselben Epoche gültig (Gate prüft).
        } else if (!renewed.ok) {
          if (renewed.error.code === "timeout" && renewed.error.details?.startsWith("too-late") === true && expired(notAfter(), clock.now())) {
            tooLateForLogin(renewed.error.details);
          }
          step({ type: "problem", reason: "login" });
          return;
        } else {
          const fresh = session.snapshot();
          target = { url: courseUrl(fresh.baseUrl ?? renewed.value, spec.sppId), epoch: fresh.epoch };
        }
      } else if (earlyRenewalFailed && !(await resolve())) {
        step({ type: "problem", reason: "login" });
        return;
      }
      // PR-26 I1: Gesamtfrist für die Messung, damit Reload und Feuern rechtzeitig bleiben (D-051: LPIS unter Last).
      const measured = await clockService.measure(measureDeadline);
      reportTruncatedSync(measured);
      sync = measured;
      // D-128/OR-N3 §1.2: Der Anker der Öffnung steht ab hier fest (der erste Auftrag legt ihn fest, alle weiteren
      // übernehmen ihn, auch mit abweichender Uhrschätzung); ab Z.start ist er ohnehin fest. Das Gate liest ihn selbst.
      // D-347 A1/A3: Der Anker bleibt der Standard-Feuerzeitpunkt (bitgenau wie ohne Vorlauf); der Vorlauf verschiebt
      // nur den ersten Reload (`sendTimeOf`), Fenster, Burst, Backoff und Fristen hängen weiter am Anker.
      fireAt = clockService.fireAt(opensAt, sync, target.url, clockConfig.arrivalOffsetMax);
      anchor = binding.fix(fireAt + (deps.fireOffset ?? 0), arrival);
      logger?.log("fire.arrival", { arrivalOffset: arrival, anchorArrivalOffset: anchor.arrivalOffset ?? null, fireAt, anchor: anchor.start, start: sendTimeOf(anchor) });
      if (anchor.arrivalOffset !== undefined && anchor.arrivalOffset !== arrival) {
        // D-128: Ein anderer Auftrag derselben Öffnung hat den Anker mit anderem Vorlauf festgelegt; dieser feuert am
        // gemeinsamen Anker. Laut und weiter (der Scheduler verhindert das, wenn die Öffnung beim Anlegen bekannt ist).
        notify("info", "fire.arrival-kept");
      }
      // Letzter Reload mit derselben Prüfung wie Preflight und Keepalive (N-2), nur vor dem Anker (sonst ersetzt ihn der
      // erste Fire-Load). OR-FS §3.2 (D-192): harte Frist Z.start − tabReplaceReserve für Start, Adapter-Vorgang und
      // Warteseite. Reicht schon Erneuerung oder Messung bis zur Frist, startet er gar nicht. Wird sie überschritten,
      // ist die Seite ungeprüft: laut und weiter (`job.final-sync-unchecked`), der erste Fire-Load prüft frisch.
      const zoneStart = binding.window()?.start ?? anchor.start;
      const finalSyncDeadline = zoneStart - engineConfig.tabReplaceReserve;
      const finalLoad = clock.now() >= finalSyncDeadline ? "suppressed" : await prepLoad(deadlineAt(finalSyncDeadline, "final-sync"));
      const failure = finalLoad !== "suppressed" && !finalLoad.ok ? finalLoad.error : null;
      const overrun = finalLoad === "suppressed" ||
        (failure !== null && clock.now() >= finalSyncDeadline && !(failure.code === "invalid-state" && failure.details === "session-changed"));
      if (overrun) {
        logger?.log("job.final-sync-unchecked", {
          deadline: finalSyncDeadline, over: clock.now() - finalSyncDeadline,
          result: failure === null ? "not-started" : `${failure.code}/${failure.details ?? ""}`,
        });
        notify("info", "job.final-sync-unchecked");
      }
      // D-113: Netzfehler im FINAL_SYNC-Reload → Warnung, weiter in die Feuer-Schleife (der erste Fire-Load ersetzt ihn).
      const finalNetwork = !overrun && isNetworkError(finalLoad);
      if (finalNetwork) {
        networkWarning("final-sync", finalLoad, 1);
      }
      const last = overrun || finalNetwork ? "suppressed" : checkPage(finalLoad, opensAt);
      if (last === null) {
        return;
      }
      // OR-SESSION-C §3: unerwartete Seite im FINAL_SYNC → laut (checkPage), weiter in die Feuer-Schleife.
      if (typeof last === "object" && last.kind === "LOGGED_OUT") {
        // GP17 F3-Rest: Liefert der FINAL_SYNC-Reload LOGGED_OUT erst nach der Feuerfrist (langsame Navigation, BUSY),
        // gibt es keinen Login-Einstieg mehr: laut abschließen wie in der Feuerphase (K1/K2).
        if (clock.now() >= anchor.fireDeadline) {
          if (step({ type: "fireDue" })) {
            deadlinePassed(sync.warnings, anchor.fireDeadline);
          }
          return;
        }
        if (!(await recover("login", last)) || !(await preflight(opensAt)) || !step({ type: "preflightOk" }) || !step({ type: "finalSyncDue" })) {
          return;
        }
      }
      if (!step({ type: "fireDue" })) {
        return;
      }
    }

    // 5. FIRING. Ein unveränderlicher Anker je Öffnung (D-128): Gate-Fenster, Bremse, `nextLoadAt`, Feuer-Schleife und
    // Erholung benutzen dieselben Werte; die individuelle Wartezeit (`release.deadline`) bestimmt nur das Warten.
    if (deps.fireGate && !openNow && !lateOpen && opensAt !== null) {
      const gateHandle = deps.fireGate;
      let release: FireRelease;
      try {
        const sendAt = sendTimeOf(anchor);
        release = await untilStopped(() => (stopSignal ? gateHandle.join(opensAt, sendAt, stopSignal) : gateHandle.join(opensAt, sendAt)));
      } catch (error) {
        // OR-HOST §3: gestoppt am Wartepunkt → kein Fehler des Wartepunkts (still, Stopp am Rand von runJob).
        if (error instanceof JobStopped || isStopped()) {
          throw new JobStopped();
        }
        // A4: Fehler des Wartepunkts laut, dann der bestehende Ausnahmeweg (NEEDS_ATTENTION) ohne Request.
        logger?.log("fire.gate-error", { error: describeError(error) });
        notify("alarm", "fire.gate-error");
        throw error;
      }
      // Kein Timer zwischen Freigabe und Dispatch: nur synchrone Prüfungen bis zum ersten gate.load.
      if (!release.shared) {
        // A4: verspäteter Beitritt, einzeln gefeuert (laut und weiter).
        notify("info", "fire.late-join");
      }
      // A3: entschärft/gestoppt zwischen Beitritt und Freigabe → kein Request (laut über job.stopped-by-user).
      if (isStopped()) {
        logger?.log("fire.stopped-before-release", { rank: release.rank });
        step({ type: "stop" });
        return;
      }
      if (state.phase !== "FIRING") {
        logger?.log("fire.not-firing-after-release", { phase: state.phase });
        return;
      }
    } else {
      await clockService.waitPrecisely(sendTimeOf(anchor));
      // D-128 Punkt 7: Stopp auch im Einzel-Wartepfad (ohne Wartepunkt) vor dem ersten Request.
      if (isStopped()) {
        logger?.log("fire.stopped-before-release", { rank: null });
        step({ type: "stop" });
        return;
      }
    }
    const deadline = anchor.fireDeadline;
    // A3: Session schon verloren gemeldet (anderer Auftrag sah den Logout) → nicht mit der alten Session feuern,
    // sondern laut über die Erholung mit Mini-Vorprüfung (AC-11, D-056).
    let lostBeforeFire = session.current.phase !== "LOGGED_IN";
    if (lostBeforeFire) {
      logger?.log("fire.session-lost-before-release", { phase: session.current.phase });
    } else if (!session.isCurrent(target.epoch)) {
      // D-128 Punkt 5 (T6): Die Session wurde während des Wartens erneuert (anderer Auftrag, Nutzer). Die alte Kurs-URL
      // wird nie geladen: laut (Warnung), URL neu auflösen, Mini-Vorprüfung, dann weiter feuern.
      logger?.log("fire.session-changed", { from: target.epoch, to: session.epoch });
      if (deadlinePassed(sync.warnings, deadline)) {
        return;
      }
      if (!(await rebaseUrl())) {
        step({ type: "problem", reason: "login" });
        return;
      }
      const checked = await recoveryCheck(sync.warnings, deadline, opensAt);
      if (checked !== "fire") {
        return;
      }
    }
    // Feuer-Schleife; ausgeloggt → Erholung und weiter mit derselben Frist (S14–S16).
    for (;;) {
      if (!lostBeforeFire) {
        const previous: FireReport | null = fire;
        const report: FireReport = await runFireLoop(
          {
            target, groups: spec.groups, fireAt: anchor.start, waitlist: spec.waitlist, clockWarnings: sync.warnings,
            // D-347 A3: erster Reload mit Vorlauf vor dem Anker (sonst am Anker), danach präzise bis zum Anker warten.
            sendAt: sendTimeOf(anchor), waitPrecisely: (deadline: number) => clockService.waitPrecisely(deadline),
            // LB-VORLAUF (04 §4.4 Punkt 6): Messwerte in LPIS-Zeit und mit dem gewählten Vorlauf.
            // Nur ein mit Vorlauf berechneter Anker trägt ihn („Jetzt anmelden“ und geschätzter Anker nicht).
            lpisOffset: sync.offset, ...(anchor.arrivalOffset === undefined ? {} : { arrivalOffset: anchor.arrivalOffset }),
            clicksByGroup: state.clicksByGroup, onClick: (lv) => void step({ type: "clicked", lv }),
            // OR-SESSION-C §3: im Feuern ein erfolgloser Versuch (Backoff der Schleife), laut; die zweite in Folge beendet
            // die Schleife (UNEXPECTED_PAGES, GP43 F3).
            onUnexpectedPage: (pageClass) => {
              logger?.log("job.unexpected-page", { at: "FIRING", pageClass, count: 1 });
              notify("info", "job.unexpected-page");
              // OR-SESSION-E: auch im Feuern planmäßig über die Lease (der nächste Load sieht ggf. die neue Session).
              if (pageClass === "session-suspect") void suspectRenewal().catch((error: unknown) => logger?.log("job.session-suspect", { outcome: "failed", error: describeError(error) }));
            },
          },
          gate, clock, () => Promise.resolve(), logger,
        );
        // OR-HOST §3: nach dem Stopp keine Auswertung, keine Erholung (ein gesendeter Klick zählt über `clicksByGroup`).
        stopGuard();
        // Ohne neue Beobachtung (das Gate durfte vor der Frist nicht mehr laden) bleibt die letzte stehen: ausgeloggt.
        // GP43 F2: nur ein Ergebnis ohne Beobachtung wird ersetzt, nie ein Halt (Bremse, unklarer Start, Klickausgang).
        const unobserved = report.result.kind === "GAVE_UP" || report.result.kind === "NEVER_OPENED";
        fire = report.loads === 0 && unobserved && previous?.result.kind === "LOGGED_OUT" ? { ...report, result: previous.result } : report;
        if (fire.result.kind === "LOGGED_OUT" && fire.result.page !== null && fire.result.epoch !== null) {
          requestEpochOf.set(fire.result.page, fire.result.epoch);
        }
        if (fire.result.kind !== "LOGGED_OUT" || clock.now() >= deadline) {
          break;
        }
      }
      const renewed = !lostBeforeFire && session.current.phase === "LOGGED_IN" && !session.isCurrent(target.epoch);
      lostBeforeFire = false;
      // GP15 F3: nach Fristende kein Login-Einstieg (verspätetes Aufwachen mit verlorener oder erneuerter Session).
      if (deadlinePassed(fire?.clockWarnings ?? sync.warnings, deadline)) {
        return;
      }
      if (renewed) {
        // N2: Die Seite (bzw. die abgelehnte Navigation) gehörte zur alten Generation; die neue Session bleibt gültig.
        if (!(await rebaseUrl())) {
          step({ type: "problem", reason: "login" });
          return;
        }
      } else if (!(await recover("login", fire?.result.kind === "LOGGED_OUT" ? fire.result.page : null))) {
        // D-056: nach der Erholung nie direkt feuern, sondern über RECOVERING mit Mini-Vorprüfung.
        return;
      }
      const next = await recoveryCheck(fire?.clockWarnings ?? sync.warnings, deadline, opensAt);
      if (next !== "fire") {
        return;
      }
    }
    if (fire === null) {
      return;
    }
    if (fire.result.kind === "UNCLEAR_START") {
      unclearStart({ ok: false, error: { code: "invalid-state", details: "unclear-start" } });
      return;
    }
    if (fire.result.kind === "UNEXPECTED_PAGES") {
      // GP43 F3 (D-113): zweite unerwartete Seite in Folge im Feuern → laut anhalten (Alarm über `layout`).
      logger?.log("job.unexpected-page", { at: "FIRING", pageClass: fire.result.pageClass, count: 2 });
      step({ type: "problem", reason: "layout", details: "unexpected-page" });
      return;
    }
    if (fire.result.kind === "SESSION_BRAKE") {
      // D-049 a: Fehlerbremse der Session — laut anhalten, keine weiteren Aufrufe (L3, L5).
      logger?.log("job.session-brake", { loads: fire.loads, clicks: fire.clicks });
      step({ type: "problem", reason: "load-brake" });
      return;
    }
    if (fire.result.kind === "CLICK_REFUSED") {
      logger?.log("job.click-refused", { lv: fire.result.lv, reason: fire.result.reason });
      switch (fire.result.reason) {
        case "synthetic-signature":
          notify("alarm", "job.click-synthetic-signature");
          break;
        case "click-outcome-unknown":
          notify("alarm", "job.click-outcome-unknown");
          break;
        default:
          notify("alarm", "job.click-refused");
      }
    }
    const { outcome, lv, alert, position } = outcomeOf(fire);
    finish(outcome, lv, alert, fire.clockWarnings, position ?? null, fire.lastAnswer);
  };

  try {
    await body();
    // OR-HOST §3: Endet der Lauf nach dem Stopp ohne Endzustand (z. B. Feuer-Schleife nach abgelehnter Zulassung), gilt der Stopp.
    if (isStopped() && !isTerminal(state.phase)) {
      throw new JobStopped();
    }
  } catch (error) {
    if (error instanceof JobEnded) {
      return done();
    }
    if (error instanceof JobStopped || (isStopped() && !isTerminal(state.phase))) {
      // OR-HOST §3: Stopp ist kein Fehler (still und weiter, LE-026). Eine laufende Anfrage war schon zu Ende; danach nichts mehr.
      logger?.log("job.stopped", { phase: state.phase });
      if (!isTerminal(state.phase)) {
        step({ type: "stop" });
      }
      return done();
    }
    const details = describeError(error);
    logger?.log("job.exception", { details });
    if (!step({ type: "problem", reason: "exception", details })) {
      notify("alarm", "job.attention.exception");
    }
  } finally {
    releaseRenewalBarrier?.();
  }
  return done();
}
