import { safeLogger } from "./safe-logger.js";
import { describeError } from "./describe-error.js";
import { clockConfig, engineConfig } from "../config.js";
import type { ClickTarget, PageSnapshot } from "../lpis/model.js";
import { sessionSuspect } from "../lpis/session-evidence.js";
import { deadlineAt, earlier, operationLimit, type ClickTiming, type Clock, type Deadline, type Logger, type NavigationAdmission, type OperationLimit, type PageAdapter, type PortError, type Result } from "../ports.js";
import type { OpeningBinding } from "./opening-binding.js";
import { overlaps, type OpeningKey, type SessionBrake, type StartSpan } from "./session-brake.js";

const burstEnd = engineConfig.retryPauses[0].until;
const burstLimit = engineConfig.openingLoadBudget - engineConfig.openingLoadReserve;
const unknownClick = { ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } } as const;

/**
 * D-347 A3: Zeitraum vor dem Anker, in dem nur ein Vorlauf-Request starten kann: [A − openingSendLead − arrivalOffsetMax, A).
 * Er liegt ganz in Z (Invariante zu ε), Vorbereitungsaufrufe starten dort nie (nur vor Z.start).
 */
export function earlyWindow(anchor: number): { readonly start: number; readonly end: number } {
  return { start: anchor - engineConfig.openingSendLead - Math.max(0, clockConfig.arrivalOffsetMax), end: anchor };
}

/** Backoff nach Zeit seit fireAt (L3, AC-08); nie unter `minRetryPause`. */
export function retryPause(sinceFire: number): number {
  const step = engineConfig.retryPauses.find(({ until }) => sinceFire < until);
  return Math.max(step?.pause ?? engineConfig.minRetryPause, engineConfig.minRetryPause);
}

/**
 * Zeitpunkt des nächsten Ladevorgangs (L3, AC-08). Grundtakt `retryPause` ab Start der letzten Navigation. In den
 * ersten `openingWindow` Sekunden gilt zusätzlich das Budget `openingLoadBudget` für alle Navigationen (Laden und
 * Absenden, L3.1): im Burst (bis zur ersten Pausenstufe, 2 s) höchstens Budget − Reserve, danach verteilen sich die
 * restlichen gleichmäßig bis zum Fensterende; ist das Budget verbraucht, erst nach dem Fenster wieder.
 */
export function nextLoadAt(fireAt: number, lastStarted: number, now: number, loadsInWindow: number): number {
  const since = now - fireAt;
  const paced = lastStarted + retryPause(since);
  const windowEnd = fireAt + engineConfig.openingWindow;
  if (now >= windowEnd) {
    return paced;
  }
  if (since < burstEnd && loadsInWindow < burstLimit) {
    return paced;
  }
  const remaining = engineConfig.openingLoadBudget - loadsInWindow;
  if (remaining <= 0) {
    return Math.max(paced, windowEnd);
  }
  return Math.max(paced, now + (windowEnd - now) / (remaining + 1));
}

/** Lesefehler, die während einer Warteseite nur eine Navigation des Browsers selbst bedeuten (D-061 e, LB-31 B1). */
const TRANSIENT_DURING_BUSY = new Set(["observe-failed", "navigation-in-progress"]);

/** Zähler des Gates (Timeline und Tests). */
export interface GateStats {
  readonly loads: number;
  readonly submits: number;
  /** Eigene Starts im Zählfenster Z (Laden + Absenden, aus der Historie), gegen `openingLoadBudget`. */
  readonly inWindow: number;
  /** Navigationen, die der Browser selbst ausgelöst hat (meta refresh, Seiten-JS): aufgezeichnet, nie blockiert (D-061 e). */
  readonly selfNavigations: number;
}

/** Kurs-URL mit der Session-Epoche, zu der sie aufgelöst wurde (OR-N3 §1.5). */
export interface CourseTarget {
  readonly url: string;
  readonly epoch: number;
}

/** Sicht des Gates auf die Session (SessionManager): Gilt die Epoche noch, und ist die Session angemeldet? */
export interface SessionView {
  isCurrent(epoch: number): boolean;
}

/**
 * Zweck einer Navigation (OR-N3 §1.4): `prep` (erster Load, Login-Rücksprung, Preflight, Keepalive, FINAL_SYNC,
 * Ersatz-Load) startet nur vor Z.start; `fire` (Feuer- und Recovery-Loads, Klick) nur mit festem Anker und bis zur
 * Feuerfrist. Es gibt keinen Standardzweck.
 */
export type NavigationPurpose = "prep" | "fire";

