import { engineConfig, maxSessionTtl } from "../config.js";
import { describeError } from "./describe-error.js";
import { deadlineAt, earlier, expired, type Clock, type Deadline, type EngineEventSink, type Logger, type PortError, type Result, finiteDeadline, type FiniteDeadline, type SessionPort, type SessionStatus } from "../ports.js";
import { safeLogger } from "./safe-logger.js";
import { PortWait } from "./port-wait.js";
import {
  initialSessionState, transitionSession, type SessionEffect, type SessionEvent, type SessionState,
} from "./session-machine.js";

interface LoginWaiter {
  readonly notAfter: Deadline;
  readonly clock: Pick<Clock, "now">;
  accept(result: Result<string>): void;
  /** OR-HOST-C (D-306): Der stille Port verlangt eine sichtbare Anmeldung → dieses Warten endet sofort laut. */
  interactiveRequired?(): void;
}

/**
 * LB-34-AUDIT-N3 (OR-SESSION §3.1): Grund eines Login-Starts, geschlossen. `logout-observed` nur mit Beleg der Epoche,
 * deren Abmeldung eine gelesene Seite zeigte; `initial` nur ohne bisherige Session; alles andere ist `planned`.
 */
export type LoginReason = "initial" | "user-visible" | "logout-observed" | "planned";
/** Beleg (OR-SESSION-C): entsteht nur in `session-evidence.ts` (Klassifikation), hier nur verwendet. */
import type { LogoutEvidence } from "../lpis/session-evidence.js";
export type { LogoutEvidence };
/**
 * Was ein Aufrufer von `ensure` als Grund vorlegt. Ohne Angabe ist es eine URL-Neuauflösung (D-260, LB-34-AUDIT-N5):
 * Sie übernimmt nur eine bestehende Session oder tritt einem laufenden Login bei und startet nie einen Login.
 * `planned` legt nur der ausdrückliche Erneuerungseinstieg (`renewScheduled`) vor.
 */
export type LoginRequest =
  | { readonly reason: "initial" }
  | { readonly reason: "user-visible" }
  | { readonly reason: "planned" }
  /** OR-HOST-D F2 (D-307), Auslöser (a): nur intern aus `appLoginReturned`. */
  | { readonly reason: "app-login" }
  | { readonly reason: "logout-observed"; readonly evidence: LogoutEvidence };
/** OR-SESSION §3.4: warum keine Session da ist (nur außerhalb von LOGGED_IN). */
export type LoggedOutCause = "logout-observed" | "never-logged-in" | "user-logout" | "interactive-required";

/** Lease eines planmäßigen Logins (OR-SESSION §3.2): harte Höchstdauer, zugleich AbortSignal bis in den Host. */
interface Lease {
  readonly owner: string;
  readonly start: number;
  readonly end: number;
  readonly controller: AbortController;
  /** Ergebnis für Beitretende derselben Öffnung (Früh-Erneuerung). */
  readonly done: Promise<RenewalOutcome>;
  aborted: string | null;
}

/** Ergebnis einer planmäßigen Erneuerung bei bestehender Session (transaktional, §3.4). */
type RenewalOutcome =
  | { readonly kind: "renewed"; readonly baseUrl: string }
  | { readonly kind: "kept"; readonly error: PortError }
  | { readonly kind: "deferred" };

/**
 * SessionManager (04 §3.1, §9): führt den Session-Automaten aus und ist der einzige Ort, der den Login-Port aufruft
 * (`login`, höchstens ein Login zur Zeit). Aufträge fordern eine Session mit `ensure` an; Anforderungen während eines
 * Logins werden zusammengefasst. Braucht der Login Passwort oder 2FA, meldet er laut (L5) und wartet, bis der Nutzer
 * sich im sichtbaren Fenster angemeldet hat (`userLoggedIn`). Nie logout, nie Zugangsdaten (L2/L4).
 *
 * LB-34-AUDIT-N3 (OR-SESSION, D-260, D-098 Punkt 3 präzisiert): Jeder Login braucht einen Grund (§3.1). Ein
 * planmäßiger Login nimmt eine Lease und startet nur, wenn sie kein fremdes Schutzfenster berührt (§3.2); jeder
 * Fensterbeginn (`enterProtection`) bricht eine fremde Lease sofort ab (§3.3). Ein planmäßiger Login ist transaktional:
 * Er übernimmt eine neue Epoche oder lässt die bestehende Session unverändert (§3.4).
 */
/** Uhr lesen; wirft sie, `null` (OR-HOST-A Vorgabe 4: Uhrfehler = Frist erreicht). */
function readClockSafely(clock: Pick<Clock, "now">): number | null {
  try {
    const now = clock.now();
    return typeof now === "number" && !Number.isNaN(now) ? now : null;
  } catch {
    return null;
  }
}

export class SessionManager {
  private state: SessionState = initialSessionState;
  private readonly waiters = new Map<string, LoginWaiter[]>();
  private epochCount = 0;
  private readonly renewalBarriers = new Map<symbol, { readonly at: number; readonly owner: string | undefined }>();
  private readonly renewedOpenings = new Map<number, number>();
  /** §3.4: Grund für „keine Session“ und die Epoche des Belegs (nur bei `logout-observed`). */
  private outCause: { readonly cause: LoggedOutCause; readonly epoch: number | null } = { cause: "never-logged-in", epoch: null };
  /** Laufende Lease (höchstens eine) und ob der Login im Automaten (ohne bestehende Session) läuft. */
  private lease: Lease | null = null;
  private machineLease: Lease | null = null;
  /** Grund des nächsten Login-Starts im Automaten (für Protokoll und Invariante c). */
  private pendingReason: { readonly reason: LoginReason; readonly evidenceEpoch: number | null } | null = null;
  /**
   * OR-HOST-D F1 (D-307): Zustand `renewal: "interactive-required"`. Eine planmäßige/frühe Erneuerung verlangte die
   * sichtbare Anmeldung; die bestehende Session gilt weiter, aber keine weitere stille Erneuerung derselben Epoche
   * (Früh-Erneuerung, FINAL_SYNC-Rückfall, Wiederholung), bis ein Auslöser (F2) oder eine neue Epoche kommt.
   */
  private awaitingUser = false;
  /**
   * LB-HOST1-N8 (GP74 F3, D-308): Freigabe genau einer stillen Port-Zulassung trotz Grund `renewal`. Ein Auslöser setzt
   * sie; sie wird mit der ersten angenommenen Lease verbraucht. Der Grund selbst endet nur mit erfolgreicher Erneuerung
   * bzw. Epochenwechsel; jeder andere Ausgang (Netzfehler, kept, Abbruch) lässt die Sperre stehen.
   */
  private renewalPass = false;
  /**
   * LB-HOST1-N4/N6 (OR-HOST-B/C, D-303/D-306): der laufende stille Login-Vorgang, auf den Aufträge warten, mit seiner
   * Frist auf der Engine-Uhr (Start + loginMaxDuration). Einen sichtbaren Vorgang gibt es im Kandidaten nicht (D-296).
   */
  private loginProcess: { readonly end: number; readonly clock: Pick<Clock, "now"> } | null = null;
  /** D-098 Punkt 5: letzte bestätigte Aktivität der aktuellen Epoche (Engine-Uhr); gilt nur angemeldet. */
  private activityAt: number | null = null;

