import { describe, expect, test } from "vitest";
import {
  initialSessionState,
  sessionPhases,
  sessionTransitionTable,
  transitionSession,
  type SessionEffect,
  type SessionEvent,
  type SessionEventType,
  type SessionState,
} from "../../src/core/engine/session-machine.js";
import cases from "../gemeinsam/job-zustaende.json" with { type: "json" };

const effectKey = (effect: SessionEffect) =>
  effect.type === "notify" ? `notify:${effect.level}:${effect.code}`
    : effect.type === "session-ready" ? `session-ready:${effect.jobs.join(",")}` : effect.type;
const state = (partial: object): SessionState => ({ ...initialSessionState, ...partial } as SessionState);

const sampleEvents: Readonly<Record<SessionEventType, SessionEvent>> = {
  checked: { type: "checked", loggedIn: { baseUrl: "https://lpis.fake.test/kdcs/i/s/", since: 1 } },
  expired: { type: "expired" },
  loginRequested: { type: "loginRequested", by: "job-x" },
  loginSkipped: { type: "loginSkipped" },
  loginResult: { type: "loginResult", result: { kind: "FAILED" } },
  userLoggedIn: { type: "userLoggedIn", baseUrl: "https://lpis.fake.test/kdcs/i/u/", since: 2 },
  clearData: { type: "clearData", confirmedByUser: true },
  retryAllowed: { type: "retryAllowed" },
};
const eventTypes = Object.keys(sampleEvents) as SessionEventType[];

describe("Session-Zustandsautomat: gemeinsame Fälle", () => {
  test.each(cases.session)("$name", ({ from, event, expected }) => {
    const result = transitionSession(state(from), event as SessionEvent);
    if ("error" in expected) {
      expect(result).toEqual({ ok: false, error: { ...expected.error, phase: from.phase, event: event.type } });
      return;
    }
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { effects, ...fields } = expected;
    expect(result.state).toMatchObject(fields);
    expect(result.effects.map(effectKey)).toEqual(effects);
  });

  test("verbotene Paare werden abgelehnt", () => {
    for (const phase of sessionPhases) {
      for (const type of eventTypes) {
        const result = transitionSession(state({ phase, baseUrl: phase === "LOGGED_IN" ? "https://lpis.fake.test/kdcs/i/s/" : null }), sampleEvents[type]);
        expect(result.ok, `${phase}/${type}`).toBe(sessionTransitionTable[phase][type] !== undefined);
      }
    }
  });
});

describe("Login nur durch den SessionManager, einer zur Zeit", () => {
  test("viele gleichzeitige Anforderungen erzeugen genau einen stillen Login", () => {
    let current = state({ phase: "LOGGED_OUT" });
    const effects: string[] = [];
    for (const job of ["a", "b", "c", "a"]) {
      const result = transitionSession(current, { type: "loginRequested", by: job });
      if (!result.ok) throw new Error("abgelehnt");
      current = result.state;
      effects.push(...result.effects.map(effectKey));
    }
    expect(effects).toEqual(["silent-login"]);
    const done = transitionSession(current, { type: "loginResult", result: { kind: "LOGGED_IN", baseUrl: "https://lpis.fake.test/kdcs/i/n/", since: 5 } });
    expect(done.ok && done.effects.map(effectKey)).toEqual(["session-ready:a,b,c"]);
  });

  test("UNKNOWN fordert ebenfalls nur einen Login an", () => {
    const result = transitionSession(initialSessionState, { type: "loginRequested", by: "a" });
    expect(result.ok && result.effects.map(effectKey)).toEqual(["silent-login"]);
  });

  test("Prüfung ohne Session behält Wartende, Prüfung mit Session bedient sie", () => {
    const out = transitionSession(state({ phase: "LOGGED_OUT", waiting: ["a"] }), { type: "checked", loggedIn: null });
    expect(out.ok && out.state.waiting).toEqual(["a"]);
    const back = transitionSession(state({ phase: "LOGGED_OUT", waiting: ["a"] }), sampleEvents.checked);
    expect(back.ok && back.effects.map(effectKey)).toEqual(["session-ready:a"]);
  });
});

describe("L2/L4: kein logout und kein Passwortzugriff als Folge eines Übergangs", () => {
  test("logout entsteht ausschließlich aus clearData; kein Effekt berührt Zugangsdaten", () => {
    for (const phase of sessionPhases) {
      for (const type of eventTypes) {
        const result = transitionSession(state({ phase, waiting: ["a"], baseUrl: phase === "LOGGED_IN" ? "https://lpis.fake.test/kdcs/i/s/" : null }), sampleEvents[type]);
        if (!result.ok) continue;
        const kinds = result.effects.map((effect) => effect.type);
        expect(kinds.includes("logout"), `${phase}/${type}`).toBe(type === "clearData");
        expect(kinds.filter((kind) => /password|passwort|credential|secret/i.test(kind))).toEqual([]);
      }
    }
  });

  test("Ablauf, Fehlschlag und interaktive Anmeldung lösen keinen logout aus", () => {
    for (const event of [sampleEvents.expired, sampleEvents.loginResult]) {
      const from = event.type === "expired" ? state({ phase: "LOGGED_IN", baseUrl: "https://lpis.fake.test/kdcs/i/s/" }) : state({ phase: "LOGGING_IN" });
      const result = transitionSession(from, event);
      expect(result.ok && result.effects.some((effect) => effect.type === "logout")).toBe(false);
    }
  });
});