export interface GateOptions {
  readonly logger?: Logger;
  readonly onCrash?: () => PageAdapter | null;
  /** Session-Fehlerbremse über alle Tabs (D-049 a); ohne sie gilt nur das Budget dieses Gates. */
  readonly brake?: { readonly brake: SessionBrake; readonly jobId: string };
  /** Session-Epoche (OR-N3 §1.5); jede Zulassung prüft sie. */
  readonly session: SessionView;
  /**
   * LB-40c-A-N4 (OR-HOST §3, D-191): Auftrag entschärft bzw. gestoppt. Die Zulassung lehnt dann jede Navigation ab
   * (`invalid-state/stopped`, nichts gestartet, nicht gebucht, still: die Karte zeigt „entschärft“).
   */
  readonly stopped?: () => boolean;
  /**
   * OR-SESSION-E (R2-Rest): Eine ausgeloggte Seite, die erst nach der Frist ankommt, wird als Ergebnis verworfen, die
   * Beobachtung aber mit der Epoche der Anfrage weitergereicht (Aufzeichnen ist an keine Frist gebunden).
   */
  readonly onLateLogout?: (page: PageSnapshot, requestEpoch: number) => void;
  /**
   * D-272: Darf ein Logout-Dokument als Beleg dienen? Nein, solange ein fremdes Schutzfenster aktiv oder angekündigt
   * ist: dann liefert das Gate statt `LOGGED_OUT` `session-suspect` (Erholung nur über die Lease, Folgezähler D-113).
   */
  readonly evidenceUsable?: () => boolean;
}

/** Ausgang einer Zulassung (OR-N3 §1.6). */
type AdmissionState =
  | { readonly state: "not-asked" }
  | { readonly state: "refused"; readonly error: PortError }
  | { readonly state: "admitted"; readonly at: number };

/** Ein Start in der Historie (Zulassungszeitpunkt); reserviert, bis der Adapter ihn bucht oder sicher freigibt. */
interface Start {
  /** Zulassungszeitpunkt; bei ungeklärtem Start der früheste mögliche Start (Aufruf des Adapters). */
  readonly at: number;
  readonly kind: "load" | "submit";
  /** GP11 R1: spätester möglicher Start eines ungeklärten Starts (Antwort/Ausnahme); er zählt, wo [at, latest] ein Fenster schneidet. */
  readonly latest?: number;
}

const sameError = (left: PortError, right: PortError) => left.code === right.code && left.details === right.details;

/** Port-Vertragsbruch mit möglicherweise unkontrolliertem Start (GP11 R1): eigener Fehler, der Runner hält laut an. */
export const unclearStart: PortError = { code: "invalid-state", details: "unclear-start" };

/** Hat das Gate einen ungeklärten Start gemeldet (`unclearStart`)? */
export function isUnclearStart(result: Result<unknown>): boolean {
  return !result.ok && result.error.code === unclearStart.code && result.error.details === unclearStart.details;
}

function spanOf(start: Start): StartSpan {
  return start.latest === undefined ? start.at : { from: start.at, to: start.latest };
}

/**
 * Der einzige Netzweg eines Tabs (LB-22b, Skizze §3): Laden, Absenden und das Abwarten einer Warteseite laufen nur
 * hier, mit einem gemeinsamen L3-Budget und nie zwei Aufrufen zugleich. Feuer-Schleife und JobRunner sehen den
 * `PageAdapter` nicht; ein Statik-Test belegt, dass seine Methoden nur hier aufgerufen werden.
 *
 * LB-51 (OR-N3): Das Gate ist ab dem Konstruktor an genau eine Öffnung gebunden (`OpeningBinding`, Pflicht). Gezählt
 * wird aus der Starthistorie: Bei jeder Zulassung zählen alle eigenen Starts in Z (Budget, AC-08), die Starts in
 * [A, A + 2 s) (Burst) und über die Bremse die Starts aller Gates der Öffnung in Z (D-049 a). Liefert Laden oder
 * Absenden eine Warteseite, liest das Gate dasselbe Dokument erneut, ohne neu zu laden (L3.2, B4). Ein abgestürzter Tab
 * wird über `onCrash` neu erzeugt (AC-29).
 */
export class RequestGate {
  private lastStarted = Number.NEGATIVE_INFINITY;
  private active = false;
  private counts = { loads: 0, submits: 0, selfNavigations: 0 };
  private readonly history: Start[] = [];
  private busySettled = false;
  private registered: OpeningKey | null = null;
  private readonly identity = Symbol("gate");
  /** Nie werfend (R4): Protokollierung unterbricht keinen Unknown-Pfad. */
  private readonly logger: Logger | undefined;
  private page: PageAdapter;

