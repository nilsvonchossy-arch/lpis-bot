import type { ClockWarning } from "./clock/clock-math.js";
import type { ClockProbe } from "./clock/clock-probe.js";
import type { InspectNode } from "./lpis/exploration-projection.js";
import type { ClickTarget, PageSnapshot } from "./lpis/model.js";

export type Result<T, E = PortError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export interface PortError {
  /**
   * `busy`: im selben Tab läuft schon ein Aufruf (L3, nie zwei Requests gleichzeitig).
   * `crashed`: der Tab (Renderer) ist abgestürzt (`render-process-gone`); der JobRunner erzeugt ihn neu (AC-29).
   */
  readonly code: "timeout" | "unavailable" | "invalid-state" | "busy" | "io" | "crashed";
  readonly details?: string;
}

/** Ladefehler am Netz oder Tab. Inhaltsbefunde und Zulassungsfehler gehören nicht dazu (D-113). */
export function isNetworkError<T>(result: Result<T>): result is { readonly ok: false; readonly error: PortError } {
  return !result.ok && (result.error.code === "io" || result.error.code === "timeout" ||
    result.error.code === "unavailable" || result.error.code === "crashed");
}

/** Alle Zeitpunkte sind Unix-Sekunden auf der monotonen Engine-Uhr. */
export interface Clock {
  now(): number;
  sleepUntil(deadline: number, signal?: AbortSignal): Promise<void>;
}

/**
 * OR-GP18 §2 (LB-40c-A-N5): Frist als Wert. Ein Zeitpunkt auf der monotonen Engine-Uhr (Sekunden) mit der Art der Frist,
 * damit Meldungen sagen, welche griff. Pflichtargument jeder blockierenden Grenze (Session-Einstieg, Uhrmessung,
 * Adaptervorgang, Beitritt im Scheduler); geprüft vor dem Start, beim Warten und beim Annehmen des Ergebnisses, jeweils
 * gegen `clock.now()`. Weitergegeben wird sie nur verkürzt (`earlier`), nie verlängert. `at: Infinity` heißt: noch
 * keine Frist bekannt (z. B. Auftrag ohne Öffnung vor der ersten Seite); das ist eine ausdrückliche Angabe.
 */
/** `click-outcome` (OR-N5, D-215): Warten auf die Antwort eines ausgelösten Klicks, Klickstart + navTimeout. */
/** `login-wait` (OR-HOST-A, D-302): eigene endliche Wartefrist eines Wartenden ohne bekannte Feuerfrist. */
export type DeadlineReason = "fire-deadline" | "final-sync" | "measure" | "caller" | "click-outcome" | "session-renewal" | "login-wait";

export interface Deadline {
  readonly at: number;
  readonly reason: DeadlineReason;
}

/**
 * OR-HOST-A Vorgabe 1 (D-302): Frist eines Wartens auf den Login-Port; immer endlich. Nur über `finiteDeadline` zu
 * erzeugen, das bei `Infinity`, `NaN` oder fehlendem Wert synchron wirft.
 */
declare const finiteBrand: unique symbol;
/** GP71 G2: Marke über ein nicht exportiertes Symbol; ein Objektliteral kann sie ohne Fabrik nicht tragen. */
export type FiniteDeadline = Deadline & { readonly [finiteBrand]: true };

export function finiteDeadline(at: number, reason: DeadlineReason): FiniteDeadline {
  if (typeof at !== "number" || !Number.isFinite(at)) {
    throw new RangeError("Wartefrist muss endlich sein");
  }
  return { at, reason } as FiniteDeadline;
}

export function deadlineAt(at: number, reason: DeadlineReason): Deadline {
  if (Number.isNaN(at)) {
    throw new RangeError("Invalid deadline");
  }
  return { at, reason };
}

/** Restzeit in Sekunden; ≤ 0 heißt abgelaufen. */
export function remaining(deadline: Deadline, now: number): number {
  return deadline.at - now;
}

export function expired(deadline: Deadline, now: number): boolean {
  return now >= deadline.at;
}

/** Die frühere zweier Fristen (bei Gleichstand die erste). */
export function earlier(a: Deadline, b: Deadline): Deadline {
  return b.at < a.at ? b : a;
}

/**
 * Ein Adapter kapselt genau einen Tab. Je Tab ist höchstens ein Aufruf aktiv: Ein weiterer Aufruf,
 * während einer läuft, wird nicht eingereiht, sondern sofort mit `busy` abgelehnt (L3, L5).
 */
