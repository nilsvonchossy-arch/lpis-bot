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
    expect(finiteDeadline(1000.5, "login-wait")).toEqual({ at: 1000.5, reason: "login-wait", finite: true });
    expectTypeOf(deadlineAt(1, "caller")).not.toMatchTypeOf<FiniteDeadline>();
    expectTypeOf<ConstructorParameters<typeof PortWait>[0]>().toEqualTypeOf<FiniteDeadline>();
    // Statisch: jede Warte-Stelle im SessionManager legt ein PortWait mit endlicher Frist an; kein eigener Zeitgeber.
    const manager = source("src/core/engine/session-manager.ts");
    const waits = [...manager.matchAll(/new PortWait<[^(]*>\(([^,]+),/g)].map((match) => match[1]!.trim());
    expect(waits.length).toBeGreaterThanOrEqual(2);
    for (const first of waits) expect(first).toMatch(/^(finiteDeadline\(|waitDeadline$)/);
    expect(manager).toMatch(/const waitDeadline = [^;]*finiteDeadline\(/s);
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
