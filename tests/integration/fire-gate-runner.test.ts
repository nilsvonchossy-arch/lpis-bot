import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import type { FireGateHandle } from "../../src/core/engine/fire-gate.js";
import { runJob, type JobClock, type JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import { deadlineAt, type Logger, type PageAdapter } from "../../src/core/ports.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { OPEN_LIMIT, OPEN, ANY_TIME } from "../gemeinsam/frist.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/** LB-40b: FireGate im echten Ablauf (Scheduler + JobRunner + Fake-LPIS), PR-12 A3, A4, Prüfliste 7. */
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const s18 = (): MatrixScenario => ({ ...loadScenario("S18"), latency });
const jobsFor = (count = 5): JobSpec[] => Array.from({ length: count }, (_, index) => ({
  id: `job-${index + 1}`, sppId: `90000${index + 1}`, groups: [`900${index + 1}`], waitlist: "firstChoice",
}));
type Harness = ReturnType<typeof engineHarness>;

function plan(h: Harness, options: { onEvent?: (event: string) => void; createPage?: (id: string) => PageAdapter; clockService?: JobClock } = {}) {
  const logger: Logger = { log: (event) => { h.logger.log(event); options.onEvent?.(event); } };
  const scheduler = new Scheduler({
    clock: h.clock, session: h.session, clockService: options.clockService ?? h.clockService, sink: h.sink, logger,
    createPage: options.createPage ?? ((id) => h.newPage(id)),
  });
  for (const spec of jobsFor()) expect(scheduler.add(spec).ok).toBe(true);
  return scheduler;
}

/** Kurs-Requests ab der Öffnung (Server-Zähler). */
const atOpening = (h: Harness, jobId?: string) => h.fake.getRequests()
  .filter((entry) => entry.path.includes("DLVO") && entry.relativeToOpeningMs >= 0 && (jobId === undefined || entry.jobId === jobId));
const codesOf = (h: Harness, jobId: string) => h.notices.flatMap((notice) => (notice.kind === "notify" && notice.jobId === jobId ? [notice.code] : []));

describe("FireGate im JobRunner (LB-40b)", () => {
  test("A3 (laut und anhalten): Stopp zwischen Beitritt und Freigabe → dieser Auftrag 0 Requests ab der Öffnung, die anderen feuern", async () => {
    const h = engineHarness(s18());
    let scheduler: Scheduler | null = null;
    scheduler = plan(h, { onEvent: (event) => { if (event === "fire.gate-closed") scheduler?.stop("job-2"); } });
    const results = await scheduler.run().all;
    expect(results.get("job-2")?.state.phase).toBe("GAVE_UP");
    expect(codesOf(h, "job-2")).toContain("job.stopped-by-user");
    expect(atOpening(h, "job-2")).toHaveLength(0);
    for (const id of ["job-1", "job-3", "job-4", "job-5"]) expect(results.get(id)?.state.phase).toBe("REGISTERED");
    // OR-HOST §3 (LB-40c-A-N4): Der gestoppte Auftrag verlässt den Wartepunkt sofort (früher erst nach der Freigabe).
    expect(h.events).toContain("fire.gate-left");
  });

  test("A3: Session-Verlust zwischen Beitritt und Freigabe → kein Request mit der alten Session, laut über die Erholung, danach Ergebnis", async () => {
    const h = engineHarness(s18());
    let oldBase: string | null = null;
    const scheduler = plan(h, {
      onEvent: (event) => {
        if (event === "fire.gate-closed" && oldBase === null) {
          oldBase = h.session.current.baseUrl;
          // D-272: Im fremden Schutzfenster startet ein Beleg keinen Login; der Wechsel kommt vom sichtbaren Login (Nutzeraktion).
          void userRelogin(h.session, "job-x");
        }
      },
    });
    const results = await scheduler.run().all;
    expect(oldBase).not.toBeNull();
    const oldPath = new URL(oldBase ?? "x:/").pathname;
    expect(atOpening(h).filter((entry) => entry.path.startsWith(oldPath))).toHaveLength(0);
    expect(h.events.filter((event) => event === "fire.session-lost-before-release").length).toBeGreaterThan(0);
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("REGISTERED"));
    expect(results.get("job-1")?.phases).toContain("RECOVERING");
    expect(codesOf(h, "job-1")).toContain("job.attention.login");
  });

  test("A4 + Prüfliste 7 (laut und weiter): Auftrag hängt in FINAL_SYNC bis nach der Freigabe → die anderen feuern ohne ihn, er feuert einzeln mit fire.late-join", async () => {
    const h = engineHarness(s18());
    let released: () => void = () => undefined;
    const gateReleased = new Promise<void>((resolve) => { released = resolve; });
    let opensAt = Number.POSITIVE_INFINITY;
    const scheduler = plan(h, {
      onEvent: (event) => { if (event === "fire.gate-released") released(); },
      createPage: (id) => {
        const real = h.newPage(id);
        if (id !== "job-5") return real;
        return {
          loadAndScan: async (url, admit) => {
            // FINAL_SYNC-Reload (45 s vor der Öffnung) hängt, bis der Wartepunkt die anderen freigegeben hat.
            if (h.clock.time >= opensAt - 50 && h.clock.time < opensAt) await gateReleased;
            const result = await real.loadAndScan(url, admit, OPEN_LIMIT);
            if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
            return result;
          },
          scan: () => real.scan(OPEN_LIMIT),
          clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
        };
      },
    });
    const results = await scheduler.run().all;
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("REGISTERED"));
    expect(codesOf(h, "job-5")).toContain("fire.late-join");
    // Ob die anderen „rechtzeitig“ beitreten, ist mit der springenden Fake-Uhr nicht aussagekräftig (der Wartepunkt
    // springt beim Start an seinen Annahmeschluss); das belegen T-a (SimLoop) und S18 im echten Chromium.
    const firstOf = (id: string) => atOpening(h, id)[0]?.arrivedAtMs ?? Number.NaN;
    expect(Math.max(...["job-1", "job-2", "job-3", "job-4"].map(firstOf))).toBeLessThanOrEqual(firstOf("job-5"));
  });

  test("A4: Fehler des Wartepunkts → Alarm fire.gate-error, NEEDS_ATTENTION, kein Request ab der Öffnung", async () => {
    const h = engineHarness(s18());
    const clockService: JobClock = {
      measure: () => h.clockService.measure(openDeadline),
      current: () => h.clockService.current(openDeadline),
      fireAt: (opensAt, sync, url, arrivalOffset) => h.clockService.fireAt(opensAt, sync, url, arrivalOffset),
      waitPrecisely: async () => { throw new Error("Spin gestört"); },
    };
    const results = await plan(h, { clockService }).run().all;
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("NEEDS_ATTENTION"));
    expect(codesOf(h, "job-3")).toEqual(expect.arrayContaining(["fire.gate-error", "job.attention.exception"]));
    expect(atOpening(h)).toHaveLength(0);
  });
});

