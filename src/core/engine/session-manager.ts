import { engineConfig, maxSessionTtl } from "../config.js";
import { describeError } from "./describe-error.js";
import { deadlineAt, earlier, expired, type Clock, type Deadline, type EngineEventSink, type Logger, type PortError, type Result, type SessionPort, type SessionStatus } from "../ports.js";
import { safeLogger } from "./safe-logger.js";
import {
  initialSessionState, transitionSession, type SessionEffect, type SessionEvent, type SessionState,
} from "./session-machine.js";

interface LoginWaiter {
  readonly notAfter: Deadline;
  readonly clock: Pick<Clock, "now">;
  accept(result: Result<string>): void;
}

/**
 * SessionManager (04 §3.1, §9): führt den Session-Automaten aus. Er ist der einzige Ort, der einen Login auslöst
 * (Effekt `silent-login`, höchstens einer zur Zeit). Aufträge fordern eine Session mit `ensure` an; Anforderungen
 * während eines Logins werden zusammengefasst. Braucht der Login Passwort oder 2FA, meldet er laut (L5) und wartet,
 * bis der Nutzer sich im sichtbaren Fenster angemeldet hat (`userLoggedIn`). Nie logout, nie Zugangsdaten (L2/L4).
 */
export class SessionManager {
  private state: SessionState = initialSessionState;
  private readonly waiters = new Map<string, LoginWaiter[]>();
  private epochCount = 0;
  private readonly renewalBarriers = new Map<symbol, { readonly at: number; readonly owner: string | undefined }>();
  private readonly renewedOpenings = new Map<number, number>();
  private renewingEpoch: number | null = null;
  private renewalStart: { readonly deadline: Deadline; readonly previous: string | null; readonly owner: string } | null = null;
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

  /** Schützt die Session ab dem geplanten FINAL_SYNC bzw. während einer Sofortanmeldung. */
  protectRenewalFrom(at: number, owner?: string): () => void {
    const token = Symbol();
    this.renewalBarriers.set(token, { at, owner });
    return () => { this.renewalBarriers.delete(token); };
  }

  /**
   * LB-34-AUDIT-N2 (GP39 R1, D-098 Punkt 3): verbindliche Frist eines planmäßigen Logins = `deadline`, gekürzt auf die
   * früheste Schutzgrenze **anderer** Aufträge (Beginn ihres FINAL_SYNC bzw. Sofortanmeldung), auch wenn sie erst in der
   * Zukunft liegt. Die eigene Sperre zählt nicht; eine Sperre ohne Besitzer gilt immer als fremd.
   */
  private foreignLimit(owner: string, deadline: Deadline): Deadline {
    const foreign = [...this.renewalBarriers.values()].filter((barrier) => barrier.owner === undefined || barrier.owner !== owner);
    return foreign.length === 0 ? deadline : earlier(deadline, deadlineAt(Math.min(...foreign.map(({ at }) => at)), "session-renewal"));
  }

  /** Reicht das Restbudget bis zur Frist für einen neuen planmäßigen Login? Sonst verschieben (Log). */
  private enoughBudget(jobId: string, kind: string, limit: Deadline, now: number): boolean {
    if (limit.at - now >= engineConfig.scheduledRenewalMinBudget) return true;
    this.logger?.log("session.scheduled-renewal-deferred", { job: jobId, kind, deadline: limit.at, budget: limit.at - now });
    return false;
  }

  /**
   * Einziger Eingang für **planmäßige** Logins nach dem Start (LB-34-AUDIT-N2): FINAL_SYNC-Rückfall (`final-sync`) und
   * Wiederholung nach gescheiterter Früh-Erneuerung (`retry`); die Früh-Erneuerung (`renewEarly`) nutzt dieselbe Frist.
   * Start, Port-Budget und Ergebnisannahme enden an der frühesten fremden Schutzgrenze; reicht das Budget nicht, wird
   * nichts entwertet und nichts gestartet (`deferred`). Ausgenommen: die Erholung nach nachgewiesenem Sessionverlust
   * (`reportExpired` aus einer gelesenen Logout-Seite + `ensure`, AC-11).
   */
  async renewScheduled(input: {
    jobId: string; kind: "final-sync" | "retry"; deadline: Deadline; clock: Pick<Clock, "now">;
  }): Promise<Result<string> | "deferred"> {
    const { jobId, kind, deadline, clock } = input;
    const limit = this.foreignLimit(jobId, deadlineAt(deadline.at, "session-renewal"));
    if (!this.enoughBudget(jobId, kind, limit, clock.now())) return "deferred";
    const previous = this.state.phase === "LOGGED_IN" ? this.state.baseUrl : null;
    const renewal = { deadline: limit, previous, owner: jobId };
    this.renewalStart = renewal;
    if (previous !== null) this.reportExpired(this.epoch);
    this.logger?.log("session.scheduled-renewal", { job: jobId, kind, deadline: limit.at });
    try {
      return await this.ensure(jobId, limit, clock);
    } finally {
      if (this.renewalStart === renewal) this.renewalStart = null;
    }
  }

