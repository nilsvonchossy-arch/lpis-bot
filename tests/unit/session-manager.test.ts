import { describe, expect, test } from "vitest";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { EngineNotice, Result, SessionPort, SessionStatus } from "../../src/core/ports.js";

function port(results: (() => Promise<Result<SessionStatus>>)[]) {
  let calls = 0;
  const self: SessionPort & { calls: () => number } = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: () => {
      const next = results[Math.min(calls, results.length - 1)];
      calls += 1;
      return next ? next() : Promise.resolve({ ok: false, error: { code: "io" } });
    },
    calls: () => calls,
  };
  return self;
}
const loggedIn = (base: string) => async (): Promise<Result<SessionStatus>> => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: 1 } });

describe("SessionManager: einziges Login-Tor (04 §3.1, L2/L4/L5)", () => {
  test("gleichzeitige Anforderungen → genau ein stiller Login, alle bekommen denselben Pfad", async () => {
    const p = port([loggedIn("https://lpis.fake.test/kdcs/i/a/")]);
    const manager = new SessionManager(p);
    const results = await Promise.all([manager.ensure("job-1"), manager.ensure("job-2"), manager.ensure("job-1")]);
    expect(p.calls()).toBe(1);
    expect(results).toEqual(Array(3).fill({ ok: true, value: "https://lpis.fake.test/kdcs/i/a/" }));
    expect(await manager.ensure("job-3")).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/a/" });
    expect(p.calls()).toBe(1);
  });

  test("abgelaufen → nächster ensure löst genau einen neuen Login aus", async () => {
    const p = port([loggedIn("https://lpis.fake.test/kdcs/i/a/"), loggedIn("https://lpis.fake.test/kdcs/i/b/")]);
    const manager = new SessionManager(p);
    await manager.ensure("job-1");
    manager.reportExpired();
    manager.reportExpired();
    expect(await manager.ensure("job-1")).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/b/" });
    expect(p.calls()).toBe(2);
  });

  test("interaktiv nötig → Alarm und Login-Fenster; nach Nutzer-Login sind alle Wartenden bedient", async () => {
    const notices: EngineNotice[] = [];
    const manager = new SessionManager(port([async () => ({ ok: true, value: { kind: "INTERACTIVE_REQUIRED" } })]), { report: (n) => notices.push(n) });
    const first = manager.ensure("job-1");
    const second = manager.ensure("job-2");
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    manager.userLoggedIn("https://lpis.fake.test/kdcs/i/u/", 5);
    expect(await Promise.all([first, second])).toEqual(Array(2).fill({ ok: true, value: "https://lpis.fake.test/kdcs/i/u/" }));
    expect(notices.map((n) => (n.kind === "notify" ? `${n.level}:${n.code}` : n.kind))).toEqual([
      "alarm:session.show-login-window", "alarm:session.interactive-required", "info:session.hide-login-window",
    ]);
  });

  test.each([
    ["Fehlschlag", async (): Promise<Result<SessionStatus>> => ({ ok: false, error: { code: "timeout" } }), "timeout"],
    ["unerwarteter Status", async (): Promise<Result<SessionStatus>> => ({ ok: true, value: { kind: "LOGGED_OUT" } }), "unavailable"],
    ["Ausnahme im Port", async (): Promise<Result<SessionStatus>> => { throw new Error("weg"); }, "io"],
  ] as const)("%s → laut, Wartende bekommen einen Fehler", async (_name, result, code) => {
    const notices: EngineNotice[] = [];
    const manager = new SessionManager(port([result]), { report: (n) => notices.push(n) });
    expect(await manager.ensure("job-1")).toMatchObject({ ok: false, error: { code } });
    expect(manager.current.phase).toBe("LOGGED_OUT");
    expect(notices).toContainEqual(expect.objectContaining({ level: "alarm", code: "session.login-failed" }));
  });

  test("ungültiger Übergang (Nutzer-Login ohne Aufforderung) wird laut abgelehnt; Empfängerfehler werden protokolliert", async () => {
    const events: string[] = [];
    const manager = new SessionManager(port([loggedIn("https://lpis.fake.test/kdcs/i/a/")]),
      { report: () => { throw new Error("UI weg"); } }, { log: (event) => events.push(event) });
    manager.userLoggedIn("https://lpis.fake.test/kdcs/i/x/", 1);
    expect(manager.current.phase).toBe("UNKNOWN");
    expect(events).toEqual(["session.invalid-transition", "session.sink-failed"]);
    manager.reportExpired();
    expect(manager.current.phase).toBe("UNKNOWN");
  });

  test("ein Empfängerfehler mit Nicht-Error-Wert wird ebenfalls protokolliert", () => {
    const data: unknown[] = [];
    const manager = new SessionManager(port([]), { report: () => { throw "kaputt"; } }, { log: (_e, value) => data.push(value) });
    manager.userLoggedIn("https://lpis.fake.test/kdcs/i/x/", 1);
    expect(data.at(-1)).toEqual({ error: "kaputt" });
  });
});