  constructor(
    page: PageAdapter,
    private readonly clock: Clock,
    private readonly binding: OpeningBinding,
    private readonly options: GateOptions,
  ) {
    this.page = page;
    this.logger = safeLogger(options.logger);
  }

  get stats(): GateStats {
    return { ...this.counts, inWindow: this.startsIn(this.binding.window()) };
  }

  /** Zulassungszeitpunkte aller Starts (reserviert oder gebucht), für Bremse und Tests. */
  get starts(): readonly number[] {
    return this.history.map(({ at }) => at);
  }

  /** Start der letzten Navigation (Engine-Uhr). */
  get lastStartedAt(): number {
    return this.lastStarted;
  }

  /** Ob das letzte Ergebnis von Laden/Absenden eine abgewartete Warteseite war (Kontext `after-busy`). */
  get lastSettledBusy(): boolean {
    return this.busySettled;
  }

  /** Frühester Start der nächsten Navigation: Grundtakt ab dem letzten Start; ab dem Anker Takt und Budget nach AC-08. */
  nextAt(): number {
    const now = this.clock.now();
    const anchor = this.binding.anchor();
    if (!anchor) {
      return Math.max(now, this.lastStarted + engineConfig.minRetryPause);
    }
    const window = this.binding.window();
    const used = this.startsIn(window);
    const paced = nextLoadAt(anchor.start, this.lastStarted, now, used);
    // Budget in Z erschöpft: bis zum Ende von Z keine Navigation mehr (Z umfasst [A, A + 10 s)).
    const full = window !== null && now < window.end && used >= engineConfig.openingLoadBudget;
    // D-347 A3 (L3): höchstens ein Request vor dem Anker. Nach einem Vorlauf-Start wartet die nächste Navigation bis A.
    const early = now < anchor.start && this.startsIn(earlyWindow(anchor.start)) > 0;
    return Math.max(now, paced, full && window ? window.end : Number.NEGATIVE_INFINITY, early ? anchor.start : Number.NEGATIVE_INFINITY);
  }

  /**
   * Lädt die Seite frisch, frühestens zu `nextAt()`; eine Warteseite wird ohne neues Laden abgewartet. `deadline`
   * (OR-GP18 §2, Pflicht): späteste Zeit für Start, Adaptervorgang, Warteseite und Annahme des Ergebnisses; nach Zweck
   * weiter verkürzt (prep: Z.start, fire: Feuerfrist).
   */
  async load(target: CourseTarget, purpose: NavigationPurpose, deadline: Deadline): Promise<Result<PageSnapshot>> {
    const busyUntil = deadline.at;
    return this.exclusive(async () => {
      let result = await this.loadOnce(target, busyUntil, purpose);
      if (this.crashed(result)) {
        result = await this.loadOnce(target, busyUntil, purpose);
      }
      return this.settleBusy(result, purpose === "fire" ? this.deadlineOf(busyUntil, purpose) : busyUntil);
    });
  }

  /** Restbudget für den Adapter bis `finishBy` (Engine-Uhr), am Aufruf berechnet. */
  private limitOf(finishBy: number, purpose: NavigationPurpose): OperationLimit {
    return operationLimit(deadlineAt(finishBy, purpose === "prep" ? "caller" : "fire-deadline"), this.clock.now());
  }

  /** Späteste Startzeit einer Navigation (am Navigationspunkt gelesen): prep bis Z.start, fire bis zur Feuerfrist. */
  private deadlineOf(deadline: number, purpose: NavigationPurpose): number {
    if (purpose === "prep") {
      return Math.min(deadline, this.binding.window()?.start ?? Number.POSITIVE_INFINITY);
    }
    return Math.min(deadline, this.binding.anchor()?.fireDeadline ?? Number.NEGATIVE_INFINITY);
  }