  /**
   * D-235: Pro Öffnung höchstens ein vorgezogener Erneuerungsversuch. Gleichzeitige Aufträge treten über ensure mit
   * eigener Frist bei. `null` heißt: noch ausreichend gültig, geschützt oder bereits erfolgreich erneuert.
   */
  async renewEarly(input: {
    jobId: string; opening: number; neededUntil: number; ttl: number; margin: number;
    deadline: Deadline; clock: Pick<Clock, "now">;
  }): Promise<Result<string> | null> {
    const { jobId, opening, neededUntil, ttl, margin, deadline, clock } = input;
    const now = clock.now();
    const limit = this.foreignLimit(jobId, deadlineAt(deadline.at, "session-renewal"));
    const expiry = this.absoluteExpiry(ttl);
    if (expiry !== null && neededUntil < expiry - margin) return null;
    if (expired(limit, now)) {
      this.logger?.log("session.early-renewal-deferred", { job: jobId, deadline: limit.at });
      return null;
    }

    for (const [key, until] of this.renewedOpenings) {
      if (now > until) this.renewedOpenings.delete(key);
    }
    if (this.renewingEpoch === this.epoch && expiry === null) {
      if (this.state.phase === "LOGGED_OUT") {
        return { ok: false, error: { code: "unavailable", details: "early-renewal-failed" } };
      }
      this.renewedOpenings.set(opening, neededUntil);
      return this.ensure(jobId, limit, clock);
    }
    const previous = this.state.baseUrl;
    if (expiry === null || previous === null || this.renewedOpenings.has(opening)) return null;
    // GP39 R1: neuer Epochenwechsel nur mit genug Budget bis zur fremden Schutzgrenze.
    if (!this.enoughBudget(jobId, "early", limit, now)) return null;

    this.renewedOpenings.set(opening, neededUntil);
    const renewal = { deadline: limit, previous, owner: jobId };
    this.renewalStart = renewal;
    this.reportExpired(this.epoch);
    this.renewingEpoch = this.epoch;
    this.logger?.log("session.early-renewal", { job: jobId, deadline: limit.at });
    try {
      return await this.ensure(jobId, limit, clock);
    } finally {
      if (this.renewalStart === renewal) this.renewalStart = null;
    }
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
  ensure(jobId: string, notAfter: Deadline, clock: Pick<Clock, "now">): Promise<Result<string>> {
    const tooLate = (): Result<string> => ({ ok: false, error: { code: "timeout", details: `too-late:${notAfter.reason}` } });
    if (expired(notAfter, clock.now())) {
      this.logger?.log("session.entry-refused", { job: jobId, deadline: notAfter.at, reason: notAfter.reason, over: clock.now() - notAfter.at });
      return Promise.resolve(tooLate());
    }
    if (this.state.phase === "LOGGED_IN" && this.state.baseUrl !== null) {
      return Promise.resolve({ ok: true, value: this.state.baseUrl });
    }
    return new Promise((resolve) => {
      let wake: ReturnType<typeof setTimeout> | null = null;
      let done = false;
      const accept = (result: Result<string>) => {
        if (done) {
          return;
        }
        done = true;
        if (wake !== null) {
          clearTimeout(wake);
        }
        if (expired(notAfter, clock.now())) {
          this.logger?.log("session.result-after-deadline", { job: jobId, ok: result.ok, reason: notAfter.reason, over: clock.now() - notAfter.at });
          resolve(tooLate());
          return;
        }
        resolve(result);
      };
      const waiter = { notAfter, clock, accept };
      this.waiters.set(jobId, [...(this.waiters.get(jobId) ?? []), waiter]);
      // (b) Wecker an der Frist (Echtzeit-Rest der Engine-Frist); maßgeblich bleibt die Prüfung gegen die Uhr in `accept`.
      // PR-41 G-4: Der Wecker nutzt Echtzeit; in Produktion ist die Engine-Uhr monoton und echt (P-009). Feuert er zu früh
      // (Engine-Uhr noch vor der Frist), wird er nicht neu gestellt: Das Warten endet dann erst mit dem Login-Ergebnis,
      // das (c) nach der Frist verwirft. Kein Fehlerpfad, nur längeres Warten.
      const rest = (notAfter.at - clock.now()) * 1000;
      // Nur bis zur Timer-Grenze von 2^31 − 1 ms; eine fernere Frist prüft die Annahme gegen die Uhr.
      if (Number.isFinite(rest) && rest < 2_147_483_647) {
        wake = setTimeout(() => {
          if (!expired(notAfter, clock.now())) {
            return;
          }
          const pending = (this.waiters.get(jobId) ?? []).filter((entry) => entry !== waiter);
          if (pending.length > 0) {
            this.waiters.set(jobId, pending);
          } else {
            this.waiters.delete(jobId);
          }
          this.logger?.log("session.wait-deadline", { job: jobId, reason: notAfter.reason });
          accept(tooLate());
        }, Math.max(0, rest));
        (wake as { unref?: () => void }).unref?.();
      }
      this.apply({ type: "loginRequested", by: jobId });
    });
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
      this.apply({ type: "expired" });
    }
  }

