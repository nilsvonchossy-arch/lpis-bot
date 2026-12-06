import { describe, expect, test } from "vitest";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { deadlineAt, type Deadline, type EngineNotice, type Result, type SessionPort, type SessionStatus } from "../../src/core/ports.js";
import type { SessionState } from "../../src/core/engine/session-machine.js";
import { OPEN, ANY_TIME } from "../gemeinsam/frist.js";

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
    const results = await Promise.all([manager.ensure("job-1", OPEN, ANY_TIME), manager.ensure("job-2", OPEN, ANY_TIME), manager.ensure("job-1", OPEN, ANY_TIME)]);
    expect(p.calls()).toBe(1);
    expect(results).toEqual(Array(3).fill({ ok: true, value: "https://lpis.fake.test/kdcs/i/a/" }));
    expect(await manager.ensure("job-3", OPEN, ANY_TIME)).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/a/" });
    expect(p.calls()).toBe(1);
  });

  test("abgelaufen → nächster ensure löst genau einen neuen Login aus", async () => {
    const p = port([loggedIn("https://lpis.fake.test/kdcs/i/a/"), loggedIn("https://lpis.fake.test/kdcs/i/b/")]);
    const manager = new SessionManager(p);
    await manager.ensure("job-1", OPEN, ANY_TIME);
    const old = manager.epoch;
    manager.reportExpired();
    manager.reportExpired();
    // LB-34-AUDIT-N5 (D-260): Der neue Login braucht den Logout-Beleg der abgemeldeten Epoche.
    expect(await manager.ensure("job-1", OPEN, ANY_TIME, { reason: "logout-observed", evidence: { epoch: old, evidence: "logout-document" } })).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/b/" });
    expect(p.calls()).toBe(2);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] interaktiv nötig → Alarm und Login-Fenster; nach Nutzer-Login sind alle Wartenden bedient", async () => {
    const notices: EngineNotice[] = [];
    const manager = new SessionManager(port([async () => ({ ok: true, value: { kind: "INTERACTIVE_REQUIRED" } })]), { report: (n) => notices.push(n) });
    const first = manager.ensure("job-1", OPEN, ANY_TIME);
    const second = manager.ensure("job-2", OPEN, ANY_TIME);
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
    expect(await manager.ensure("job-1", OPEN, ANY_TIME)).toMatchObject({ ok: false, error: { code } });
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

describe("LB-40c-A H4 (PR-24): zweite Netze einzeln geprüft", () => {
  test("Wrapper allein (F7): synchroner Wurf im Port → regulärer FAILED-Weg über den Wrapper, nicht erst das äußere Catch", async () => {
    let calls = 0;
    const p: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: () => {
        calls += 1;
        if (calls === 1) throw new Error("synchron kaputt");
        return loggedIn("https://lpis.fake.test/kdcs/i/b/")();
      },
    };
    const events: string[] = [];
    const manager = new SessionManager(p, undefined, { log: (event) => void events.push(event) });
    expect(await manager.ensure("job-1", OPEN, ANY_TIME)).toEqual({ ok: false, error: { code: "io", details: "synchron kaputt" } });
    // Der Wrapper macht den Wurf zum normalen Ergebnis: kein Ausnahmeweg, Phase nicht LOGGING_IN.
    expect(events).not.toContain("session.login-exception");
    expect(manager.current.phase).toBe("LOGGED_OUT");
    expect(await manager.ensure("job-2", OPEN, ANY_TIME)).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/b/" });
  });

  test("äußeres Catch (F7): Ablauf scheitert nach dem Port → Wartende bekommen einen Fehler, LOGGING_IN endet", async () => {
    const broken = { ok: true, get value(): SessionStatus { throw new Error("Ergebnis unlesbar"); } } as unknown as Result<SessionStatus>;
    const p = port([async () => broken, loggedIn("https://lpis.fake.test/kdcs/i/b/")]);
    const events: string[] = [];
    const manager = new SessionManager(p, undefined, { log: (event) => void events.push(event) });
    const first = await Promise.race([manager.ensure("job-1", OPEN, ANY_TIME), new Promise((resolve) => setTimeout(() => resolve("hängt"), 200))]);
    expect(first).toMatchObject({ ok: false, error: { code: "io", details: "Ergebnis unlesbar" } });
    expect(events).toContain("session.login-exception");
    expect(manager.current.phase).not.toBe("LOGGING_IN");
    expect(await manager.ensure("job-2", OPEN, ANY_TIME)).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/b/" });
  });

  test("isCurrent (F3): Phasenprüfung allein – gleiche Epoche, Pfad gesetzt, Phase nicht LOGGED_IN → nicht aktuell", async () => {
    const manager = new SessionManager(port([loggedIn("https://lpis.fake.test/kdcs/i/a/")]));
    await manager.ensure("job-1", OPEN, ANY_TIME);
    const { epoch } = manager.snapshot();
    expect(manager.isCurrent(epoch)).toBe(true);
    // Zweites Netz isoliert: Der Automat leert den Pfad beim Verlassen von LOGGED_IN; hier bleibt er künstlich gesetzt,
    // damit nur die Phasenprüfung entscheidet.
    for (const phase of ["LOGGING_IN", "LOGGED_OUT", "INTERACTIVE_REQUIRED", "UNKNOWN"] as const) {
      (manager as unknown as { state: SessionState }).state = { ...manager.current, phase };
      expect(manager.isCurrent(epoch), phase).toBe(false);
    }
  });
});