describe("D-128: Öffnungsanker, Zulassung, Session-Generation im echten Ablauf", () => {
  const single: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };
  const s01 = (): MatrixScenario => ({ ...loadScenario("S01"), latency });
  const released = (fireAt: number) => ({ shared: true, deadline: fireAt, lateness: 0, rank: 0 });
  const runSingle = (h: Harness, extra: Partial<Parameters<typeof runJob>[1]>) => runJob(single, {
    clock: h.clock, page: h.newPage("job-1"), session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger, ...extra,
  });

  test("T1 (laut und anhalten): Bremse der Öffnung schon ausgelöst, Session-Verlust am Wartepunkt → 0 Kursnavigationen, Alarm", async () => {
    const h = engineHarness(s01());
    const brake = new SessionBrake();
    const fireGate: FireGateHandle = {
      join: async (opensAt, fireAt) => {
        const key = openingKey(opensAt, "job-1");
        // LB-51: Andere Tabs haben das Session-Limit verbraucht (Historie im Fenster), die Bremse löst aus.
        brake.register("job-x", Symbol("andere Tabs"), key, () => Array.from({ length: 150 }, () => fireAt));
        expect(brake.admit(key, { start: fireAt - 1, end: fireAt + 1 })).toBe(false);
        // D-272: Im fremden Schutzfenster startet ein Beleg keinen Login; der Wechsel kommt vom sichtbaren Login (Nutzeraktion).
        void userRelogin(h.session, "job-x");
        await h.clock.sleepUntil(fireAt);
        return released(fireAt);
      },
    };
    const report = await runSingle(h, { brake, fireGate });
    expect(atOpening(h, "job-1")).toHaveLength(0);
    expect(report.state.phase).toBe("NEEDS_ATTENTION");
    expect(codesOf(h, "job-1")).toContain("job.attention.load-brake");
  });

  test("T6 (laut und weiter): Session-Wechsel während des Wartens → Fire-Load mit neuer URL nach Mini-Vorprüfung, alte URL nie geladen", async () => {
    const h = engineHarness(s01());
    let oldBase: string | null = null;
    const fireGate: FireGateHandle = {
      join: async (_opensAt, fireAt) => {
        oldBase = h.session.current.baseUrl;
        // D-272: Im fremden Schutzfenster startet ein Beleg keinen Login; der Wechsel kommt vom sichtbaren Login (Nutzeraktion).
        expect((await userRelogin(h.session, "job-2")).ok).toBe(true);
        await h.clock.sleepUntil(fireAt);
        return released(fireAt);
      },
    };
    const report = await runSingle(h, { fireGate });
    const oldPath = new URL(oldBase ?? "x:/").pathname;
    expect(h.session.current.baseUrl).not.toBe(oldBase);
    expect(atOpening(h, "job-1").filter((entry) => entry.path.startsWith(oldPath))).toHaveLength(0);
    expect(atOpening(h, "job-1").length).toBeGreaterThan(0);
    expect(codesOf(h, "job-1")).toContain("job.session-changed");
    expect(h.events).toEqual(expect.arrayContaining(["fire.session-changed", "job.recovery-check"]));
    expect(report.state.phase).toBe("REGISTERED");
  });

  test("Punkt 7 (laut und anhalten): Stopp im Einzel-Wartepfad (ohne Wartepunkt) → GAVE_UP, 0 Requests ab der Öffnung", async () => {
    const h = engineHarness(s01());
    let stop = false;
    const clockService: JobClock = {
      measure: () => h.clockService.measure(openDeadline),
      current: () => h.clockService.current(openDeadline),
      fireAt: (opensAt, sync, url, arrivalOffset) => h.clockService.fireAt(opensAt, sync, url, arrivalOffset),
      waitPrecisely: async (deadline) => { stop = true; return h.clockService.waitPrecisely(deadline); },
    };
    const report = await runSingle(h, { clockService, stopRequested: () => stop });
    expect(report.state.phase).toBe("GAVE_UP");
    expect(codesOf(h, "job-1")).toContain("job.stopped-by-user");
    expect(atOpening(h, "job-1")).toHaveLength(0);
  });

  test("T4: später Beitritt mit abweichender Uhrschätzung → derselbe Anker (Fenster, Budget, Frist) wie der Rest; Server hält AC-08/D-049 a", async () => {
    const h = engineHarness(s18());
    const windows: number[] = [];
    let gateReleased: () => void = () => undefined;
    const releasedGate = new Promise<void>((resolve) => { gateReleased = resolve; });
    let opensAt = Number.POSITIVE_INFINITY;
    const logger: Logger = {
      log: (event, fields) => {
        h.logger.log(event);
        // LB-51: Das Gate liest den Anker aus der Bindung; jeder Auftrag legt ihn fest (fire.anchor) oder übernimmt ihn.
        if (event === "fire.anchor" && typeof fields?.start === "number") windows.push(fields.start);
        if (event === "fire.anchor-kept" && typeof fields?.kept === "number") windows.push(fields.kept);
        if (event === "fire.gate-released") gateReleased();
      },
    };
    const clockService: JobClock = {
      measure: () => h.clockService.measure(openDeadline),
      current: () => h.clockService.current(openDeadline),
      // Auftrag 5 schätzt seine Feuerzeit 300 ms später (abweichende Uhrschätzung).
      fireAt: (at, sync, url, arrivalOffset) => h.clockService.fireAt(at, sync, url, arrivalOffset) + (url.includes("SPP=900005") ? 0.3 : 0),
      waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
    };
    const scheduler = new Scheduler({
      clock: h.clock, session: h.session, clockService, sink: h.sink, logger,
      createPage: (id) => {
        const real = h.newPage(id);
        if (id !== "job-5") return real;
        return {
          loadAndScan: async (url, admit) => {
            if (h.clock.time >= opensAt - 50 && h.clock.time < opensAt) await releasedGate;
            const result = await real.loadAndScan(url, admit, OPEN_LIMIT);
            if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
            return result;
          },
          scan: () => real.scan(OPEN_LIMIT),
          clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
        };
      },
    });
    for (const spec of jobsFor()) expect(scheduler.add(spec).ok).toBe(true);
    const results = await scheduler.run().all;
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("REGISTERED"));
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(new Set(windows).size).toBe(1);
    expect(h.events.filter((event) => event === "fire.anchor")).toHaveLength(1);
    expect(h.events).toContain("fire.anchor-kept");
    expect(h.fake.getGentleness().every((entry) => entry.passed && entry.maxConcurrentRequests <= 1)).toBe(true);
  });
});