/**
 * Zulassung einer Navigation (D-128, LB-51/OR-N3 §1.6): Der Adapter ruft sie unmittelbar vor dem Navigationsaufruf auf
 * (nach jeder Wartezeit davor, z. B. Tab-Bereitstellung), höchstens einmal je Aufruf. Sie prüft am Navigationspunkt
 * Frist nach Zweck, Session-Epoche, Session-Bremse und Budget im Zählfenster und reserviert den Start in der Historie.
 * Abgelehnt: keine Navigation, der Fehler wird unverändert zurückgegeben (`timeout/late-start`,
 * `invalid-state/session-changed`, `invalid-state/session-brake`, `invalid-state/budget`, `invalid-state/no-anchor`).
 * Zugelassen: `start()` genau dann, wenn die Navigation beginnt (Laden: direkt vor `goto`; Klick: wenn der Klick
 * ausgelöst wurde). Bricht der Adapter sicher vor jeder Navigation ab, kennzeichnet er den Fehler mit
 * `details: "not-started"`; jeder andere `io`/`timeout` gilt als möglicherweise gestartet und wird gebucht.
 * Liefert ein Adapter ohne Zulassung oder trotz Ablehnung eine Seite bzw. einen möglichen Klick, verletzt er den Vertrag
 * (gebucht, Ausnahme).
 */
export type NavigationAdmission = () => Result<{ readonly start: () => void }>;

/**
 * OR-FS §3.2 (D-192), OR-GP18 §2.2 (LB-40c-A-N5): Aufrufer-Frist eines Adaptervorgangs als Restbudget, vom Gate aus der
 * `Deadline` am Aufruf berechnet (der Adapter kennt die Engine-Uhr nicht). Der Adapter bricht nach
 * min(`budgetMs`, navTimeout) ab und stuft nach erreichter Phase ein, wie beim eigenen Budget (OR-40d), nie als Erfolg.
 * Pflichtargument aller drei Vorgänge.
 */
export interface OperationLimit {
  readonly budgetMs: number;
  readonly reason: DeadlineReason;
}

/** Restbudget einer Frist für einen Adaptervorgang (nie negativ; `Infinity` bleibt: dann gilt navTimeout). */
export function operationLimit(deadline: Deadline, now: number): OperationLimit {
  return { budgetMs: Math.max(0, remaining(deadline, now) * 1000), reason: deadline.reason };
}

/** Zeitvertrag eines Klicks über eine Prozessgrenze (F4). `clicked` beginnt das Antwortbudget. */
export interface ClickTiming {
  readonly startBy: Deadline;
  now(): number;
  awaitingConfirmation(): OperationLimit;
  clicked(at: number): OperationLimit;
}

/** D-362: Ein Leser je Planabruf und bestätigter Session. Nur Links des gelesenen Plans, keine Bedienung. */
export interface PlanReader {
  readPlan(signal?: AbortSignal): Promise<Result<InspectNode>>;
  readCourse(relativeHref: string, signal?: AbortSignal): Promise<Result<InspectNode>>;
}

export interface PageAdapter {
  /** Lädt die Seite und liest sie; `admit` direkt vor dem Navigationsaufruf (D-128). `limit`: Aufrufer-Frist (OR-GP18). */
  loadAndScan(url: string, admit: NavigationAdmission, limit: OperationLimit): Promise<Result<PageSnapshot>>;
  scan(limit: OperationLimit): Promise<Result<PageSnapshot>>;
  /**
   * Echter DOM-Klick (L1) auf den Button der Zielzeile im aktuell geladenen Dokument, danach Warten auf
   * die neue Seite. Vorher Pflicht: `checkClick` aus `lpis/click-guard` mit dem aktuellen Dokument und
   * dem zuletzt geklickten Dokument; bei Ablehnung kein Klick, sondern `invalid-state` mit dem Grund.
   * Unerwartete Dialoge werden gemeldet, nie bestätigt.
   */
  clickAndWait(target: ClickTarget, admit: NavigationAdmission, limit: OperationLimit, timing?: ClickTiming): Promise<Result<PageSnapshot>>;
  /**
   * Anzahl der Navigationen, die der Browser seit dem letzten Aufruf selbst ausgelöst hat (meta refresh, Seiten-JS),
   * also nicht durch Laden oder Klick des Adapters. Nur zur Aufzeichnung im RequestGate (D-061 e).
   */
  takeSelfNavigations?(): number;
}

export type SessionStatus =
  | { readonly kind: "LOGGED_IN"; readonly baseUrl: string; readonly since: number }
  | { readonly kind: "UNKNOWN" | "LOGGED_OUT" | "INTERACTIVE_REQUIRED" };

export interface SessionPort {
  check(): Promise<Result<SessionStatus>>;
  /**
   * Vor dem tatsächlichen Login-Start gegen die übergebene monotone Uhr prüfen. `signal` (LB-34-AUDIT-N3, OR-SESSION
   * §3.2): Lease eines planmäßigen Logins. Wird es abgebrochen, schließt der Host das versteckte Fenster sofort, räumt
   * seine Listener und liefert einen Fehler; späte Ereignisse ändern nichts mehr. Einziger Aufrufer: `SessionManager.login`.
   */
  silentLogin(notAfter: Deadline, clock: Pick<Clock, "now">, signal?: AbortSignal): Promise<Result<SessionStatus>>;
}