  /** Nie werfend (LB-40b-N3, N6): ein Logger-Fehler unterbricht keinen Login und keine Wartenden. */
  private readonly logger: Logger | undefined;

  constructor(
    private readonly port: SessionPort,
    private readonly sink?: EngineEventSink,
    logger?: Logger,
  ) {
    this.logger = safeLogger(logger);
  }

  get current(): SessionState {
    return this.state;
  }

  /** Eine planmäßige Erneuerung verlangte die sichtbare Anmeldung; die bestehende Session gilt bis dahin weiter. */
  get awaitingUserLogin(): boolean {
    return this.awaitingUser && this.state.phase === "LOGGED_IN";
  }

  /** OR-HOST-D F1/F2: Grund `renewal: "interactive-required"` bei bestehender Session (sonst `null`). */
  get renewal(): "interactive-required" | null {
    return this.awaitingUserLogin ? "interactive-required" : null;
  }

  /** OR-HOST-D F1: stille Erneuerung gesperrt (laut im Log, kein Port-Aufruf), außer mit offener Einmal-Freigabe (N8). */
  private renewalBlocked(jobId: string, kind: string): boolean {
    if (!this.awaitingUserLogin || this.renewalPass) return false;
    this.logger?.log("session.renewal-blocked", { job: jobId, kind, reason: "interactive-required" });
    return true;
  }

  /** §3.4: Grund, warum keine Session da ist (`null` angemeldet). */
  get loggedOutCause(): LoggedOutCause | null {
    return this.state.phase === "LOGGED_IN" ? null : this.outCause.cause;
  }

  /**
   * Session-Epoche (LB-51, OR-N3 §1.5): steigt bei jedem Verlassen von LOGGED_IN (Ablauf, Fehler, Daten löschen) und bei
   * jedem neuen LOGGED_IN bzw. neuen Session-Pfad. Eine Kurs-URL gilt nur in ihrer Epoche und nur angemeldet.
   */
  get epoch(): number {
    return this.epochCount;
  }

  /** Gilt eine zu `epoch` aufgelöste Kurs-URL noch? Nur angemeldet und nur in derselben Epoche. */
  isCurrent(epoch: number): boolean {
    return this.state.phase === "LOGGED_IN" && this.state.baseUrl !== null && epoch === this.epochCount;
  }

  /** Session-Pfad und Epoche als zusammengehöriger Stand (N2): beides im selben Augenblick gelesen. */
  snapshot(): { readonly baseUrl: string | null; readonly epoch: number } {
    return { baseUrl: this.state.phase === "LOGGED_IN" ? this.state.baseUrl : null, epoch: this.epochCount };
  }

  /** Absoluter Ablauf ab bestätigtem Login. Erfolgreiches Lesen verändert ihn nicht (D-235). */
  absoluteExpiry(ttl: number): number | null {
    return this.state.phase === "LOGGED_IN" && this.state.since !== null ? this.state.since + Math.min(ttl, maxSessionTtl) : null;
  }

  /**
   * D-098 Punkt 5: Ein Auftrag meldet eine bestätigte Aktivität (erfolgreicher Keepalive mit angemeldeter Seite).
   * Nur für die Epoche, zu der die gelesene Seite gehört (N2); eine ältere Meldung zählt nicht.
   */
  confirmActivity(epoch: number, at: number): void {
    if (!this.isCurrent(epoch)) return;
    if (this.activityAt === null || at > this.activityAt) this.activityAt = at;
  }

  /** Letzte bestätigte Aktivität; ohne Meldung der Login selbst (`since`). `null`, wenn nicht angemeldet. */
  lastActivity(): number | null {
    if (this.state.phase !== "LOGGED_IN" || this.state.since === null) return null;
    return this.activityAt === null ? this.state.since : Math.max(this.activityAt, this.state.since);
  }

  /**
   * Kündigt das Schutzfenster eines Auftrags ab `at` an (geplanter FINAL_SYNC-Beginn, LB-51: im Voraus bekannt). Eine
   * Lease prüft beim Start alle angekündigten fremden Fenster (§3.2). Reicht eine laufende fremde Lease über `at`
   * hinaus, wird sie sofort abgebrochen: dieselbe Wirkung wie der Fensterbeginn, nur früher.
   */
  protectRenewalFrom(at: number, owner?: string): () => void {
    const token = Symbol();
    this.renewalBarriers.set(token, { at, owner });
    const lease = this.lease;
    if (lease !== null && lease.aborted === null && (owner === undefined || owner !== lease.owner) && at < lease.end) {
      this.abortLease(lease, "protection-announced", owner);
    }
    return () => { this.renewalBarriers.delete(token); };
  }

  /**
   * OR-SESSION §3.3: Ein Auftrag betritt sein Schutzfenster (Beginn FINAL_SYNC bzw. Sofortauftrag in FIRING). Synchron
   * und in einem Schritt: Fenster eintragen und eine laufende fremde planmäßige Lease abbrechen. Der Auftrag wartet nicht
   * auf den Login; die bestehende Session bleibt in Kraft.
   */
  enterProtection(jobId: string, at: number): () => void {
    const token = Symbol();
    this.renewalBarriers.set(token, { at, owner: jobId });
    const lease = this.lease;
    if (lease !== null && lease.aborted === null && lease.owner !== jobId) {
      this.abortLease(lease, "protection-entered", jobId);
    }
    return () => { this.renewalBarriers.delete(token); };
  }

  private abortLease(lease: Lease, cause: string, by: string | undefined): void {
    lease.aborted = cause;
    this.logger?.log("session.scheduled-renewal-aborted", { job: lease.owner, by: by ?? null, cause });
    try {
      lease.controller.abort(cause);
    } catch (error) {
      this.logger?.log("session.lease-abort-failed", { error: describeError(error) });
    }
  }

  /**
   * D-272 (D-271 Folgeregel): Ein fremdes Schutzfenster ist aktiv oder angekündigt. Dann gibt es keinen Ausnahme-Login
   * aus `logout-observed`; ein Beleg zählt wie `session-suspect` (Erholung nur planmäßig über die Lease).
   */
  foreignProtection(jobId: string): boolean {
    return this.foreignBoundary(jobId) < Number.POSITIVE_INFINITY;
  }