  private async loadOnce(target: CourseTarget, deadline: number, purpose: NavigationPurpose): Promise<Result<PageSnapshot>> {
    let backoffUntil: number | undefined;
    for (;;) {
      // Nicht über die Frist hinaus warten; ob sie schon verstrichen ist, entscheidet die Zulassung am Navigationspunkt.
      const until = this.deadlineOf(deadline, purpose);
      // OR-GP18 §2.2: Ende des Vorgangs und Annahme gelten bis zur Frist des Aufrufers (fire: Feuerfrist). Z.start ist für
      // Vorbereitungs-Loads nur Startgrenze (OR-N3 §1.4); eine vorher gestartete Seite darf in Z ankommen (LB-51).
      const finishBy = purpose === "fire" ? until : deadline;
      const next = Math.max(this.nextAt(), backoffUntil ?? Number.NEGATIVE_INFINITY);
      await this.clock.sleepUntil(until === Number.NEGATIVE_INFINITY ? next : Math.min(next, until));
      if (backoffUntil !== undefined && this.clock.now() >= this.deadlineOf(deadline, purpose)) {
        return { ok: false, error: { code: "timeout", details: "late-start" } };
      }
      // D-128: Zulassung und Buchung am Navigationsaufruf im Adapter (nach Tab-Bereitstellung), nie vorher.
      const admission = this.admission("load", target.epoch, deadline, purpose);
      let result: Result<PageSnapshot>;
      try {
        // OR-FS §3.2, OR-GP18 §2.2: Der Vorgang endet spätestens an der Frist dieser Navigation (prep: Z.start bzw.
        // enger, fire: Feuerfrist); das Restbudget wird am Aufruf berechnet.
        result = await this.page.loadAndScan(target.url, admission.admit, this.limitOf(finishBy, purpose));
      } catch (error) {
        // F4 (GP10): Auch eine abgelehnte Promise wird nach dem Drei-Zustandsvertrag abgerechnet (möglicherweise
        // gestartet → gebucht und laut); die Ausnahme bleibt.
        admission.settle({ ok: false, error: { code: "io", details: "adapter-exception" } }, true);
        throw error;
      }
      result = admission.settle(result);
      this.recordSelfNavigations();
      // OR-GP18 §2.2 (c): Annahme gegen die Uhr, nicht gegen den Timer. Eine Seite nach der Frist gilt nie als Erfolg:
      // gestartet und gebucht, Ergebnis verworfen (still und weiter, `timeout/deadline`).
      if (result.ok && this.clock.now() > finishBy) {
        this.logger?.log("gate.late-result", { purpose, over: this.clock.now() - finishBy, kind: result.value.kind });
        if (result.value.kind === "LOGGED_OUT") {
          try {
            this.options.onLateLogout?.(result.value, target.epoch);
          } catch (error) {
            this.logger?.log("gate.late-logout-failed", { error: describeError(error) });
          }
        }
        return { ok: false, error: { code: "timeout", details: "deadline" } };
      }
      if (!result.ok && result.error.code === "invalid-state" && result.error.details === "budget") {
        // F5: Budget erschöpft (still und weiter). Kein Warten oder neuer Adapteraufruf über die Startfrist.
        backoffUntil = this.clock.now() + engineConfig.minRetryPause;
        continue;
      }
      return result;
    }
  }

  /** Eigene Starts im Fenster [start, end). */
  private startsIn(window: { readonly start: number; readonly end: number } | null): number {
    return window === null ? 0 : this.history.filter((start) => overlaps(spanOf(start), window)).length;
  }

  /** Meldet die Historie bei der Bremse an, sobald der Schlüssel der Bindung feststeht. */
  private brakeFor(): { readonly brake: SessionBrake; readonly key: OpeningKey } | null {
    const key = this.binding.key;
    const brake = this.options.brake;
    if (!brake || key === null) {
      return null;
    }
    if (this.registered !== key) {
      this.registered = key;
      brake.brake.register(brake.jobId, this.identity, key, () => this.history.map(spanOf));
    }
    return { brake: brake.brake, key };
  }