  /** Der Nutzer hat sich im sichtbaren Login-Fenster angemeldet (die App sieht kein Passwort, L4). */
  userLoggedIn(baseUrl: string, since: number): void {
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
    }
    this.state = result.state;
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
        void this.silentLogin().catch((error: unknown) => {
          const details = describeError(error);
          this.logger?.log("session.login-exception", { error: details });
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

  private async silentLogin(): Promise<void> {
    // F7 (OR-N3 §1.7): auch ein synchroner Wurf läuft wie eine abgelehnte Promise über `loginResult: FAILED`.
    let renewal = this.renewalStart;
    const outcome = await Promise.resolve().then(() => {
      // F1: Die Teilnehmer können seit ensure abgelaufen sein. Nur ein noch gültiger Auftrag darf den Port starten.
      renewal = this.renewalStart;
      this.renewalStart = null;
      if (this.state.phase !== "LOGGING_IN") {
        return null;
      }
      const participants = [...this.waiters.values()].flat()
        .sort((left, right) => right.notAfter.at - left.notAfter.at);
      const active = participants.find(({ notAfter, clock }) => !expired(notAfter, clock.now()));
      if (active) {
        const owner = renewal?.owner ?? "";
        const limit = renewal === null ? active.notAfter : this.foreignLimit(owner, deadlineAt(Math.min(renewal.deadline.at, active.notAfter.at), "session-renewal"));
        if (!expired(limit, active.clock.now())) {
          const pending = this.port.silentLogin(limit, active.clock);
          if (renewal === null) return pending;
          // Ergebnisannahme auch gegen Schutzgrenzen, die erst während des Logins gesetzt wurden.
          return pending.then((result): Result<SessionStatus> => expired(this.foreignLimit(owner, limit), active.clock.now())
            ? { ok: false, error: { code: "timeout", details: "early-renewal-deadline" } }
            : result);
        }
      }
      this.waiters.clear();
      this.apply({ type: "loginSkipped" });
      for (const waiter of participants) {
        waiter.accept({ ok: false, error: { code: "timeout", details: "login-start-deadline" } });
      }
      return null;
    }).catch((error: unknown): Result<never> => ({ ok: false, error: { code: "io", details: describeError(error) } }));
    if (outcome === null) {
      return;
    }
    if (outcome.ok && outcome.value.kind === "LOGGED_IN" && outcome.value.baseUrl !== renewal?.previous) {
      this.apply({ type: "loginResult", result: { kind: "LOGGED_IN", baseUrl: outcome.value.baseUrl, since: outcome.value.since } });
      return;
    }
    if (outcome.ok && outcome.value.kind === "INTERACTIVE_REQUIRED") {
      this.apply({ type: "loginResult", result: { kind: "INTERACTIVE_REQUIRED" } });
      return;
    }
    const waiting = [...this.state.waiting];
    this.apply({ type: "loginResult", result: { kind: "FAILED" } });
    const error: PortError = outcome.ok
      ? { code: "unavailable", details: outcome.value.kind === "LOGGED_IN" ? "session-not-renewed" : outcome.value.kind }
      : outcome.error;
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
