import type { EngineEventSink, Logger, PortError, Result, SessionPort } from "../ports.js";
import { safeLogger } from "./safe-logger.js";
import {
  initialSessionState, transitionSession, type SessionEffect, type SessionEvent, type SessionState,
} from "./session-machine.js";

/** Fehlertext ohne eigene Ausnahme (LE-027): auch ein werfendes `message`/`toString` löst hier nichts aus. */
function describe(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "unbekannter Fehler";
  }
}

/**
 * SessionManager (04 §3.1, §9): führt den Session-Automaten aus. Er ist der einzige Ort, der einen Login auslöst
 * (Effekt `silent-login`, höchstens einer zur Zeit). Aufträge fordern eine Session mit `ensure` an; Anforderungen
 * während eines Logins werden zusammengefasst. Braucht der Login Passwort oder 2FA, meldet er laut (L5) und wartet,
 * bis der Nutzer sich im sichtbaren Fenster angemeldet hat (`userLoggedIn`). Nie logout, nie Zugangsdaten (L2/L4).
 */
export class SessionManager {
  private state: SessionState = initialSessionState;
  private readonly waiters = new Map<string, ((result: Result<string>) => void)[]>();
  private epochCount = 0;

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

  /** Liefert den aktuellen Session-Pfad; löst bei Bedarf genau einen stillen Login aus und wartet darauf. */
  ensure(jobId: string): Promise<Result<string>> {
    if (this.state.phase === "LOGGED_IN" && this.state.baseUrl !== null) {
      return Promise.resolve({ ok: true, value: this.state.baseUrl });
    }
    return new Promise((resolve) => {
      this.waiters.set(jobId, [...(this.waiters.get(jobId) ?? []), resolve]);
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
          const details = describe(error);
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
    const outcome = await Promise.resolve()
      .then(() => this.port.silentLogin())
      .catch((error: unknown): Result<never> => ({ ok: false, error: { code: "io", details: describe(error) } }));
    if (outcome.ok && outcome.value.kind === "LOGGED_IN") {
      this.apply({ type: "loginResult", result: { kind: "LOGGED_IN", baseUrl: outcome.value.baseUrl, since: outcome.value.since } });
      return;
    }
    if (outcome.ok && outcome.value.kind === "INTERACTIVE_REQUIRED") {
      this.apply({ type: "loginResult", result: { kind: "INTERACTIVE_REQUIRED" } });
      return;
    }
    const waiting = [...this.state.waiting];
    this.apply({ type: "loginResult", result: { kind: "FAILED" } });
    const error: PortError = outcome.ok ? { code: "unavailable", details: outcome.value.kind } : outcome.error;
    for (const job of waiting) {
      this.settle(job, { ok: false, error });
    }
  }

  private settle(job: string, result: Result<string>): void {
    const pending = this.waiters.get(job) ?? [];
    this.waiters.delete(job);
    for (const resolve of pending) {
      resolve(result);
    }
  }

  private report(level: "info" | "alarm", code: string): void {
    try {
      this.sink?.report({ kind: "notify", source: "session", jobId: null, level, code });
    } catch (error) {
      this.logger?.log("session.sink-failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