  /**
   * Zulassung einer Navigation (OR-N3 §1.3–1.6), atomar am Adapter: Frist nach Zweck → Session-Epoche → Bremse
   * ausgelöst? → in Z: eigenes Budget (Burst ab A) und Summe aller Gates in Z (Bremse) → Start in die Historie
   * (reserviert, Zeitpunkt der Zulassung). `settle` nach dem Adapter, mit drei Zuständen:
   * - nicht gefragt: Seite oder möglicher Klick → Vertragsfehler (gebucht, Ausnahme); `io`/`timeout` ohne
   *   `not-started` → möglicherweise gestartet (gebucht, laut); sonst sicherer Abbruch.
   * - abgelehnt: liefert der Adapter trotzdem eine Seite oder einen möglichen Klick → Vertragsfehler (gebucht, Ausnahme).
   * - zugelassen: sicher abgelehnter Klick (invalid-state/busy) oder `not-started` gibt die Reservierung frei; sonst gebucht.
   */
  private admission(kind: "load" | "submit", epoch: number, deadline: number, purpose: NavigationPurpose): {
    readonly admit: NavigationAdmission;
    readonly settle: (result: Result<PageSnapshot>, thrown?: boolean) => Result<PageSnapshot>;
    readonly refusal: () => PortError | null;
    readonly admittedAt: () => number | null;
  } {
    let outcome: AdmissionState = { state: "not-asked" };
    let entry: Start | null = null;
    let booked = false;
    // GP11 R1: frühester möglicher Start einer Navigation ohne gültige Zulassung (die Admission entsteht direkt vor dem Adapter).
    const invokedAt = this.clock.now();
    const book = (at: number, latest?: number) => {
      if (booked) {
        return;
      }
      booked = true;
      // Auch ein Start ohne `admit` (Vertragsbruch) gehört in die Summe der Bremse: Historie anmelden.
      this.brakeFor();
      if (entry === null) {
        entry = latest === undefined ? { at, kind } : { at, kind, latest };
        this.history.push(entry);
      }
      this.lastStarted = entry.at;
      this.counts[kind === "load" ? "loads" : "submits"] += 1;
      // GP10: kein Logger im synchronen Abschnitt zwischen Zulassung und Adapterstart; `announce` nach dem Adapter.
    };
    let announced = false;
    const announce = () => {
      if (booked && !announced && entry !== null) {
        announced = true;
        this.logger?.log("gate.navigate", { kind, purpose, at: entry.at, inWindow: this.startsIn(this.binding.window()) });
      }
    };
    const release = () => {
      if (entry !== null && !booked) {
        const index = this.history.indexOf(entry);
        if (index >= 0) {
          this.history.splice(index, 1);
        }
        entry = null;
        this.logger?.log("gate.reservation-released", { kind });
      }
    };
    const refuse = (error: PortError): Result<never> => {
      outcome = { state: "refused", error };
      return { ok: false, error };
    };
    const admit: NavigationAdmission = () => {
      if (outcome.state !== "not-asked") {
        // Eine Zulassung gilt für genau einen Navigationsaufruf.
        return refuse({ code: "invalid-state", details: "admission-reused" });
      }
      if (this.options.stopped?.()) {
        this.logger?.log("gate.stopped", { kind, purpose });
        return refuse({ code: "invalid-state", details: "stopped" });
      }
      const now = this.clock.now();
      if (purpose === "fire" && !this.binding.anchor()) {
        this.logger?.log("gate.no-anchor", { kind });
        return refuse({ code: "invalid-state", details: "no-anchor" });
      }
      const until = this.deadlineOf(deadline, purpose);
      if (now >= until) {
        this.logger?.log("gate.late-start", { kind, purpose, over: now - until });
        return refuse({ code: "timeout", details: "late-start" });
      }
      if (!this.options.session.isCurrent(epoch)) {
        this.logger?.log("gate.session-changed", { kind, epoch });
        return refuse({ code: "invalid-state", details: "session-changed" });
      }
      const braking = this.brakeFor();
      if (braking && braking.brake.isTripped(braking.key)) {
        return refuse(this.brakeRefusal(braking.brake, braking.key, null));
      }
      const window = this.binding.window();
      if (window !== null && now >= window.start && now < window.end) {
        const anchor = this.binding.anchor();
        const used = this.startsIn(window);
        const inBurst = anchor !== null && now >= anchor.start && now - anchor.start < burstEnd;
        // D-347 A3: Der Burst zählt ab dem ersten tatsächlichen Senden, also einschließlich eines Vorlauf-Requests.
        const burst = anchor === null ? 0 : this.startsIn({ start: earlyWindow(anchor.start).start, end: anchor.start + burstEnd });
        if (used >= engineConfig.openingLoadBudget || (inBurst && burst >= burstLimit)) {
          this.logger?.log("gate.budget-exhausted", { kind, inWindow: used, burst });
          return refuse({ code: "invalid-state", details: "budget" });
        }
        if (braking && !braking.brake.admit(braking.key, window)) {
          return refuse(this.brakeRefusal(braking.brake, braking.key, window));
        }
      }
      entry = { at: now, kind };
      this.history.push(entry);
      outcome = { state: "admitted", at: now };
      return { ok: true, value: { start: () => book(now) } };
    };
    const possibleNavigation = (result: Result<PageSnapshot>) =>
      result.ok || (kind === "submit" && result.error.code !== "invalid-state" && result.error.code !== "busy");
    /** Ungeklärter Start: gebucht von Aufruf bis jetzt, damit ein in Z begonnener Request in Z zählt. */
    const bookUnclear = () => book(invokedAt, this.clock.now());
    const violation = (reason: string) => {
      bookUnclear();
      this.logger?.log("gate.admission-missing", { kind, reason });
      throw new Error(`Port-Vertrag verletzt: ${kind} ${reason} (D-128, OR-N3 §1.6)`);
    };
    let settled = false;
    /** `thrown`: Der Adapter hat mit einer Ausnahme geendet (die Ausnahme reicht der Aufrufer weiter). */
    /** Rechnet ab und liefert das Ergebnis für den Aufrufer (ein ungeklärter Start wird zu `unclear-start`, GP11 R1). */
    const settle = (result: Result<PageSnapshot>, thrown = false): Result<PageSnapshot> => {
      // Genau einmal je Zulassung (auch wenn der Klickpfad nach einer Ausnahme erneut abrechnet).
      if (settled) {
        return result;
      }
      settled = true;
      try {
        return settleOnce(result, thrown);
      } finally {
        announce();
      }
    };
    const settleOnce = (result: Result<PageSnapshot>, thrown: boolean): Result<PageSnapshot> => {
      const possiblyStarted = !result.ok && (result.error.code === "io" || result.error.code === "timeout") &&
        result.error.details !== "not-started";
      switch (outcome.state) {
        case "not-asked": {
          if (possibleNavigation(result)) {
            violation("ohne Zulassung");
          }
          if (possiblyStarted) {
            // GP11 R1: Fehler nach einem Request ohne Zulassung = Vertragsbruch mit möglicherweise unkontrolliertem Start.
            // Gebucht ab dem Aufruf, laut, und als eigener Fehler weitergereicht (kein gewöhnlicher Netzfehler): der
            // Runner hält an.
            bookUnclear();
            this.logger?.log("gate.admission-missing", { kind, reason: "possibly-started", code: result.error.code });
            return { ok: false, error: unclearStart };
          }
          return result;
        }
        case "refused": {
          const refusal = outcome.error;
          if (!result.ok && sameError(result.error, refusal)) {
            return result;
          }
          // F4 (GP10): Seite, möglicher Klick oder io/timeout nach ignorierter Ablehnung → Vertragsbruch, gebucht, laut.
          if (possibleNavigation(result) || possiblyStarted) {
            if (thrown) {
              bookUnclear();
              this.logger?.log("gate.admission-missing", { kind, reason: "exception-after-refusal" });
              return result;
            }
            violation("trotz Ablehnung");
          }
          return result;
        }
        case "admitted": {
          if (booked) {
            return result;
          }
          const safe = !result.ok && (result.error.details === "not-started" ||
            (kind === "submit" && (result.error.code === "invalid-state" || result.error.code === "busy")));
          if (safe) {
            release();
          } else {
            book(outcome.at);
          }
          return result;
        }
      }
    };
    return {
      admit, settle,
      refusal: () => (outcome.state === "refused" ? outcome.error : null),
      admittedAt: () => (outcome.state === "admitted" ? outcome.at : null),
    };
  }