  /** Früheste angekündigte bzw. aktive Schutzgrenze **anderer** Aufträge (eine Sperre ohne Besitzer gilt als fremd). */
  private foreignBoundary(owner: string): number {
    const foreign = [...this.renewalBarriers.values()].filter((barrier) => barrier.owner === undefined || barrier.owner !== owner);
    return foreign.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...foreign.map(({ at }) => at));
  }

  /**
   * §3.2: Lease [now, now + loginMaxDuration] nur, wenn sie ganz frei ist: kein fremdes Fenster aktiv und keines beginnt
   * vor ihrem Ende; auch die eigene Frist `deadline` muss sie fassen. Sonst `null` (verschieben, nichts entwerten, Log).
   */
  private takeLease(jobId: string, kind: string, deadline: Deadline | null, now: number): Lease | null {
    // D-274: Ein abgebrochener Vorgänger (z. B. durch die Abmeldung beendete planmäßige Erneuerung) blockiert nur einen
    // planmäßigen Start; der Login nach Beleg nimmt eine neue Lease (dessen Abwicklung prüft `this.lease === lease`).
    if (this.lease !== null && (deadline !== null || this.lease.aborted === null)) return null;
    const boundary = Math.min(deadline?.at ?? Number.POSITIVE_INFINITY, this.foreignBoundary(jobId));
    // Start nur mit loginMaxDuration Platz vor der Grenze. Planmäßig endet die Lease danach hart; nach Beleg (ohne eigene
    // Frist, D-274) endet sie an der frühesten fremden Grenze, damit die AC-11-Erholung ihre Port-Frist behält.
    const end = deadline === null ? boundary : now + engineConfig.loginMaxDuration;
    // LB-HOST1 (D-294, PR-62m B-1): Abstand ε zur Grenze; Gleichheit mit `start + loginMaxDuration` reicht nicht.
    if (!(boundary >= now + engineConfig.loginMaxDuration + engineConfig.leaseBoundaryMargin)) {
      this.logger?.log("session.scheduled-renewal-deferred", { job: jobId, kind, deadline: boundary, budget: boundary - now });
      return null;
    }
    const controller = new AbortController();
    let settle!: (outcome: RenewalOutcome) => void;
    const done = new Promise<RenewalOutcome>((resolve) => { settle = resolve; });
    const lease: Lease & { settle: (outcome: RenewalOutcome) => void } = { owner: jobId, start: now, end, controller, done, aborted: null, settle };
    this.lease = lease;
    return lease;
  }

  /** LB-HOST1-N8 (GP74 F3): Eine angenommene Lease verbraucht die Einmal-Freigabe (genau eine Port-Zulassung). */
  private consumePass(jobId: string): void {
    if (!this.renewalPass) return;
    this.renewalPass = false;
    this.logger?.log("session.renewal-pass-used", { job: jobId });
  }

  private releaseLease(lease: Lease, outcome: RenewalOutcome): void {
    if (this.lease === lease) this.lease = null;
    if (this.machineLease === lease) this.machineLease = null;
    (lease as Lease & { settle: (outcome: RenewalOutcome) => void }).settle(outcome);
  }

  /** Gilt die Lease noch (nicht abgebrochen, nicht abgelaufen, noch die laufende)? Nur synchron mit der Übernahme prüfen. */
  private leaseValid(lease: Lease, now: number): boolean {
    return lease.aborted === null && now <= lease.end && (this.lease === lease || this.machineLease === lease);
  }

  /**
   * Einziger Aufruf des Login-Ports (OR-SESSION §3.1, S7). Ein synchroner Wurf läuft wie eine abgelehnte Promise
   * (F7, OR-N3 §1.7) und wird zu einem Fehlerergebnis.
   */
  private login(reason: LoginReason, notAfter: Deadline, clock: Pick<Clock, "now">, lease: Lease | null, evidenceEpoch: number | null): Promise<Result<SessionStatus>> {
    this.logger?.log("session.login-start", {
      reason, deadline: notAfter.at, lease: lease === null ? null : lease.end, job: lease === null ? null : lease.owner,
      ...(evidenceEpoch === null ? {} : { evidenceEpoch }),
    });
    return Promise.resolve()
      .then((): Promise<Result<SessionStatus>> => {
        // D-274: letzte Prüfung synchron unmittelbar vor dem Port-Aufruf (kein await dazwischen): Ist inzwischen ein
        // fremdes Fenster aktiv, endet die Lease hier, auch wenn es ohne enterProtection eingetragen wurde.
        if (lease !== null && lease.aborted === null && this.foreignBoundary(lease.owner) <= clock.now()) {
          this.abortLease(lease, "protection-active", undefined);
        }
        if (lease !== null && lease.aborted !== null) {
          // Eine Schutzgrenze zwischen Zulassung und Port-Start bricht vor dem Start ab (kein Fenster, keine Anfrage, L3).
          this.logger?.log("session.login-cancelled", { job: lease.owner, cause: lease.aborted });
          return Promise.resolve({ ok: false, error: { code: "timeout", details: `renewal-${lease.aborted}` } });
        }
        return this.port.silentLogin(notAfter, clock, ...(lease === null ? [] as const : [lease.controller.signal] as const));
      })
      .catch((error: unknown): Result<never> => ({ ok: false, error: { code: "io", details: describeError(error) } }));
  }

  /**
   * LB-HOST1-N1 (GP68 H1, D-299): Eine planmäßige Erneuerung (Lease) endet für den Manager spätestens an ihrer Port-Frist,
   * auch wenn der Host sein Fenster nicht bestätigt zerstören konnte (dann bleibt die Port-Promise offen). Der Weg über
   * `ensure` hat schon seinen Wecker je Wartendem (b) und lässt den Login bewusst weiterlaufen (OR-GP18 §2.2). Ab der Frist: laut
   * `session.port-unconfirmed` und `timeout/port-unconfirmed`; die Aufrufer gehen ihren vorhandenen Fristausgang. Ein
   * spätes Port-Ergebnis wird verworfen. Den Fensterplatz hält der Host unabhängig davon gesperrt (kein zweites Fenster).
   * Feuert der Wecker vor der Engine-Frist (Echtzeit gegen Engine-Uhr), wird er nachgestellt; eine werfende Uhr gilt als
   * „Frist erreicht“ (sicher: nicht weiter warten, nichts übernehmen).
   */
  private untilPortDeadline(port: Promise<Result<SessionStatus>>, notAfter: Deadline, clock: Pick<Clock, "now">, reason: LoginReason): Promise<Result<SessionStatus>> {
    // OR-HOST-A: ein Warte-Objekt mit endlicher Frist (die Port-Frist der Lease ist immer endlich) und einer Zelle.
    const wait = new PortWait<Result<SessionStatus>>(finiteDeadline(notAfter.at, notAfter.reason), clock, this.logger, { job: null, kind: reason }).arm();
    port.then((result) => wait.accept(result), (error: unknown) => wait.fail(error));
    return wait.promise.then((outcome): Result<SessionStatus> => {
      if (outcome.kind === "ok") return outcome.value;
      if (outcome.kind === "error") return { ok: false, error: { code: "io", details: describeError(outcome.error) } };
      // Nur `ensure`-Wartende enden mit interactive-required; hier nie erzeugt (Erneuerung prüft INTERACTIVE_REQUIRED selbst).
      if (outcome.kind === "interactive-required") return { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      if (outcome.via === "wake") this.logger?.log("session.port-unconfirmed", { reason, deadline: notAfter.reason, cause: outcome.cause });
      return { ok: false, error: { code: "timeout", details: outcome.cause === "clock-error" ? "clock-error" : "port-unconfirmed" } };
    });
  }



  /**
   * Planmäßige Erneuerung bei bestehender Session (§3.2–3.4): transaktional. Port-Frist = kleinere aus `deadline` und
   * Lease-Ende. Die Übernahme der neuen Epoche geschieht im selben synchronen Abschnitt wie die Prüfung der Lease, ohne
   * `await` dazwischen. Fehlschlag oder Abbruch lassen Zustand, Epoche und Pfad unverändert (Vermerk und Log).
   */
  private async renewWithLease(lease: Lease, deadline: Deadline, clock: Pick<Clock, "now">): Promise<RenewalOutcome> {
    const previous = this.state.baseUrl;
    const notAfter = earlier(deadline, deadlineAt(lease.end, "session-renewal"));
    // LB-HOST1-N5 (GP71 F1, D-304): Die Lease wird in **jedem** Ausgang abgeschlossen (try/finally), auch wenn die Uhr
    // nach einem Fristausgang wirft; sonst blieben Lease und `lease.done` stehen und ein Beitretender hinge.
    let outcome: RenewalOutcome = { kind: "kept", error: { code: "timeout", details: "clock-error" } };
    try {
      // LB-HOST1-N1 (GP68 H1): die Erneuerung wartet höchstens bis zu ihrer Port-Frist, auch bei offenem Host-Fenster.
      const result = await this.untilPortDeadline(this.login("planned", notAfter, clock, lease, null), notAfter, clock, "planned");
      // --- synchroner Abschnitt: Prüfung der Lease und Übernahme ohne await dazwischen (S2) ---
      // Uhrfehler = Frist erreicht (OR-HOST-A Vorgabe 4): nichts übernehmen.
      const now = readClockSafely(clock);
      if (now === null) {
        this.logger?.log("session.scheduled-renewal-discarded", { job: lease.owner, aborted: lease.aborted, cause: "clock-error", ok: result.ok });
        outcome = { kind: "kept", error: { code: "timeout", details: "clock-error" } };
      } else if (!this.leaseValid(lease, now) || expired(notAfter, now)) {
        this.logger?.log("session.scheduled-renewal-discarded", { job: lease.owner, aborted: lease.aborted, over: now - lease.end, ok: result.ok });
        outcome = { kind: "kept", error: { code: "timeout", details: lease.aborted === null ? "early-renewal-deadline" : `renewal-${lease.aborted}` } };
      } else if (result.ok && result.value.kind === "LOGGED_IN" && this.state.phase === "LOGGED_IN" && result.value.baseUrl !== previous) {
        this.apply({ type: "checked", loggedIn: { baseUrl: result.value.baseUrl, since: result.value.since } });
        outcome = { kind: "renewed", baseUrl: result.value.baseUrl };
      } else if (result.ok && result.value.kind === "INTERACTIVE_REQUIRED" && this.state.phase === "LOGGED_IN") {
        // OR-HOST-D F1 (D-307): ausdrückliche Ausnahme zu D-306/I1. Die Erneuerung beweist keinen Sessionverlust: `kept`,
        // laut und weiter (L5), weitere stille Erneuerungen dieser Epoche gesperrt (L3). Läuft die Session wirklich ab
        // (Beleg), endet die Erholung nach D-306 sofort laut.
        this.awaitingUser = true;
        this.report("alarm", "session.renewal-interactive-required");
        outcome = { kind: "kept", error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } };
      } else {
        outcome = {
          kind: "kept",
          error: result.ok ? { code: "unavailable", details: result.value.kind === "LOGGED_IN" ? "session-not-renewed" : result.value.kind } : result.error,
        };
      }
      if (outcome.kind === "kept") {
        this.logger?.log("session.renewal-kept", { job: lease.owner, renewal: lease.aborted === null ? "failed" : "aborted", code: outcome.error.code, details: outcome.error.details ?? "" });
      }
    } finally {
      this.releaseLease(lease, outcome);
    }
    return outcome;
  }

  /**
   * Beitritt zu einer laufenden Lease (gleiche Öffnung). LB-HOST1-N5 (GP71 F1, D-304): auch dieses Warten ist ein
   * `PortWait` mit eigener endlicher Frist = min(eigene Frist, Lease-Ende + loginWaitGrace); Uhr nur über
   * `readClockOrDeadline`. Ein später Abschluss der Lease wird verworfen (laut).
   */
  private joinLease(lease: Lease, jobId: string, deadline: Deadline, clock: Pick<Clock, "now">): Promise<Result<string>> {
    const wait = new PortWait<RenewalOutcome>(this.boundedByProcess(deadline, lease.end), clock, this.logger, { job: jobId, kind: "lease-join" }).arm();
    void lease.done.then((outcome) => wait.accept(outcome));
    return wait.promise.then((outcome): Result<string> => {
      if (outcome.kind === "error") return { ok: false, error: { code: "io", details: describeError(outcome.error) } };
      if (outcome.kind === "interactive-required") return { ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } };
      if (outcome.kind === "deadline") {
        return { ok: false, error: outcome.cause === "clock-error" ? { code: "unavailable", details: "clock-error" } : { code: "timeout", details: `too-late:${wait.waitDeadline.reason}` } };
      }
      const result = outcome.value;
      return result.kind === "renewed" ? { ok: true, value: result.baseUrl }
        : result.kind === "kept" ? { ok: false, error: result.error } : { ok: false, error: { code: "unavailable", details: "renewal-deferred" } };
    });
  }

  /**
   * Einziger Eingang für **planmäßige** Logins nach dem Start (LB-34-AUDIT-N2/N3): FINAL_SYNC-Rückfall (`final-sync`) und
   * Wiederholung (`retry`). Mit bestehender Session transaktional über eine Lease (§3.2–3.4); ohne Session als
   * planmäßiger Login im Automaten (ebenfalls mit Lease). Ergebnis: neue Session (`ok`), `deferred` (nichts gestartet,
   * nichts entwertet), `kept` (gestartet, aber nicht übernommen; bestehende Session gilt weiter) oder ein Fehler.
   */
  async renewScheduled(input: {
    jobId: string; kind: "final-sync" | "retry" | "suspect" | "app-login"; deadline: Deadline; clock: Pick<Clock, "now">;
  }): Promise<Result<string> | "deferred" | "kept"> {
    const { jobId, kind, deadline, clock } = input;
    if (this.renewalBlocked(jobId, kind)) return "kept";
    if (this.state.phase !== "LOGGED_IN") {
      const result = await this.ensure(jobId, deadline, clock, { reason: "planned" });
      return !result.ok && result.error.details === "login-deferred" ? "deferred" : result;
    }
    const lease = this.takeLease(jobId, kind, deadlineAt(deadline.at, "session-renewal"), clock.now());
    if (lease === null) return "deferred";
    this.consumePass(jobId);
    this.logger?.log("session.scheduled-renewal", { job: jobId, kind, deadline: Math.min(deadline.at, lease.end) });
    const outcome = await this.renewWithLease(lease, deadline, clock);
    return outcome.kind === "renewed" ? { ok: true, value: outcome.baseUrl } : "kept";
  }

  /**
   * D-235: Pro Öffnung höchstens ein vorgezogener Erneuerungsversuch. Ein zweiter Auftrag derselben Öffnung tritt der
   * laufenden Lease mit eigener Frist bei. `null` heißt: noch ausreichend gültig, geschützt, verschoben oder bereits
   * erneuert. Ein Fehlschlag (`ok: false`) lässt die bestehende Session unverändert (§3.4).
   */
  async renewEarly(input: {
    jobId: string; opening: number; neededUntil: number; ttl: number; margin: number;
    deadline: Deadline; clock: Pick<Clock, "now">;
  }): Promise<Result<string> | null> {
    const { jobId, opening, neededUntil, ttl, margin, deadline, clock } = input;
    const now = clock.now();
    if (this.awaitingUserLogin && !this.renewalPass) {
      // OR-HOST-D F1: nur loggen, wenn tatsächlich ein Versuch fällig wäre (sonst jeder Keepalive-Takt).
      const expiry = this.absoluteExpiry(ttl);
      if (expiry !== null && neededUntil >= expiry - margin) this.renewalBlocked(jobId, "early");
      return null;
    }
    const limit = earlier(deadlineAt(deadline.at, "session-renewal"), deadlineAt(this.foreignBoundary(jobId), "session-renewal"));
    const expiry = this.absoluteExpiry(ttl);
    if (expiry === null || this.state.baseUrl === null) return null;
    if (neededUntil < expiry - margin) return null;
    if (expired(limit, now)) {
      this.logger?.log("session.early-renewal-deferred", { job: jobId, deadline: limit.at });
      return null;
    }
    for (const [key, until] of this.renewedOpenings) {
      if (now > until) this.renewedOpenings.delete(key);
    }
    const running = this.lease;
    if (running !== null && this.renewedOpenings.has(opening)) return this.joinLease(running, jobId, deadline, clock);
    if (running !== null || this.renewedOpenings.has(opening)) return null;
    const lease = this.takeLease(jobId, "early", deadlineAt(deadline.at, "session-renewal"), now);
    if (lease === null) return null;
    this.consumePass(jobId);
    this.renewedOpenings.set(opening, neededUntil);
    this.logger?.log("session.early-renewal", { job: jobId, deadline: Math.min(deadline.at, lease.end) });
    const outcome = await this.renewWithLease(lease, deadline, clock);
    if (outcome.kind === "renewed") return { ok: true, value: outcome.baseUrl };
    return { ok: false, error: outcome.kind === "kept" ? outcome.error : { code: "unavailable", details: "renewal-deferred" } };
  }

  /**
   * §3.1/§3.4: Grund eines Login-Starts ohne bestehende Session. Ein vorgelegter Beleg zählt nur für die Epoche, deren
   * Abmeldung im Zustand steht. `initial` ergibt sich aus dem Zustand (noch nie angemeldet): Dann nutzt kein Auftrag eine
   * Session, die ein Login entwerten könnte. Ein ausdrückliches `planned` und ein Beleg einer anderen Epoche sind
   * `planned`. Ohne Angabe (URL-Neuauflösung, D-260) gibt es nach einer früheren Session keinen Grund: `null`, kein Start.
   */
  private reasonFor(request: LoginRequest | undefined): LoginReason | null {
    if (request?.reason === "user-visible") return "user-visible";
    if (request?.reason === "app-login") return "planned";
    if (this.outCause.cause === "never-logged-in") return "initial";
    if (request?.reason === "logout-observed" && this.outCause.cause === "logout-observed" && this.outCause.epoch === request.evidence.epoch) {
      return "logout-observed";
    }
    return request === undefined ? null : "planned";
  }

  /**
   * Nimmt einen Logout-Beleg an: nur für die aktuelle Epoche einer bestehenden Session (N2, §3.1). Danach steht der Grund
   * `logout-observed` mit dieser Epoche im Zustand. Ein Beleg einer älteren Epoche entwertet nichts.
   */
  private acceptEvidence(evidence: LogoutEvidence): void {
    if (this.state.phase === "LOGGED_IN" && evidence.epoch === this.epochCount) {
      this.reportExpired(evidence.epoch);
    }
  }

  /**
   * OR-SESSION-E (R2-Rest): Beobachtung aufzeichnen, synchron und an keine Frist gebunden (auch nach Fristablauf oder
   * Abbruch des Vorgangs). Gilt nur für die aktuelle Epoche einer bestehenden Session; der Login folgt über `ensure` mit
   * demselben Beleg (Regeln von Lease und Ausnahme unverändert). `true`, wenn der Beleg angenommen wurde.
   */
  reportEvidence(evidence: LogoutEvidence, jobId: string): boolean {
    const blocked = this.foreignProtection(jobId);
    const accepted = !blocked && this.state.phase === "LOGGED_IN" && evidence.epoch === this.epochCount;
    this.logger?.log("session.evidence-reported", { epoch: evidence.epoch, evidence: evidence.evidence, accepted, blocked });
    if (accepted) this.acceptEvidence(evidence);
    return accepted;
  }

  /**
   * Session-Einstieg (OR-GP18 §2, F3): der einzige Weg zu einem Login. Liefert den aktuellen Session-Pfad; löst bei
   * Bedarf genau einen stillen Login aus und wartet darauf. `notAfter` (Pflicht) ist die späteste Feuerfrist des
   * Auftrags auf der Engine-Uhr `clock`, geprüft
   * (a) vor dem Start: ab `notAfter` kein Einstieg und kein Login mehr (`timeout/too-late:<reason>`);
   * (b) beim Warten: an `notAfter` endet das Warten dieses Auftrags (der Login selbst läuft für andere weiter);
   * (c) beim Annehmen gegen `clock.now()`: ein Login, der erst nach `notAfter` fertig wird, gilt als Session, liefert
   *     diesem Auftrag aber keinen Pfad mehr (kein weiterer Load dieses Auftrags).
   */
  ensure(jobId: string, notAfter: Deadline, clock: Pick<Clock, "now">, request?: LoginRequest): Promise<Result<string>> {
    const tooLate = (): Result<string> => ({ ok: false, error: { code: "timeout", details: `too-late:${notAfter.reason}` } });
    if (expired(notAfter, clock.now())) {
      this.logger?.log("session.entry-refused", { job: jobId, deadline: notAfter.at, reason: notAfter.reason, over: clock.now() - notAfter.at });
      return Promise.resolve(tooLate());
    }
    if (request?.reason === "logout-observed" && this.foreignProtection(jobId)) {
      // D-272: kein Ausnahme-Login bei fremdem Schutzfenster; der Beleg entwertet nichts und gilt als planmäßiger Grund
      // (Lease: Start nur, wenn sie vor dem fremden Fenster endet).
      this.logger?.log("session.evidence-deferred", { job: jobId, epoch: request.evidence.epoch });
      request = { reason: "planned" };
    }
    if (request?.reason === "logout-observed") {
      this.acceptEvidence(request.evidence);
    }
    // OR-HOST-D F2 (D-307), Auslöser (b): Ein neuer Auftrag startet (Einstieg mit `initial`).
    const trigger = request?.reason === "initial" ? "new-job" : request?.reason === "app-login" ? "app-login" : null;
    if (this.state.phase === "LOGGED_IN" && this.state.baseUrl !== null) {
      if (trigger !== null && this.awaitingUser) {
        // Grund `renewal: interactive-required`: der Auslöser erlaubt genau eine stille Port-Zulassung (GP74 F3); die
        // Sperre bleibt, bis eine Erneuerung gelingt oder die Epoche wechselt.
        this.renewalPass = true;
        this.logger?.log("session.renewal-unblocked", { job: jobId, by: trigger });
      }
      return Promise.resolve({ ok: true, value: this.state.baseUrl });
    }
    if (this.interactiveReason && trigger === null) {
      // OR-HOST-C (D-306) / OR-HOST-D F2: Ohne Auslöser kein neuer Versuch und kein Warten (es läuft kein Vorgang).
      // Sofort laut, kein Request. Der Grund bleibt, bis ein Auslöser kommt.
      this.logger?.log("session.wait-interactive", { job: jobId, reason: "entry" });
      return Promise.resolve({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    }
    // §3.4: Läuft schon ein Login, tritt der Auftrag bei. Sonst braucht der Start einen Grund; ohne gültigen Grund ist
    // er planmäßig und braucht eine freie Lease (§3.2), sonst wird nichts gestartet. Aus INTERACTIVE_REQUIRED mit
    // Auslöser genau ein Versuch: erst Zulassung/Lease, dann erst verlässt der Zustand INTERACTIVE_REQUIRED (D-307).
    if (this.state.phase !== "LOGGING_IN") {
      const reason = this.reasonFor(request);
      if (reason === null) {
        // D-260 (GP41 F2): Die URL-Neuauflösung startet nie einen Login, auch ohne fremde Sperre. Der Auftrag erholt sich
        // nur über einen belegten Grund (Logout-Seite) oder einen Login, den ein anderer Einstieg startet.
        this.logger?.log("session.rebase-without-session", { job: jobId, phase: this.state.phase });
        return Promise.resolve({ ok: false, error: { code: "unavailable", details: "no-session" } });
      }
      // D-274 (GP48 F1): Jeder Maschinen-Login nimmt eine Lease, auch der nach Beleg. Für `logout-observed` zählt nur die
      // früheste fremde Grenze (nicht die eigene, oft kurze Frist: AC-11); `enterProtection` bricht sie synchron ab, bis
      // zum Host als AbortSignal. `initial` bleibt ohne Lease: Es gibt noch keine Session, die ein Fenster schützen könnte.
      // `user-visible` unverändert (OR-SESSION-F).
      if (reason === "planned" || reason === "logout-observed") {
        const lease = this.takeLease(jobId, reason === "planned" ? "login" : "evidence-login", reason === "planned" ? notAfter : null, clock.now());
        if (lease === null) {
          return Promise.resolve({ ok: false, error: { code: "unavailable", details: "login-deferred" } });
        }
        this.machineLease = lease;
      }
      if (this.state.phase === "INTERACTIVE_REQUIRED") {
        this.logger?.log("session.interactive-retry", { job: jobId, by: trigger });
        this.apply({ type: "retryAllowed" });
      }
      // Protokoll: der vorgelegte Beleg (bzw. der im Zustand), damit Invariante c ihn gegen die aktuelle Abmeldung prüft.
      const presented = request?.reason === "logout-observed" ? request.evidence.epoch : this.outCause.epoch;
      this.pendingReason = { reason, evidenceEpoch: reason === "logout-observed" ? presented : null };
    }
    // OR-HOST-A §2 (D-302) / OR-HOST-B (D-303): „Ein Warten, eine Frist, ein Ausgang.“ Die Wartefrist wird einmal
    // festgelegt und ist immer endlich: min(Frist der Bindung, Frist des Vorgangs + loginWaitGrace). Vorgang ist der
    // laufende stille oder sichtbare Login; startet dieser Aufruf den Login (bzw. ist keiner bekannt), der stille Wert.
    // Wecker, Annahme und Fehler enden nur über `settle`; `accept` prüft nur gegen diese Frist (GP70 R2).
    const waitDeadline = this.waitDeadlineFor(notAfter, clock);
    const wait = new PortWait<Result<string>>(waitDeadline, clock, this.logger, { job: jobId });
    const waiter = { notAfter, clock, accept: (result: Result<string>) => wait.accept(result), interactiveRequired: () => wait.interactiveRequired() };
    this.waiters.set(jobId, [...(this.waiters.get(jobId) ?? []), waiter]);
    const removeWaiter = () => {
      const pending = (this.waiters.get(jobId) ?? []).filter((entry) => entry !== waiter);
      if (pending.length > 0) this.waiters.set(jobId, pending);
      else this.waiters.delete(jobId);
    };
    const result = wait.promise.then((outcome): Result<string> => {
      if (outcome.kind === "ok") return outcome.value;
      removeWaiter();
      if (outcome.kind === "error") return { ok: false, error: { code: "io", details: describeError(outcome.error) } };
      if (outcome.kind === "interactive-required") return { ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } };
      if (outcome.cause === "clock-error") return { ok: false, error: { code: "unavailable", details: "clock-error" } };
      return wait.waitDeadline.reason === "login-wait" ? { ok: false, error: { code: "unavailable", details: "login-wait" } } : tooLate();
    });
    wait.arm();
    if (!wait.done) this.apply({ type: "loginRequested", by: jobId });
    return result;
  }

  /**
   * OR-HOST-B (D-303): einzige Stelle der Wartefrist von `ensure`. Nur aus der Frist der Bindung und der Frist des
   * stillen Vorgangs (Start + loginMaxDuration); ohne laufenden Vorgang beginnt hier einer. Einmal gesetzt (D-306).
   */
  private waitDeadlineFor(notAfter: Deadline, clock: Pick<Clock, "now">): FiniteDeadline {
    const now = clock.now();
    if (this.state.phase !== "LOGGING_IN" || this.loginProcess === null) {
      this.loginProcess = { end: now + engineConfig.loginMaxDuration, clock };
    }
    // Die Vorgangsfrist gilt auf der Uhr dessen, der den Vorgang begann; für diesen Wartenden als Restzeit auf seiner Uhr.
    const process = this.loginProcess;
    const rest = process.clock === clock ? process.end - now : process.end - process.clock.now();
    return this.boundedByProcess(notAfter, now + rest);
  }

  /** OR-HOST-B (D-303): min(Frist der Bindung, Vorgangsfrist + loginWaitGrace); einzige Stelle der Gnade. */
  private boundedByProcess(notAfter: Deadline, processEnd: number): FiniteDeadline {
    const end = processEnd + engineConfig.loginWaitGrace;
    return notAfter.at <= end ? finiteDeadline(notAfter.at, notAfter.reason) : finiteDeadline(end, "login-wait");
  }

  /**
   * Ein Auftrag hat eine ausgeloggte Seite gesehen (Ablauf, Redirect auf die Login-Kette, Fremd-Login). `epoch`: die
   * Epoche, zu der die gelesene Seite gehört (N2). Stammt sie aus einer älteren Epoche, ist die Meldung veraltet und
   * entwertet die schon erneuerte Session nicht.
   */
  reportExpired(epoch?: number): void {
    if (epoch !== undefined && epoch !== this.epochCount) {
      this.logger?.log("session.expired-stale", { reported: epoch, current: this.epochCount });
      return;
    }
    if (this.state.phase === "LOGGED_IN") {
      // §3.4: Grund im Zustand, mit der Epoche des Belegs. Eine laufende planmäßige Lease endet: Die Erholung (AC-11)
      // braucht den einen Login-Platz, und eine Erneuerung der verlorenen Session wird nie übernommen.
      this.outCause = { cause: "logout-observed", epoch: this.epochCount };
      if (this.lease !== null && this.lease.aborted === null) this.abortLease(this.lease, "logout-observed", undefined);
      this.apply({ type: "expired" });
    }
  }

  /**
   * OR-HOST-D F2 (D-307), Auslöser (a): `session.openLogin` kam erfolgreich zurück (frische SSO-Cookies in derselben
   * Partition). Keine Übernahme der sichtbaren Session (Lücke 1 bleibt Login-Strang), nur genau ein zugelassener stiller
   * Versuch (Lease, Schutzfenster wie bisher; ein Port, D-289). Läuft schon ein Versuch oder gibt es keinen Grund
   * `interactive-required`, geschieht nichts (Log).
   */
  appLoginReturned(clock: Pick<Clock, "now">): "started" | "deferred" | "ignored" {
    // GP74 F1 (D-308): keine eigene Frist aus einer früheren Uhrlesung. Die Frist ergibt sich allein aus der Lease, die
    // `takeLease` mit **einer** Uhrlesung zulässt (Start bis Start + loginMaxDuration, Abstand ε zur fremden Grenze).
    const unbounded = deadlineAt(Number.POSITIVE_INFINITY, "session-renewal");
    if (this.interactiveReason) {
      void this.ensure("app-login", unbounded, clock, { reason: "app-login" });
      if (this.machineLease?.owner === "app-login") return "started";
    } else if (this.awaitingUserLogin && this.lease === null) {
      // Freigabe erst mit angenommener Zulassung (renewScheduled verbraucht sie synchron mit der Lease); ohne Lease bleibt
      // die Sperre, die Freigabe verfällt.
      this.renewalPass = true;
      void this.renewScheduled({ jobId: "app-login", kind: "app-login", deadline: unbounded, clock });
      // `renewScheduled` nimmt die Lease synchron vor seinem ersten await (TypeScript sieht die Änderung nicht).
      if ((this.lease as Lease | null)?.owner === "app-login") {
        this.logger?.log("session.renewal-unblocked", { job: "app-login", by: "app-login" });
        return "started";
      }
      this.renewalPass = false;
    } else {
      this.logger?.log("session.app-login-ignored", { phase: this.state.phase, kind: this.lease !== null ? "lease-running" : "no-reason" });
      return "ignored";
    }
    // Zulassung abgelehnt (fremdes Schutzfenster, laufende Lease): laut, Grund bleibt.
    this.logger?.log("session.app-login-deferred", { phase: this.state.phase });
    this.report("alarm", "session.app-login-deferred");
    return "deferred";
  }

  /**
   * Grund `interactive-required` ohne Session: in INTERACTIVE_REQUIRED oder nach einem anders gescheiterten Versuch aus
   * diesem Grund (LOGGED_OUT, Netzfehler, abgelehntes Fenster). Der Grund bleibt bis zu einer neuen Session (GP74 F3).
   */
  private get interactiveReason(): boolean {
    return this.state.phase === "INTERACTIVE_REQUIRED" || (this.state.phase === "LOGGED_OUT" && this.outCause.cause === "interactive-required");
  }

  /** LB-HOST1-N8 (GP74 F2): läuft gerade ein stiller Versuch (Automat oder Lease)? Der Host sperrt dann das sichtbare Fenster. */
  get silentAttemptRunning(): boolean {
    return this.state.phase === "LOGGING_IN" || this.lease !== null || this.machineLease !== null;
  }


  /**
   * Der Nutzer hat sich im sichtbaren Login-Fenster angemeldet (die App sieht kein Passwort, L4; Grund `user-visible`).
   * Verlangte eine planmäßige Erneuerung die sichtbare Anmeldung, galt die bestehende Session bis hierher weiter; die
   * neue Session löst sie ab (neue Epoche).
   */
  userLoggedIn(baseUrl: string, since: number): void {
    if (this.awaitingUser && this.state.phase === "LOGGED_IN") {
      this.awaitingUser = false;
      this.logger?.log("session.user-renewal", { changed: baseUrl !== this.state.baseUrl });
      this.apply({ type: "checked", loggedIn: { baseUrl, since } });
      this.report("info", "session.hide-login-window");
      return;
    }
    this.apply({ type: "userLoggedIn", baseUrl, since });
  }

  private apply(event: SessionEvent): void {
    const result = transitionSession(this.state, event);
    if (!result.ok) {
      this.logger?.log("session.invalid-transition", { phase: result.error.phase, event: result.error.event });
      this.report("alarm", "session.invalid-transition");
      return;
    }
    const wasIn = this.state.phase === "LOGGED_IN";
    const isIn = result.state.phase === "LOGGED_IN";
    if (wasIn !== isIn || (isIn && result.state.baseUrl !== this.state.baseUrl)) {
      this.epochCount += 1;
      this.activityAt = null;
      // OR-HOST-D F1: Die Sperre gilt je Epoche; eine neue Session (oder ihr Verlust) hebt sie auf.
      this.awaitingUser = false;
      this.renewalPass = false;
    }
    if (!isIn && wasIn && event.type === "clearData") {
      this.outCause = { cause: "user-logout", epoch: null };
    } else if (!isIn && wasIn && this.outCause.cause !== "logout-observed") {
      // Verlassen von LOGGED_IN ohne `reportExpired` (Prüfung zeigt ausgeloggt): ebenfalls ein Beleg dieser Epoche.
      this.outCause = { cause: "logout-observed", epoch: this.epochCount - 1 };
    }
    this.state = result.state;
    if (this.state.phase !== "LOGGING_IN") this.loginProcess = null;
    this.logger?.log("session.transition", { phase: this.state.phase, event: event.type });
    for (const effect of result.effects) {
      this.execute(effect);
    }
  }

  private execute(effect: SessionEffect): void {
    switch (effect.type) {
      case "silent-login":
        // N6: Auch ein unerwarteter Fehler im Login-Ablauf (z. B. beim Anwenden des Ergebnisses) lässt keinen
        // Wartenden offen und keine Ablehnung unbeobachtet.
        void this.runMachineLogin().catch((error: unknown) => {
          const details = describeError(error);
          this.logger?.log("session.login-exception", { error: details });
          if (this.machineLease !== null) this.releaseLease(this.machineLease, { kind: "kept", error: { code: "io", details } });
          // F7 (OR-N3 §1.7): nie in LOGGING_IN hängen bleiben; ein Folgeauftrag bekommt einen neuen Login.
          if (this.state.phase === "LOGGING_IN") {
            this.apply({ type: "loginResult", result: { kind: "FAILED" } });
          } else {
            this.report("alarm", "session.login-failed");
          }
          const failure: PortError = { code: "io", details };
          for (const job of [...this.waiters.keys()]) {
            this.settle(job, { ok: false, error: failure });
          }
        });
        return;
      case "session-ready":
        for (const job of effect.jobs) {
          this.settle(job, { ok: true, value: effect.baseUrl });
        }
        return;
      case "show-login-window":
      case "hide-login-window":
        this.report(effect.type === "show-login-window" ? "alarm" : "info", `session.${effect.type}`);
        return;
      case "notify":
        this.report(effect.level, effect.code);
        return;
      case "logout":
        // Nur aus der ausdrücklichen Nutzeraktion „Daten löschen“; dieser Manager bietet sie nicht an.
        return;
    }
  }

  private async runMachineLogin(): Promise<void> {
    await Promise.resolve();
    const why = this.pendingReason;
    this.pendingReason = null;
    const lease = this.machineLease;
    // F1: Die Teilnehmer können seit ensure abgelaufen sein. Nur ein noch gültiger Auftrag darf den Port starten. Ein
    // planmäßiger Login startet nur mit noch gültiger Lease (§3.2); ein Start ohne Grund ist ausgeschlossen (§3.1).
    if (this.state.phase !== "LOGGING_IN") {
      if (lease !== null) this.releaseLease(lease, { kind: "deferred" });
      return;
    }
    const participants = [...this.waiters.values()].flat().sort((left, right) => right.notAfter.at - left.notAfter.at);
    const active = participants.find(({ notAfter, clock }) => !expired(notAfter, clock.now()));
    const leased = why !== null && (why.reason === "planned" || why.reason === "logout-observed");
    const allowed = why !== null && (!leased || (lease !== null && active !== undefined && this.leaseValid(lease, active.clock.now())));
    const limit = active === undefined ? null
      : lease === null ? active.notAfter : earlier(active.notAfter, deadlineAt(lease.end, "session-renewal"));
    if (!allowed || active === undefined || limit === null || expired(limit, active.clock.now())) {
      if (why === null) this.logger?.log("session.login-without-reason", {});
      this.waiters.clear();
      this.apply({ type: "loginSkipped" });
      for (const waiter of participants) {
        waiter.accept({ ok: false, error: { code: "timeout", details: lease?.aborted ? `renewal-${lease.aborted}` : "login-start-deadline" } });
      }
      if (lease !== null) this.releaseLease(lease, { kind: "deferred" });
      return;
    }
    const outcome = await this.login(why.reason, limit, active.clock, lease, why.evidenceEpoch);
    // --- synchroner Abschnitt: Lease prüfen und Ergebnis übernehmen ohne await dazwischen (§3.3, S2) ---
    const discarded = lease !== null && !this.leaseValid(lease, active.clock.now());
    if (lease !== null) {
      if (discarded) this.logger?.log("session.scheduled-renewal-discarded", { job: lease.owner, aborted: lease.aborted, ok: outcome.ok });
      this.releaseLease(lease, discarded || !outcome.ok || outcome.value.kind !== "LOGGED_IN"
        ? { kind: "kept", error: { code: "timeout", details: "login-not-accepted" } }
        : { kind: "renewed", baseUrl: outcome.value.baseUrl });
    }
    if (this.state.phase !== "LOGGING_IN") {
      return;
    }
    if (!discarded && outcome.ok && outcome.value.kind === "LOGGED_IN") {
      this.apply({ type: "loginResult", result: { kind: "LOGGED_IN", baseUrl: outcome.value.baseUrl, since: outcome.value.since } });
      return;
    }
    if (!discarded && outcome.ok && outcome.value.kind === "INTERACTIVE_REQUIRED") {
      // OR-HOST-C (D-306): Im Kandidaten gibt es keinen an die Engine gemeldeten sichtbaren Vorgang (D-296). Session
      // laut in INTERACTIVE_REQUIRED (Alarm), jedes Warten endet sofort mit `interactive-required`, kein weiterer Request.
      this.outCause = { cause: "interactive-required", epoch: null };
      this.apply({ type: "loginResult", result: { kind: "INTERACTIVE_REQUIRED" } });
      const pending = [...this.waiters.values()].flat();
      this.waiters.clear();
      for (const waiter of pending) waiter.interactiveRequired?.();
      return;
    }
    const waiting = [...this.state.waiting];
    this.apply({ type: "loginResult", result: { kind: "FAILED" } });
    const error: PortError = discarded
      ? { code: "timeout", details: lease?.aborted ? `renewal-${lease.aborted}` : "early-renewal-deadline" }
      : outcome.ok ? { code: "unavailable", details: outcome.value.kind } : outcome.error;
    for (const job of waiting) {
      this.settle(job, { ok: false, error });
    }
  }

  private settle(job: string, result: Result<string>): void {
    const pending = this.waiters.get(job) ?? [];
    this.waiters.delete(job);
    for (const waiter of pending) {
      waiter.accept(result);
    }
  }

  private report(level: "info" | "alarm", code: string): void {
    try {
      this.sink?.report({ kind: "notify", source: "session", jobId: null, level, code });
    } catch (error) {
      this.logger?.log("session.sink-failed", { error: describeError(error) });
    }
  }
}
