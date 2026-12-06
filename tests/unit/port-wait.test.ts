/**
 * LB-HOST1-N3 (OR-HOST-A §2, D-302): Abnahmetests W1–W6 „Ein Warten, eine Frist, ein Ausgang“.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { runJob, type JobSpec } from "../../src/core/engine/job-runner.js";
import { PortWait, type WaitOutcome } from "../../src/core/engine/port-wait.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { deadlineAt, finiteDeadline, type EngineNotice, type FiniteDeadline, type PageAdapter, type Result, type SessionPort, type SessionStatus, type TimeTransport } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";

const site = "https://lpis.fake.test";
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };
const timeline = { preflightBefore: 600, keepaliveEvery: 120, finalSyncBefore: 45 };
const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const settled = async <T>(pending: Promise<T>) => Promise.race([pending, new Promise<"offen">((resolve) => setImmediate(() => resolve("offen")))]);

/** Port mit steuerbarem Ergebnis (nie von selbst). */
function heldPort(clock: { now(): number }) {
  const finishes: ((result: Result<SessionStatus>) => void)[] = [];
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: () => new Promise((resolve) => { finishes.push(resolve); }),
  };
  const succeed = (index = finishes.length - 1) => finishes[index]!({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index + 1}/`, since: clock.now() } });
  return { port, finishes, succeed };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Frist eines sichtbaren Logins im Login-Strang (dort `engineConfig.userLoginMaxDuration`); im Kandidaten entfernt (D-306). */
const USER_LOGIN_MAX_DURATION = 300;

/** Manager mit steuerbarem Port; `visible` lässt den Port INTERACTIVE_REQUIRED melden. */
function managerEnv(visible = false) {
  let now = 1000;
  const clock = { now: () => now };
  const events: string[] = [];
  const finishes: ((result: Result<SessionStatus>) => void)[] = [];
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: () => (visible ? Promise.resolve({ ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }) : new Promise((resolve) => { finishes.push(resolve); })),
  };
  const manager = new SessionManager(port, undefined, { log: (event) => void events.push(event) });
  return { manager, clock, events, finishes, set: (value: number) => { now = value; }, get now() { return now; } };
}

describe("OR-HOST-B W2′, W2″, W7 (D-303, LB-HOST1-N4)", () => {
  test("W2′: „Jetzt anmelden“ ohne Termin, stiller Login hängt → laut nach loginMaxDuration + loginWaitGrace (35 s), kein Kurs-Load", async () => {
    const clock = new JumpClock(1_000_000, 0);
    const held = heldPort(clock);
    const notices: EngineNotice[] = [];
    const loads: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async (url) => { loads.push(url); return { ok: false, error: { code: "io" } }; },
      scan: async () => ({ ok: false, error: { code: "io" } }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const transport: TimeTransport = {
      measureHttpDate: async (_target, limit) => ({ ok: true, value: { limit, t0: clock.time, t1: clock.time + 0.01, server: Math.floor(clock.time) } }),
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    const events: string[] = [];
    const logger = { log: (event: string) => void events.push(event) };
    const sink = { report: (notice: EngineNotice) => void notices.push(notice) };
    const session = new SessionManager(held.port, sink, logger);
    const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
    const started = clock.time;
    const report = runJob(spec, { clock, page, session, clockService, sink, logger, timeline });
    await vi.advanceTimersByTimeAsync(0);
    expect(engineConfig.loginMaxDuration + engineConfig.loginWaitGrace).toBe(35);
    clock.time = started + 34.999;
    await vi.advanceTimersByTimeAsync(34_999);
    expect(await settled(report)).toBe("offen");
    clock.time = started + 35.001;
    await vi.advanceTimersByTimeAsync(5);
    expect(await settled(report)).not.toBe("offen");
    expect(notices.flatMap((notice) => (notice.kind === "notify" ? [notice.code] : []))).toContain("job.session-unavailable");
    expect(events).toContain("session.wait-deadline");
    expect(loads).toEqual([]);
    expect(held.finishes).toHaveLength(1);
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] W2″ (Manager-Modell): sichtbarer Login läuft, Erfolg nach 200 s → angenommen", async () => {
    const env = managerEnv(true);
    const first = env.manager.ensure("job-1", deadlineAt(Infinity, "caller"), env.clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    expect(env.events).toContain("session.wait-rebound");
    // Ein zweiter Auftrag tritt dem laufenden sichtbaren Vorgang bei.
    const joined = env.manager.ensure("job-2", deadlineAt(Infinity, "caller"), env.clock);
    env.set(1200);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await settled(first)).toBe("offen");
    env.manager.userLoggedIn(`${site}/kdcs/i/u1/`, env.now);
    expect(await settled(first)).toEqual({ ok: true, value: `${site}/kdcs/i/u1/` });
    expect(await settled(joined)).toEqual({ ok: true, value: `${site}/kdcs/i/u1/` });
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] W2″ (Manager-Modell): sichtbarer Login, kein Erfolg bis Vorgangsfrist + loginWaitGrace → laut; späterer Erfolg wird nicht angenommen", async () => {
    const env = managerEnv(true);
    const pending = env.manager.ensure("job-1", deadlineAt(Infinity, "caller"), env.clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    const end = 1000 + USER_LOGIN_MAX_DURATION + engineConfig.loginWaitGrace;
    env.set(end - 0.001);
    await vi.advanceTimersByTimeAsync((end - 1000) * 1000);
    expect(await settled(pending)).toBe("offen");
    env.set(end + 0.001);
    await vi.advanceTimersByTimeAsync(5);
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "unavailable", details: "login-wait" } });
    expect(env.events).toContain("session.wait-deadline");
    // Spät: Die Session gilt (für andere), dieser Wartende bekommt nichts mehr.
    env.manager.userLoggedIn(`${site}/kdcs/i/u1/`, env.now);
    expect(env.manager.current.phase).toBe("LOGGED_IN");
  });

  // D-296/D-306 (OR-HOST-C, LB-HOST1-N6, Regel 6): setzt einen sichtbaren Login voraus, der den Auftrag fortsetzt;
  // im Kandidaten nicht vorhanden. Abgelegt für den Login-Strang (dort wieder scharf schalten).
  test.skip("[Login-Strang] W2″ mit Bindung: Feuerfrist vor der Vorgangsfrist → Wartefrist = Feuerfrist (min)", async () => {
    const env = managerEnv(true);
    const pending = env.manager.ensure("job-1", deadlineAt(1100, "fire-deadline"), env.clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    env.set(1100.001);
    await vi.advanceTimersByTimeAsync(100_005);
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "timeout", details: "too-late:fire-deadline" } });
  });

  test("W2′ Manager: Beitritt zu einem laufenden stillen Login → Frist ab dessen Start, nicht ab dem Beitritt", async () => {
    const env = managerEnv(false);
    const first = env.manager.ensure("job-1", deadlineAt(Infinity, "caller"), env.clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    env.set(1020);
    const joined = env.manager.ensure("job-2", deadlineAt(Infinity, "caller"), env.clock);
    env.set(1035.001);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await settled(first)).toEqual({ ok: false, error: { code: "unavailable", details: "login-wait" } });
    expect(await settled(joined)).toEqual({ ok: false, error: { code: "unavailable", details: "login-wait" } });
    expect(env.finishes).toHaveLength(1);
  });

  // LB-HOST1-N6 (D-306, Regel 6): Es gibt nur noch den stillen Vorgang; userLoginMaxDuration ist entfernt.
  test("W7 (statisch): waitDeadline nur aus Bindung und Vorgangsfrist; keine zweite feste Zahl im Manager oder Host", () => {
    const manager = source("src/core/engine/session-manager.ts").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const bodyOf = (name: string) => manager.slice(manager.indexOf(`private ${name}(`), manager.indexOf("\n  }\n", manager.indexOf(`private ${name}(`)));
    // LB-HOST1-N5: Wartefrist = waitDeadlineFor (Session-Vorgang) bzw. joinLease (Lease-Ende), beide über boundedByProcess.
    const body = bodyOf("waitDeadlineFor") + bodyOf("boundedByProcess");
    expect(bodyOf("boundedByProcess")).toMatch(/finiteDeadline\(/);
    // Nur Bindung (notAfter), Vorgang (loginProcess) und die Konfigwerte; keine Zahlenliterale.
    expect(body).toMatch(/notAfter\.at/);
    expect(body).toMatch(/this\.loginProcess/);
    expect(body).toMatch(/engineConfig\.loginWaitGrace/);
    expect(body.replace(/engineConfig\.\w+/g, "")).not.toMatch(/\b\d+(\.\d+)?\b/);
    // Die Vorgangsfristen stammen nur aus der Konfiguration.
    const process = [...manager.matchAll(/this\.loginProcess = \{[^}]*\}/g)].map((match) => match[0]);
    expect(process.length).toBeGreaterThanOrEqual(1);
    for (const entry of process) expect(entry).toMatch(/engineConfig\.loginMaxDuration/);
    // Genau eine Stelle berechnet die Wartefrist von ensure; loginWaitGrace nur dort.
    expect(manager.match(/engineConfig\.loginWaitGrace/g)).toHaveLength(1);
    // Host: keine eigene Wartefrist (loginWaitGrace/userLoginMaxDuration gehören nur der Engine).
    const host = source("src/main/session-electron.cts");
    expect(host).not.toMatch(/loginWaitGrace|userLoginMaxDuration/);
    expect(source("src/core/config.ts").match(/loginWaitGrace:/g)).toHaveLength(1);
  });
});

describe("OR-HOST-C I1–I3 (D-306, LB-HOST1-N6)", () => {
  test("I2: stiller Port meldet INTERACTIVE_REQUIRED vor der Frist → sofort genau ein Ausgang interactive-required, laut, kein weiterer Login", async () => {
    const env = managerEnv(false);
    const pending = env.manager.ensure("job-1", deadlineAt(Infinity, "caller"), env.clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    env.set(1010);
    env.finishes[0]!({ ok: true, value: { kind: "INTERACTIVE_REQUIRED" } });
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(env.events.filter((event) => event === "session.wait-interactive")).toHaveLength(1);
    expect(env.manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    // Über die alte stille Frist hinaus: kein zweiter Ausgang, kein weiterer Login.
    env.set(1100);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(env.events).not.toContain("session.wait-deadline");
    expect(env.finishes).toHaveLength(1);
    // Ein weiterer Einstieg in INTERACTIVE_REQUIRED wartet nicht und startet keinen Login.
    expect(await settled(env.manager.ensure("job-2", deadlineAt(Infinity, "caller"), env.clock))).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(env.finishes).toHaveLength(1);
  });

  test("I2 (GP72 F2): Frist schon fällig, Wecker noch nicht gelaufen, dann INTERACTIVE_REQUIRED → genau ein Ausgang deadline (login-wait), nie offen", async () => {
    const env = managerEnv(false);
    const pending = env.manager.ensure("job-1", deadlineAt(Infinity, "caller"), env.clock, { reason: "initial" });
    const joined = env.manager.ensure("job-2", deadlineAt(Infinity, "caller"), env.clock);
    await vi.advanceTimersByTimeAsync(0);
    env.set(1000 + engineConfig.loginMaxDuration + engineConfig.loginWaitGrace + 0.001);
    env.finishes[0]!({ ok: true, value: { kind: "INTERACTIVE_REQUIRED" } });
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "unavailable", details: "login-wait" } });
    expect(await settled(joined)).toEqual({ ok: false, error: { code: "unavailable", details: "login-wait" } });
    await vi.advanceTimersByTimeAsync(400_000);
    // Je Wartendem genau ein lauter Fristausgang (Ergebnis nach der Frist bzw. Wecker), kein interactive-required.
    expect(env.events.filter((event) => event === "session.wait-deadline" || event === "session.result-after-deadline")).toHaveLength(2);
    expect(env.events).not.toContain("session.wait-interactive");
  });

  test("I2 (PortWait): interactiveRequired und Fristausgang in beiden Reihenfolgen → genau ein Ausgang", async () => {
    for (const order of ["interactive-first", "deadline-first"] as const) {
      let now = 0;
      const outcomes: WaitOutcome<string>[] = [];
      const wait = new PortWait<string>(finiteDeadline(10, "login-wait"), { now: () => now }, undefined).arm();
      void wait.promise.then((outcome) => outcomes.push(outcome));
      if (order === "interactive-first") {
        wait.interactiveRequired();
        now = 11;
        await vi.advanceTimersByTimeAsync(20_000);
      } else {
        now = 11;
        await vi.advanceTimersByTimeAsync(20_000);
        wait.interactiveRequired();
      }
      await Promise.resolve();
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.kind).toBe(order === "interactive-first" ? "interactive-required" : "deadline");
    }
  });

  test("I3 (statisch): kein rebind, kein Schreibzugriff auf die Wartefrist nach dem Anlegen", () => {
    const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const wait = strip(source("src/core/engine/port-wait.ts"));
    const manager = strip(source("src/core/engine/session-manager.ts"));
    expect(wait).not.toMatch(/\brebind\b/);
    expect(manager).not.toMatch(/\brebind\b/);
    expect(wait).toMatch(/private readonly deadline: FiniteDeadline;/);
    // Genau eine Zuweisung der Frist: im Konstruktor.
    expect(wait.match(/this\.deadline\s*=(?!=)/g)).toHaveLength(1);
    const constructorBody = wait.slice(wait.indexOf("constructor("), wait.indexOf("\n  }\n", wait.indexOf("constructor(")));
    expect(constructorBody).toMatch(/this\.deadline\s*=/);
    // Kein sichtbarer Vorgang und keine Frist dafür im Kandidaten.
    expect(manager).not.toMatch(/userLoginMaxDuration|kind: "visible"/);
    expect(source("src/core/config.ts")).not.toMatch(/userLoginMaxDuration:/);
  });
});

describe("OR-HOST-A W1–W6", () => {
  test("W1 (GP70 R1): Uhr wirft im Wecker und erneut in accept → Ausgang deadline/clock-error, laut, keine unbehandelte Ausnahme", async () => {
    let now = 1000;
    let broken = false;
    const clock = { now: () => { if (broken) throw new Error("Uhr defekt"); return now; } };
    const events: { event: string; fields: unknown }[] = [];
    const { port, succeed } = heldPort({ now: () => now });
    const manager = new SessionManager(port, undefined, { log: (event, fields) => void events.push({ event, fields }) });
    const pending = manager.ensure("job-1", deadlineAt(1100, "fire-deadline"), clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    broken = true;
    now = 1100;
    await vi.advanceTimersByTimeAsync(100_000);
    // Annahme danach mit weiter defekter Uhr: wirkungslos, keine Ausnahme.
    succeed();
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "unavailable", details: "clock-error" } });
    expect(events.find((entry) => entry.event === "session.wait-deadline")?.fields).toMatchObject({ cause: "clock-error" });
  });

  test("W1b: Uhr wirft nur in accept (Ergebnis kommt vor dem Wecker) → deadline/clock-error, laut", async () => {
    let broken = false;
    const clock = { now: () => { if (broken) throw new Error("Uhr defekt"); return 1000; } };
    const { port, succeed } = heldPort({ now: () => 1000 });
    const events: string[] = [];
    const manager = new SessionManager(port, undefined, { log: (event) => void events.push(event) });
    const pending = manager.ensure("job-1", deadlineAt(1100, "fire-deadline"), clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    broken = true;
    succeed();
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "unavailable", details: "clock-error" } });
    expect(events).toContain("session.wait-deadline");
  });

  test("W2 (GP70 R2): „Jetzt anmelden“ ohne opensAt, Erfolg erst nach der eigenen login-wait-Frist (Wecker noch nicht gelaufen) → Alarm, kein Kurs-Load", async () => {
    const clock = new JumpClock(1_000_000, 0);
    const held = heldPort(clock);
    const notices: EngineNotice[] = [];
    const events: string[] = [];
    const loads: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async (url) => { loads.push(url); return { ok: false, error: { code: "io" } }; },
      scan: async () => ({ ok: false, error: { code: "io" } }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const transport: TimeTransport = {
      measureHttpDate: async (_target, limit) => ({ ok: true, value: { limit, t0: clock.time, t1: clock.time + 0.01, server: Math.floor(clock.time) } }),
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    const logger = { log: (event: string) => void events.push(event) };
    const sink = { report: (notice: EngineNotice) => void notices.push(notice) };
    const session = new SessionManager(held.port, sink, logger);
    const clockService = new ClockService(clock, transport, clockProbeFor(`${site}/`), [], logger, sink);
    const started = clock.time;
    const report = runJob(spec, { clock, page, session, clockService, sink, logger, timeline });
    await vi.advanceTimersByTimeAsync(0);
    expect(held.finishes).toHaveLength(1);
    // Engine-Uhr läuft über die eigene Frist, der Wecker hat noch nicht ausgelöst; dann erfolgreicher Port.
    clock.time = started + engineConfig.loginMaxDuration + engineConfig.loginWaitGrace + 1;
    held.succeed(0);
    await Promise.resolve();
    expect(await settled(report)).not.toBe("offen");
    expect(notices.flatMap((notice) => (notice.kind === "notify" ? [notice.code] : []))).toContain("job.session-unavailable");
    expect(events).toContain("session.result-after-deadline");
    expect(loads).toEqual([]);
  });

  test.each(["Wecker zuerst", "accept zuerst"] as const)("W3: Wecker und accept im selben Tick (%s) → genau ein Ausgang", async (order) => {
    let now = 1000;
    const clock = { now: () => now };
    const wait = new PortWait<string>(finiteDeadline(1010, "fire-deadline"), clock, undefined).arm();
    const outcomes: WaitOutcome<string>[] = [];
    const settle = wait.settle.bind(wait);
    let effective = 0;
    wait.settle = (outcome) => { if (!wait.done) effective += 1; settle(outcome); };
    void wait.promise.then((outcome) => outcomes.push(outcome));
    now = 1010;
    if (order === "Wecker zuerst") {
      await vi.advanceTimersByTimeAsync(10_000);
      wait.accept("spät");
    } else {
      wait.accept("spät");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await Promise.resolve();
    expect(effective).toBe(1);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ kind: "deadline" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("W4: Wartefrist mit Infinity/NaN/ohne Wert wirft synchron beim Anlegen; PortWait verlangt eine endliche Frist", () => {
    expect(() => finiteDeadline(Infinity, "caller")).toThrow(RangeError);
    expect(() => finiteDeadline(Number.NaN, "caller")).toThrow(RangeError);
    expect(() => finiteDeadline(undefined as unknown as number, "caller")).toThrow(RangeError);
    expect(finiteDeadline(1000.5, "login-wait")).toEqual({ at: 1000.5, reason: "login-wait" });
    // GP71 G2 (LB-HOST1-N5): PortWait prüft beim Anlegen erneut; eine gefälschte Marke mit ∞ wirft.
    expect(() => new PortWait({ at: Infinity, reason: "caller" } as FiniteDeadline, { now: () => 0 }, undefined)).toThrow(RangeError);
    // @ts-expect-error Objektliteral ohne Fabrik trägt die Marke nicht (nicht exportiertes Symbol).
    const forged: FiniteDeadline = { at: 1, reason: "caller" };
    expect(forged.at).toBe(1);
    expectTypeOf(deadlineAt(1, "caller")).not.toMatchTypeOf<FiniteDeadline>();
    expectTypeOf<ConstructorParameters<typeof PortWait>[0]>().toEqualTypeOf<FiniteDeadline>();
    // Statisch: jede Warte-Stelle im SessionManager legt ein PortWait mit endlicher Frist an; kein eigener Zeitgeber.
    const manager = source("src/core/engine/session-manager.ts");
    const waits = [...manager.matchAll(/new PortWait<[^(]*>\(([^,]+),/g)].map((match) => match[1]!.trim());
    expect(waits.length).toBeGreaterThanOrEqual(2);
    // LB-HOST1-N5: auch `this.boundedByProcess(` (liefert immer finiteDeadline, Lease-Beitritt).
    for (const first of waits) expect(first).toMatch(/^(finiteDeadline\(|waitDeadline$|this\.boundedByProcess\()/);
    // LB-HOST1-N4: die Wartefrist von `ensure` entsteht in der einen Funktion `waitDeadlineFor` (immer finiteDeadline).
    expect(manager).toMatch(/const waitDeadline = this\.waitDeadlineFor\(/);
    expect(manager).toMatch(/private waitDeadlineFor\([^)]*\): FiniteDeadline/);
    expect(manager).not.toMatch(/setTimeout\(/);
  });

  test("W5: Warte-Promise endet nur über settle; Uhr in Wecker/accept nur über readClockOrDeadline", () => {
    const wait = source("src/core/engine/port-wait.ts").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(wait.match(/this\.resolve\(/g)).toHaveLength(1);
    const settleBody = wait.slice(wait.indexOf("  settle(outcome"), wait.indexOf("  readClockOrDeadline("));
    expect(settleBody).toContain("this.resolve(");
    expect(wait.match(/clock\.now\(\)/g)).toHaveLength(1);
    const readBody = wait.slice(wait.indexOf("  readClockOrDeadline("), wait.indexOf("  arm()"));
    expect(readBody).toContain("this.clock.now()");
    // Der Rückruf des Weckers ist ganz von try/catch umschlossen.
    const armBody = wait.slice(wait.indexOf("  arm()"), wait.indexOf("  accept("));
    expect(armBody).toMatch(/const check = \(\) => \{\s*this\.handle = null;\s*try \{/);
    // Im SessionManager: kein eigenes Promise-Ende am Warten vorbei (ensure liefert die Promise des PortWait).
    const manager = source("src/core/engine/session-manager.ts");
    const ensureBody = manager.slice(manager.indexOf("const waitDeadline = "), manager.indexOf("return result;", manager.indexOf("const waitDeadline = ")));
    expect(ensureBody).not.toMatch(/new Promise|resolve\(/);
    // LB-HOST1-N5 (GP71 F1): kein await auf eine Lease oder den Port außerhalb von PortWait. `lease.done` wird nur in
    // joinLease an ein PortWait übergeben; das einzige `await this.login(` ist der Hintergrund-Login der Session
    // (runMachineLogin, Wartende warten je über ihr eigenes PortWait, GP71 G1).
    const code = manager.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).not.toMatch(/await\s+[\w.]*\.done\b/);
    expect(code).not.toMatch(/await\s+this\.port\./);
    expect(code).not.toMatch(/await\s+lease\b/);
    expect([...code.matchAll(/\.done\.then\(/g)]).toHaveLength(1);
    expect(code).toMatch(/lease\.done\.then\(\(outcome\) => wait\.accept\(outcome\)\)/);
    const awaitLogin = [...code.matchAll(/await this\.login\(/g)].map((match) => code.lastIndexOf("private async ", match.index));
    expect(awaitLogin).toHaveLength(1);
    expect(code.slice(awaitLogin[0], awaitLogin[0]! + 40)).toContain("runMachineLogin");
    // Port-Ergebnisse der Erneuerung nur über untilPortDeadline (PortWait).
    expect(code).toMatch(/await this\.untilPortDeadline\(this\.login\(/);
  });

  test("W6: Eigenschaft (600 Läufe) – zufällige Uhrfehler, Verzögerungen, Reihenfolgen: Ende spätestens an der Frist (+ ein Tick), genau ein Ausgang, jeder Nicht-ok-Ausgang laut", async () => {
    let seed = 302;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const failures: string[] = [];
    for (let run = 0; run < 600; run++) {
      let now = 1000 + random() * 0.001;
      let broken = false;
      const clock = { now: () => { if (broken) throw new Error("Uhr"); return now; } };
      const events: string[] = [];
      const at = now + 1 + random() * 30 + random() * 0.001;
      const wait = new PortWait<number>(finiteDeadline(at, "fire-deadline"), clock, { log: (event) => void events.push(event) }).arm();
      let effective = 0;
      const settle = wait.settle.bind(wait);
      wait.settle = (outcome) => { if (!wait.done) effective += 1; settle(outcome); };
      const outcomes: WaitOutcome<number>[] = [];
      void wait.promise.then((outcome) => outcomes.push(outcome));
      // Zufällige Ereignisse vor der Frist: Uhrfehler, Ergebnis, Fehler, Zeitgeber mit Uhr knapp vor der Frist.
      const steps = 1 + Math.floor(random() * 4);
      for (let step = 0; step < steps && !wait.done; step++) {
        const roll = random();
        if (roll < 0.1) broken = true;
        else if (roll < 0.3) wait.accept(run);
        else if (roll < 0.4) wait.fail(new Error("Port"));
        else {
          now = Math.min(at - random() * 0.0009 - 0.00001, now + random() * 20);
          await vi.advanceTimersByTimeAsync(Math.ceil((at - 1000) * 1000) + 2);
        }
      }
      // Frist erreicht (Uhr knapp darüber), ein Tick Zeitgeber; danach muss genau ein Ausgang feststehen.
      now = at + random() * 0.002 + 0.00001;
      if (random() < 0.5) wait.accept(run);
      await vi.advanceTimersByTimeAsync(Math.ceil((at - 1000) * 1000) + 2);
      await Promise.resolve();
      if (outcomes.length !== 1 || effective !== 1) failures.push(`Lauf ${run}: ${outcomes.length} Ausgänge, ${effective} wirksam`);
      const outcome = outcomes[0];
      if (outcome !== undefined && outcome.kind !== "ok" && events.length === 0) failures.push(`Lauf ${run}: ${outcome.kind} ohne Log`);
      if (vi.getTimerCount() !== 0) failures.push(`Lauf ${run}: Zeitgeber offen`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