  private brakeRefusal(brake: SessionBrake, key: OpeningKey, window: { readonly start: number; readonly end: number } | null): PortError {
    this.logger?.log("gate.session-brake", { count: window ? brake.count(key, window) : -1, limit: brake.limit(key) });
    return { code: "invalid-state", details: "session-brake" };
  }

  /** Echter Klick über den Adapter (dort `checkClick` und frisches Urteil); zählt ins Budget (L3.1). */
  /**
   * `deadline`: Feuerfrist (Start des Klicks, Zulassung). Erst ein ausgelöster Klick startet die Antwortfrist
   * (Klickstart + navTimeout), ggf. verkürzt durch `cap`. Danach sind nur Warten und lokales Lesen erlaubt.
   */
  async submit(target: ClickTarget, epoch: number, deadline: Deadline, cap?: Deadline): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => {
      // D-128: Zulassung im Adapter direkt vor dem Klick; ein sicher abgelehnter Klick gibt seine Reservierung frei.
      const admission = this.admission("submit", epoch, deadline.at, "fire");
      const invokedAt = this.clock.now();
      const dispatchLimit = deadlineAt(invokedAt + engineConfig.navTimeout, "caller");
      const watchdog = cap ? earlier(cap, dispatchLimit) : dispatchLimit;
      const startBy = earlier(deadlineAt(this.deadlineOf(deadline.at, "fire"), "fire-deadline"), watchdog);
      const outcomeBy = (at?: number) => {
        const admittedAt = admission.admittedAt() ?? invokedAt;
        const limit = deadlineAt(Math.max(admittedAt, at ?? admittedAt) + engineConfig.navTimeout, "click-outcome");
        return cap ? earlier(cap, limit) : limit;
      };
      let clickAt: number | undefined;
      const latestConfirmation = deadlineAt(startBy.at + engineConfig.navTimeout, "caller");
      const timing: ClickTiming = {
        startBy,
        now: () => this.clock.now(),
        // Solange CDP noch keinen Ausführungszeitpunkt meldet, gilt höchstens die Antwortzeit
        // ab dem spätesten erlaubten Start. Der ermittelte Klickzeitpunkt verkürzt sie danach.
        awaitingConfirmation: () => operationLimit(cap ? earlier(cap, latestConfirmation) : latestConfirmation, this.clock.now()),
        clicked: (at) => {
          clickAt = at;
          return operationLimit(outcomeBy(at), this.clock.now());
        },
      };
      // LB-INT3: B10 (worker-3) und N1 (worker-2) vereinigt. Eine Ausnahme, jeder Lesefehler nach einer BUSY-Antwort
      // und jeder Fehler außer invalid-state/busy (Adapter hat sicher nicht geklickt) gelten als unklarer Klickausgang.
      let result: Result<PageSnapshot>;
      try {
        // Der Wächter begrenzt die CDP-Zustellung, auch wenn unklar bleibt, ob das Skript geklickt hat.
        result = await this.page.clickAndWait(target, admission.admit, operationLimit(watchdog, this.clock.now()), timing);
        admission.settle(result);
      } catch (error) {
        try {
          admission.settle({ ok: false, error: { code: "io" } }, true);
        } catch {
          // Vertragsfehler schon gebucht; der Ausgang bleibt unklar.
        }
        this.logger?.log("gate.click-outcome-unknown", { code: "exception", details: describeError(error) });
        return unknownClick;
      }
      // OR-N3 §1.6 (F5): Eine abgelehnte Zulassung (z. B. Frist verstrichen) ist ein sicherer Abbruch vor dem Klick.
      const refusal = admission.refusal();
      if (refusal && !result.ok && sameError(result.error, refusal)) {
        return result;
      }
      if (!result.ok && result.error.code === "invalid-state" && result.error.details === "late-start") {
        return result;
      }
      // Adapter mit synchronem Klick am admit melden keine separate Renderer-Zeit.
      const outcome = outcomeBy(clickAt);
      if (this.clock.now() > outcome.at) {
        this.logger?.log("gate.click-outcome-unknown", { code: "deadline", details: "click-outcome", over: this.clock.now() - outcome.at });
        return unknownClick;
      }
      // GP2 (LB-42): Das gesamte Abwarten nach einem möglichen Klick steht unter der Unknown-Regel. Es liest nur noch
      // lokal und erzeugt keinen neuen Tab (ein neuer Tab brächte keine Klarheit und könnte laden); auch eine Ausnahme
      // aus diesem Pfad ergibt einen unklaren Klickausgang statt eines allgemeinen Fehlers.
      let settled: Result<PageSnapshot>;
      try {
        this.recordSelfNavigations();
        // Warteseite nach dem Klick: lokal lesen bis `outcome` (kein Request); danach unklar.
        settled = await this.settleBusy(result, outcome.at, false);
        if (this.clock.now() > outcome.at) {
          this.logger?.log("gate.click-outcome-unknown", { code: "deadline", details: "click-outcome-busy" });
          return unknownClick;
        }
      } catch (error) {
        this.logger?.log("gate.click-outcome-unknown", { code: "exception", details: describeError(error) });
        return unknownClick;
      }
      if (result.ok && !settled.ok) {
        // Nach einer BUSY-Antwort kann ein Lesefehler kein sicherer Klickabbruch mehr sein (B10).
        this.logger?.log("gate.click-outcome-unknown", { code: settled.error.code, details: settled.error.details ?? "after-busy" });
        return unknownClick;
      }
      return this.clickOutcome(settled);
    });
  }

  /**
   * B10/N1 (LB-27, LB-31): Nur invalid-state und busy belegen, dass der Adapter nicht geklickt hat. Jeder andere Fehler
   * (crashed, io, timeout …, auch beim Abwarten einer Warteseite danach) kann nach einem ausgelösten Klick kommen:
   * dann unklar statt eines zweiten Klicks. Der Submit bleibt im Budget, der Tab wird hier nicht neu erzeugt.
   */
  private clickOutcome(result: Result<PageSnapshot>): Result<PageSnapshot> {
    if (result.ok || result.error.code === "invalid-state" || result.error.code === "busy") {
      return result;
    }
    this.logger?.log("gate.click-outcome-unknown", { code: result.error.code, details: result.error.details ?? "" });
    return unknownClick;
  }

  /** Liest das aktuelle Dokument erneut, ohne Netz (kein Budget); der Lesevorgang endet spätestens an `deadline`. */
  async observe(deadline: Deadline): Promise<Result<PageSnapshot>> {
    return this.exclusive(async () => this.observeNow(true, deadline.at));
  }

  /** Lokales Lesen; `recreate`: ein abgestürzter Tab wird über `onCrash` ersetzt (nie nach einem möglichen Klick, GP2). */
  private async observeNow(recreate: boolean, until: number): Promise<Result<PageSnapshot>> {
    // F2: Der Wecker kann verspätet laufen. Auch ein rechtzeitig gestarteter Scan kann zu spät antworten.
    const now = this.clock.now();
    const late: Result<never> = { ok: false, error: { code: "timeout", details: "deadline" } };
    if (now >= until) {
      return late;
    }
    let result: Result<PageSnapshot>;
    try {
      result = await this.page.scan(operationLimit(deadlineAt(until, recreate ? "caller" : "click-outcome"), now));
    } catch (error) {
      // Lesen genau während einer Selbst-Navigation des Browsers (meta refresh): kein Abbruch, später erneut lesen.
      this.logger?.log("gate.observe-failed", { error: describeError(error) });
      result = { ok: false, error: { code: "io", details: "observe-failed" } };
    }
    if (this.clock.now() > until) {
      return late;
    }
    if (recreate && this.crashed(result)) {
      return { ok: false, error: { code: "io", details: "tab-recreated" } };
    }
    return result;
  }

  /** Warteseite: dasselbe Dokument erneut lesen, bis die Tabelle steht oder `busyTimeout`/Frist abläuft (L3.2). */
  private async settleBusy(first: Result<PageSnapshot>, busyUntil: number, recreate = true): Promise<Result<PageSnapshot>> {
    this.busySettled = first.ok && first.value.kind === "BUSY";
    if (!first.ok || first.value.kind !== "BUSY") {
      return first;
    }
    const until = Math.min(this.clock.now() + engineConfig.busyTimeout, busyUntil);
    let current: Result<PageSnapshot> = first;
    while (current.ok && current.value.kind === "BUSY" && this.clock.now() < until) {
      await this.clock.sleepUntil(Math.min(this.clock.now() + engineConfig.busyPoll, until));
      if (this.clock.now() >= until) {
        break;
      }
      const observed = await this.observeNow(recreate, until);
      // Lesen während einer Selbst-Navigation (observe-failed, navigation-in-progress): bis zur Frist erneut lesen (B1).
      current = !observed.ok && TRANSIENT_DURING_BUSY.has(observed.error.details ?? "") ? first : observed;
      this.recordSelfNavigations();
    }
    if (current.ok && current.value.kind === "BUSY" && this.clock.now() > busyUntil) {
      current = { ok: false, error: { code: "timeout", details: "deadline" } };
    }
    this.logger?.log("gate.busy-ended", { kind: current.ok ? current.value.kind : current.error.code, loads: this.counts.loads });
    return current;
  }

  /** Navigationen des Browsers selbst nur zählen und in die Timeline schreiben (D-061 e). */
  private recordSelfNavigations(): void {
    const seen = this.page.takeSelfNavigations?.() ?? 0;
    if (seen > 0) {
      this.counts.selfNavigations += seen;
      this.logger?.log("gate.self-navigation", { count: seen, total: this.counts.selfNavigations });
    }
  }

  private crashed(result: Result<PageSnapshot>): boolean {
    if (result.ok || result.error.code !== "crashed" || !this.options.onCrash) {
      return false;
    }
    const next = this.options.onCrash();
    if (!next) {
      return false;
    }
    this.page = next;
    return true;
  }

  private async exclusive(run: () => Promise<Result<PageSnapshot>>): Promise<Result<PageSnapshot>> {
    if (this.active) {
      return { ok: false, error: { code: "busy" } };
    }
    this.active = true;
    try {
      return this.withoutBlockedEvidence(await run());
    } finally {
      this.active = false;
    }
  }

  /** D-272: eine Stelle für alle Ergebnisse (Load, Warteseite, Klickantwort, Nachlesen). */
  private withoutBlockedEvidence(result: Result<PageSnapshot>): Result<PageSnapshot> {
    if (!result.ok || result.value.kind !== "LOGGED_OUT" || this.options.evidenceUsable === undefined) return result;
    let usable = true;
    try {
      usable = this.options.evidenceUsable();
    } catch (error) {
      usable = false;
      this.logger?.log("gate.evidence-check-failed", { error: describeError(error) });
    }
    if (usable) return result;
    this.logger?.log("gate.evidence-deferred", { evidence: result.value.evidence });
    return { ok: true, value: sessionSuspect };
  }
}