describe("LB-40b-N3: Zulassung ab dem ersten Load, Generation, Keepalive-Raster, Logger (LB-W1-GP6)", () => {
  const s01 = (): MatrixScenario => ({ ...loadScenario("S01"), latency });
  const single: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };
  const courseGets = (h: Harness, jobId = "job-1") => h.fake.getRequests().filter((entry) => entry.path.includes("DLVO") && entry.jobId === jobId);

  test("N1 (laut und anhalten): Öffnung aus dem Auftrag bekannt, Bremse schon ausgelöst → schon der erste Load navigiert nicht", async () => {
    const h = engineHarness(s01());
    const brake = new SessionBrake();
    const opensAt = exactInstant(h.fake.opensAtMs / 1000);
    const key = openingKey(opensAt, "job-1");
    // LB-51: Limit der Öffnung über die Historie eines anderen Tabs verbraucht, die Bremse ist ausgelöst.
    const at = h.fake.opensAtMs / 1000;
    brake.register("job-2", Symbol("anderer Tab"), key, () => Array.from({ length: 30 }, () => at));
    expect(brake.admit(key, { start: at - 1, end: at + 1 })).toBe(false);
    const report = await runJob({ ...single, opensAt }, {
      clock: h.clock, page: h.newPage("job-1"), session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger, brake,
    });
    expect(courseGets(h)).toHaveLength(0);
    expect(report.phases).not.toContain("FIRING");
  });

  test("N2 (laut und weiter): Session-Wechsel während der Tab-Bereitstellung des Fire-Loads → alte URL nie geladen, neue Session nicht entwertet", async () => {
    const h = engineHarness(s01());
    let oldBase: string | null = null;
    const report = await runJob(single, {
      clock: h.clock, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
      page: (() => {
        const real = h.newPage("job-1");
        return {
          loadAndScan: async (url, admit) => {
            if (oldBase === null && h.clock.time * 1000 >= h.fake.opensAtMs - 50) {
              oldBase = h.session.current.baseUrl;
              // D-272: Im fremden Schutzfenster startet ein Beleg keinen Login; der Wechsel kommt vom sichtbaren Login (Nutzeraktion).
              expect((await userRelogin(h.session, "job-2")).ok).toBe(true);
            }
            return real.loadAndScan(url, admit, OPEN_LIMIT);
          },
          scan: () => real.scan(OPEN_LIMIT),
          clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
        } satisfies PageAdapter;
      })(),
    });
    expect(oldBase).not.toBeNull();
    const oldPath = new URL(oldBase ?? "x:/").pathname;
    const generation = h.session.epoch;
    expect(courseGets(h).filter((entry) => entry.relativeToOpeningMs >= -50 && entry.path.startsWith(oldPath))).toHaveLength(0);
    expect(codesOf(h, "job-1")).toContain("job.session-changed");
    expect(report.state.phase).toBe("REGISTERED");
    expect(h.session.epoch).toBe(generation);
    expect(h.session.current.phase).toBe("LOGGED_IN");
  });

  test("N2: veraltete Ablaufmeldung der alten Epoche entwertet die neue Session nicht", async () => {
    const h = engineHarness(s01());
    expect((await h.session.ensure("job-1", OPEN, ANY_TIME)).ok).toBe(true);
    const old = h.session.epoch;
    h.session.reportExpired(old);
    // LB-34-AUDIT-N5 (D-260): Erholung mit Logout-Beleg der abgemeldeten Epoche.
    expect((await h.session.ensure("job-1", OPEN, ANY_TIME, { reason: "logout-observed", evidence: { epoch: old, evidence: "logout-document" } })).ok).toBe(true);
    h.session.reportExpired(old);
    expect(h.session.current.phase).toBe("LOGGED_IN");
    // LB-51: Die Epoche steigt beim Verlassen von LOGGED_IN und beim neuen LOGGED_IN.
    expect(h.session.epoch).toBe(old + 2);
  });

  test("N5 (still und weiter): Keepalive nach Erholung folgt dem tatsächlichen letzten Start, nicht dem alten Raster", async () => {
    const h = engineHarness({ ...s01(), opensInSec: 600 });
    let loads = 0;
    const real = h.newPage("job-1");
    const page: PageAdapter = {
      loadAndScan: async (url, admit) => {
        loads += 1;
        const result = await real.loadAndScan(url, admit, OPEN_LIMIT);
        if (loads === 3) {
          // Erster Keepalive: Seite ausgeloggt, die Erholung dauert 20 s (Re-Login).
          await h.clock.sleepUntil(h.clock.time + 20);
          return { ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } };
        }
        return result;
      },
      scan: () => real.scan(OPEN_LIMIT),
      clickAndWait: (target, admit) => real.clickAndWait(target, admit, OPEN_LIMIT),
    };
    const every = 100;
    const report = await runJob(single, {
      clock: h.clock, page, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
      timeline: { preflightBefore: 400, keepaliveEvery: every, finalSyncBefore: 45 },
    });
    expect(report.state.phase).toBe("REGISTERED");
    const before = courseGets(h).filter((entry) => entry.method === "GET" && entry.relativeToOpeningMs < -45_000).map((entry) => entry.arrivedAtMs / 1000);
    // Initial, Preflight, Keepalive (ausgeloggt), Erholungs-Preflight, dann Keepalives im Abstand ≥ every ab dem letzten Start.
    expect(before.length).toBeGreaterThanOrEqual(5);
    for (let index = 4; index < before.length; index++) {
      expect(before[index]! - before[index - 1]!).toBeGreaterThanOrEqual(every - 0.5);
    }
  });

  test("N6 (T7 über den Scheduler): werfender Logger und scheiterndes Präzisionswarten → alle laut, keine hängende oder unbeobachtete Promise", async () => {
    const h = engineHarness(s18());
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const clockService: JobClock = {
        measure: () => h.clockService.measure(openDeadline),
        current: () => h.clockService.current(openDeadline),
        fireAt: (opensAt, sync, url, arrivalOffset) => h.clockService.fireAt(opensAt, sync, url, arrivalOffset),
        waitPrecisely: async () => { throw new Error("Spin gestört"); },
      };
      const scheduler = new Scheduler({
        clock: h.clock, session: h.session, clockService, sink: h.sink, createPage: (id) => h.newPage(id),
        logger: { log: () => { throw new Error("Logger kaputt"); } },
      });
      for (const spec of jobsFor()) expect(scheduler.add(spec).ok).toBe(true);
      const results = await scheduler.run().all;
      await new Promise((resolve) => setImmediate(resolve));
      expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("NEEDS_ATTENTION"));
      expect(atOpening(h)).toHaveLength(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("N6: SessionManager mit werfendem Logger → Login und Wartende laufen weiter", async () => {
    const h = engineHarness(s01());
    const port = { check: async () => ({ ok: true as const, value: { kind: "UNKNOWN" as const } }),
      silentLogin: async () => ({ ok: true as const, value: { kind: "LOGGED_IN" as const, baseUrl: "http://127.0.0.1/kdcs/i/s1/", since: h.clock.now() } }) };
    const session = new SessionManager(port, h.sink, { log: () => { throw new Error("Logger kaputt"); } });
    const result = await Promise.race([session.ensure("job-1", OPEN, ANY_TIME), new Promise((resolve) => setTimeout(() => resolve("hängt"), 1000))]);
    expect(result).toEqual({ ok: true, value: "http://127.0.0.1/kdcs/i/s1/" });
  });
});

/** D-272: Session-Wechsel während eines fremden Schutzfensters nur über den sichtbaren Login (Nutzeraktion, Grund `user-visible`). */
function userRelogin(session: Harness["session"], job: string): ReturnType<Harness["session"]["ensure"]> {
  session.reportExpired(session.epoch);
  return session.ensure(job, OPEN, ANY_TIME, { reason: "user-visible" });
}