describe("LB-TTL1: vorgezogener Login ist sessionweit", () => {
  const renewal = (clock: { now(): number }, jobId: string, cutoff = 1100) => ({
    jobId, opening: 1300, neededUntil: 1423, deadline: deadlineAt(cutoff, "session-renewal"), clock, ttl: 500, margin: 60,
  });

  test("zwei Beitritte teilen einen Portaufruf und behalten je ihre Frist", async () => {
    let now = 1000;
    const clock = { now: () => now };
    const seen: Deadline[] = [];
    let release!: () => void;
    const manager = new SessionManager({
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      async silentLogin(deadline) {
        seen.push(deadline);
        if (seen.length === 1) return loggedIn("https://lpis.fake.test/kdcs/i/old/")();
        await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: "https://lpis.fake.test/kdcs/i/new/", since: now } };
      },
    });
    await manager.ensure("initial", OPEN, clock);
    // Optionale Auswertung erlaubt dieselbe gezielte Gegenprobe vor Einführung des Erneuerungseinstiegs.
    const later = manager.renewEarly?.(renewal(clock, "later"));
    const short = manager.renewEarly?.(renewal(clock, "short", 1010));
    await Promise.resolve();
    expect(seen).toHaveLength(2);
    // LB-34-AUDIT-N3 (OR-SESSION §3.2): Port-Frist = Lease-Ende (Start + loginMaxDuration 30 s) statt 1100.
    expect(seen[1]).toEqual(deadlineAt(1030, "session-renewal"));
    now = 1011;
    release();
    expect(await short).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(await later).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/new/" });
    expect(seen).toHaveLength(2);
  });

  test("ein zwischen ensure und Port erreichtes FINAL_SYNC-Fenster blockiert den frühen Start", async () => {
    let now = 1000;
    const clock = { now: () => now };
    const p = port([loggedIn("https://lpis.fake.test/kdcs/i/old/"), loggedIn("https://lpis.fake.test/kdcs/i/new/")]);
    const manager = new SessionManager(p);
    await manager.ensure("initial", OPEN, clock);
    const pending = manager.renewEarly?.(renewal(clock, "early"));
    const release = manager.protectRenewalFrom?.(1000);
    expect(await pending).toMatchObject({ ok: false });
    expect(p.calls()).toBe(1);
    release?.();
    now = 1001;
    // LB-34-AUDIT-N3 (OR-SESSION §3.4): Der abgebrochene planmäßige Login entwertet nichts; die alte Session gilt
    // weiter, also braucht `ensure` keinen weiteren Login (vorher: LOGGED_OUT, zweiter Portaufruf).
    expect(await manager.ensure("final", OPEN, clock)).toEqual({ ok: true, value: "https://lpis.fake.test/kdcs/i/old/" });
    expect(p.calls()).toBe(1);
  });

  test("eine verspätete Antwort des Login-Ports wird als Erneuerungsfehler verworfen", async () => {
    let now = 1000;
    const clock = { now: () => now };
    const p = port([
      loggedIn("https://lpis.fake.test/kdcs/i/old/"),
      async () => {
        now = 1101;
        return loggedIn("https://lpis.fake.test/kdcs/i/new/")();
      },
    ]);
    const manager = new SessionManager(p);
    await manager.ensure("initial", OPEN, clock);
    expect(await manager.renewEarly?.(renewal(clock, "early"))).toMatchObject({ ok: false, error: { code: "timeout" } });
    // LB-34-AUDIT-N3 (OR-SESSION §3.4): transaktional, die bestehende Session bleibt (vorher LOGGED_OUT).
    expect(manager.current).toMatchObject({ phase: "LOGGED_IN", baseUrl: "https://lpis.fake.test/kdcs/i/old/" });
  });

  test("eine erneute Landung unter derselben Session-Wurzel bestätigt keine Erneuerung", async () => {
    const clock = { now: () => 1000 };
    const p = port([loggedIn("https://lpis.fake.test/kdcs/i/old/")]);
    const manager = new SessionManager(p);
    await manager.ensure("initial", OPEN, clock);
    expect(await manager.renewEarly?.(renewal(clock, "early"))).toMatchObject({
      ok: false, error: { details: "session-not-renewed" },
    });
    expect(p.calls()).toBe(2);
  });
});
