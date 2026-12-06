/**
 * Session-Zustandsautomat nach 04 §3.1 und §9 (LB-11). Reine Übergangsfunktion ohne I/O. Er ist das einzige Tor
 * für Logins: Nur sein Effekt `silent-login` löst einen Login aus, höchstens einer zur Zeit; weitere Anforderungen
 * während eines Logins oder einer interaktiven Anmeldung werden zusammengefasst.
 *
 * L2/L4: Kein Effekt berührt Zugangsdaten. `logout` entsteht ausschließlich aus der ausdrücklichen Nutzeraktion
 * „Daten löschen“ (`clearData` mit `confirmedByUser: true`).
 */

export type SessionPhase = "UNKNOWN" | "LOGGED_IN" | "LOGGED_OUT" | "LOGGING_IN" | "INTERACTIVE_REQUIRED";

export const sessionPhases: readonly SessionPhase[] = ["UNKNOWN", "LOGGED_IN", "LOGGED_OUT", "LOGGING_IN", "INTERACTIVE_REQUIRED"];

export interface SessionState {
  readonly phase: SessionPhase;
  /** Aktueller Session-Pfad `…/kdcs/<instance>/<session>/`, nur in LOGGED_IN. */
  readonly baseUrl: string | null;
  readonly since: number | null;
  /** Wer auf eine Session wartet (Auftragskennungen), in Reihenfolge der Anforderung, ohne Doppelte. */
  readonly waiting: readonly string[];
}

export type SessionEvent =
  /** Ergebnis einer Login-Prüfung (Navigation, Keepalive). */
  | { readonly type: "checked"; readonly loggedIn: { readonly baseUrl: string; readonly since: number } | null }
  /** Session abgelaufen oder Redirect auf die Login-Kette erkannt. */
  | { readonly type: "expired" }
  | { readonly type: "loginRequested"; readonly by: string }
  | { readonly type: "loginSkipped" }
  /** Ergebnis des stillen Logins. */
  | {
    readonly type: "loginResult";
    readonly result:
      | { readonly kind: "LOGGED_IN"; readonly baseUrl: string; readonly since: number }
      | { readonly kind: "INTERACTIVE_REQUIRED" }
      | { readonly kind: "FAILED" };
  }
  /** Nutzer hat sich im sichtbaren Login-Fenster angemeldet (L4: die App sieht kein Passwort). */
  | { readonly type: "userLoggedIn"; readonly baseUrl: string; readonly since: number }
  /**
   * OR-HOST-D F2 (D-307): INTERACTIVE_REQUIRED ist ein Grund, keine Sperre. Ein Auslöser (App-Anmeldung zurück, neuer
   * Auftrag) erlaubt genau einen neuen stillen Versuch; der Manager prüft Zulassung/Lease vorher.
   */
  | { readonly type: "retryAllowed" }
  /** Ausdrückliche Nutzeraktion „Daten löschen“. */
  | { readonly type: "clearData"; readonly confirmedByUser: true };

export type SessionEventType = SessionEvent["type"];

export type SessionEffect =
  | { readonly type: "silent-login" }
  | { readonly type: "show-login-window" }
  | { readonly type: "hide-login-window" }
  /** Session steht (neuer Pfad): Wartende fortsetzen, Job-URLs neu auflösen (04 §9). */
  | { readonly type: "session-ready"; readonly baseUrl: string; readonly jobs: readonly string[] }
  | { readonly type: "logout" }
  | { readonly type: "notify"; readonly level: "info" | "alarm"; readonly code: string };

export type SessionTransition =
  | { readonly ok: true; readonly state: SessionState; readonly effects: readonly SessionEffect[] }
  | { readonly ok: false; readonly error: { readonly code: "invalid-transition"; readonly phase: SessionPhase; readonly event: SessionEventType } };