export interface HttpDateSample {
  /** Zeitpunkte unmittelbar vor der Anfrage und nach Empfang des Headers. */
  readonly t0: number;
  readonly t1: number;
  /** Date-Header als Unix-Zeitpunkt in ganzen Sekunden. */
  readonly server: number;
}

export interface NtpSample {
  /** Additiv zur Engine-Uhr, damit beide Quellen dieselbe Basis verwenden. */
  readonly offset: number;
  /** Rundlaufzeit in Sekunden. */
  readonly rtt: number;
}

/**
 * PR-43 A2 (PR-26 I1, PR-28 A1): Antwort eines Uhr-Transports mit Empfangsbeleg für sein Restbudget. `limit` ist genau
 * das übergebene Objekt; der Uhrdienst verwirft eine Stichprobe mit anderem Beleg laut.
 */
export type WithinLimit<T, L extends OperationLimit> = T & { readonly limit: L };

/**
 * Uhr-Transport (Electron-Adapter: `time-electron`, UI-3-H3). PR-43 A2: Das Restbudget ist Pflichtargument; der Transport
 * bricht nach min(eigene Zeitgrenze, `limit.budgetMs`) ab. Weil TypeScript eine Methode mit weniger Parametern sonst
 * still zuweist, verlangt der generische Rückgabetyp den Beleg `limit`: Ein Transport, der das Budget nicht annimmt,
 * kann ihn nicht liefern und ist nicht zuweisbar (Typtest `frist-wurzel.test.ts`).
 */
export interface TimeTransport {
  /** Eine Date-Stichprobe genau gegen `probe` (D-037 Auflage 2: derselbe Host und dieselbe Anfrageart wie der Reload). */
  measureHttpDate<L extends OperationLimit>(probe: ClockProbe, limit: L): Promise<Result<WithinLimit<HttpDateSample, L>>>;
  measureNtp<L extends OperationLimit>(server: string, limit: L): Promise<Result<WithinLimit<NtpSample, L>>>;
}

export interface Notifier {
  notify(notice: {
    readonly level: "info" | "result" | "alarm";
    readonly code: string;
  }): Promise<Result<void>>;
}

export interface Store<T> {
  read(): Promise<Result<T | null>>;
  write(value: T): Promise<Result<void>>;
}

export interface Logger {
  log(
    event: string,
    fields?: Readonly<Record<string, string | number | boolean | null>>,
  ): void;
}

/** Letzte belastbare Beobachtung beim Ende der Feuerphase (PR-44b M2). */
export const fireLastAnswers = ["full", "network", "button-changed", "none"] as const;
export type FireLastAnswer = (typeof fireLastAnswers)[number];

/**
 * Ereignisse der Engine nach außen (B8, D-023 Auflage b). Die UI (T2) zeigt `visible` an und alarmiert bei `alarm`;
 * `warnings` enthält alle Codes einschließlich der nur protokollierten. Jede Uhrmessung meldet sich, auch ohne
 * Warnung, damit eine frühere Anzeige zurückgesetzt werden kann.
 */
export type EngineNotice =
  | {
    readonly kind: "clock-warnings";
    readonly measuredAt: number;
    readonly warnings: readonly ClockWarning[];
    readonly visible: readonly ClockWarning[];
    readonly alarm: boolean;
  }
  /** Meldung aus Auftrag oder Session (LB-15); `code` hat einen Text in `texte.ts` (P-004), `alarm` laut melden (L5). */
  | {
    readonly kind: "notify";
    /** `opening`: Meldung zu einer Öffnung aller Aufträge (Zählfenster erweitert, Anker geschätzt; `jobId` null). */
    readonly source: "job" | "session" | "opening";
    readonly jobId: string | null;
    readonly level: "info" | "result" | "alarm";
    readonly code: string;
  }
  /** Endergebnis eines Auftrags mit LPIS-Originaltext (AC-09) und den Uhrwarnungen des Laufs. */
  | {
    readonly kind: "job-finished";
    readonly jobId: string;
    readonly outcome: string;
    readonly lv: string | null;
    readonly alert: string | null;
    /** Wartelistenposition (LB-41, D-114); `null`, wenn LPIS keine anzeigt oder der Auftrag nicht auf der Warteliste ist. */
    readonly position?: { readonly position: number; readonly total: number } | null;
    /** Bei GAVE_UP: letzte Beobachtung. Sonstige Ergebnisse brauchen keinen Feuergrund. */
    readonly lastAnswer?: FireLastAnswer;
    readonly clockWarnings: readonly ClockWarning[];
  };

export interface EngineEventSink {
  report(notice: EngineNotice): void;
}