/** Erlaubte Übergänge je Zustand; alles andere wird abgelehnt (L5). */
export const sessionTransitionTable: Readonly<Record<SessionPhase, Partial<Record<SessionEventType, string>>>> = {
  UNKNOWN: { checked: "LOGGED_IN | LOGGED_OUT", loginRequested: "LOGGING_IN", clearData: "LOGGED_OUT" },
  LOGGED_IN: { checked: "LOGGED_IN | LOGGED_OUT", expired: "LOGGED_OUT", loginRequested: "LOGGED_IN (sofort bereit)", clearData: "LOGGED_OUT" },
  LOGGED_OUT: { checked: "LOGGED_IN | LOGGED_OUT", loginRequested: "LOGGING_IN", clearData: "LOGGED_OUT" },
  LOGGING_IN: { loginRequested: "LOGGING_IN (zusammengefasst)", loginSkipped: "LOGGED_OUT", loginResult: "LOGGED_IN | INTERACTIVE_REQUIRED | LOGGED_OUT", clearData: "LOGGED_OUT" },
  INTERACTIVE_REQUIRED: { loginRequested: "INTERACTIVE_REQUIRED (zusammengefasst)", userLoggedIn: "LOGGED_IN", retryAllowed: "LOGGED_OUT", clearData: "LOGGED_OUT" },
};

export const initialSessionState: SessionState = { phase: "UNKNOWN", baseUrl: null, since: null, waiting: [] };

const loggedOut: SessionState = { phase: "LOGGED_OUT", baseUrl: null, since: null, waiting: [] };

function loggedIn(state: SessionState, baseUrl: string, since: number): { state: SessionState; effects: SessionEffect[] } {
  const effects: SessionEffect[] = state.waiting.length > 0 ? [{ type: "session-ready", baseUrl, jobs: state.waiting }] : [];
  return { state: { phase: "LOGGED_IN", baseUrl, since, waiting: [] }, effects };
}

export function transitionSession(state: SessionState, event: SessionEvent): SessionTransition {
  if (sessionTransitionTable[state.phase][event.type] === undefined) {
    return { ok: false, error: { code: "invalid-transition", phase: state.phase, event: event.type } };
  }
  const ok = (next: SessionState, effects: readonly SessionEffect[] = []): SessionTransition => ({ ok: true, state: next, effects });

  switch (event.type) {
    case "checked": {
      if (event.loggedIn) {
        const next = loggedIn(state, event.loggedIn.baseUrl, event.loggedIn.since);
        return ok(next.state, next.effects);
      }
      return ok({ ...loggedOut, waiting: state.waiting });
    }
    case "expired":
      return ok(loggedOut, [{ type: "notify", level: "info", code: "session.expired" }]);
    case "loginRequested": {
      if (state.phase === "LOGGED_IN" && state.baseUrl !== null) {
        return ok(state, [{ type: "session-ready", baseUrl: state.baseUrl, jobs: [event.by] }]);
      }
      const waiting = state.waiting.includes(event.by) ? state.waiting : [...state.waiting, event.by];
      if (state.phase === "LOGGING_IN" || state.phase === "INTERACTIVE_REQUIRED") {
        // Zusammenfassen: kein zweiter Login, solange einer läuft oder der Nutzer gefragt ist.
        return ok({ ...state, waiting });
      }
      return ok({ phase: "LOGGING_IN", baseUrl: null, since: null, waiting }, [{ type: "silent-login" }]);
    }
    case "loginSkipped":
      return ok(loggedOut, []);
    case "loginResult": {
      const { result } = event;
      if (result.kind === "LOGGED_IN") {
        const next = loggedIn(state, result.baseUrl, result.since);
        return ok(next.state, next.effects);
      }
      if (result.kind === "INTERACTIVE_REQUIRED") {
        // L5: laut melden und das echte Login-Fenster zeigen; die App gibt nie selbst Zugangsdaten ein (L4).
        return ok({ ...state, phase: "INTERACTIVE_REQUIRED" }, [
          { type: "show-login-window" },
          { type: "notify", level: "alarm", code: "session.interactive-required" },
        ]);
      }
      return ok({ ...loggedOut, waiting: state.waiting }, [{ type: "notify", level: "alarm", code: "session.login-failed" }]);
    }
    case "userLoggedIn": {
      const next = loggedIn(state, event.baseUrl, event.since);
      return ok(next.state, [{ type: "hide-login-window" }, ...next.effects]);
    }
    case "retryAllowed":
      return ok(loggedOut, []);
    case "clearData":
      return ok(loggedOut, [{ type: "logout" }, { type: "notify", level: "info", code: "session.data-cleared" }]);
  }
}
