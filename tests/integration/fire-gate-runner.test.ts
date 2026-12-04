import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import type { FireGateHandle } from "../../src/core/engine/fire-gate.js";
import { runJob, type JobClock, type JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import type { Logger, PageAdapter } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";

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
    expect(h.events).toContain("fire.stopped-before-release");
  });

  test("A3: Session-Verlust zwischen Beitritt und Freigabe → kein Request mit der alten Session, laut über die Erholung, danach Ergebnis", async () => {
    const h = engineHarness(s18());
    let oldBase: string | null = null;
    const scheduler = plan(h, {
      onEvent: (event) => {
        if (event === "fire.gate-closed" && oldBase === null) {
          oldBase = h.session.current.baseUrl;
          h.session.reportExpired();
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
            const result = await real.loadAndScan(url, admit);
            if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
            return result;
          },
          scan: () => real.scan(),
          clickAndWait: (target, admit) => real.clickAndWait(target, admit),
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
      measure: () => h.clockService.measure(),
      current: () => h.clockService.current(),
      fireAt: (opensAt, sync, url) => h.clockService.fireAt(opensAt, sync, url),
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
        while (brake.admit(key)) { /* andere Tabs haben das Session-Limit verbraucht */ }
        h.session.reportExpired();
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
        h.session.reportExpired();
        expect((await h.session.ensure("job-2")).ok).toBe(true);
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
      measure: () => h.clockService.measure(),
      current: () => h.clockService.current(),
      fireAt: (opensAt, sync, url) => h.clockService.fireAt(opensAt, sync, url),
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
        if (event === "gate.window" && typeof fields?.start === "number") windows.push(fields.start);
        if (event === "fire.gate-released") gateReleased();
      },
    };
    const clockService: JobClock = {
      measure: () => h.clockService.measure(),
      current: () => h.clockService.current(),
      // Auftrag 5 schätzt seine Feuerzeit 300 ms später (abweichende Uhrschätzung).
      fireAt: (at, sync, url) => h.clockService.fireAt(at, sync, url) + (url.includes("SPP=900005") ? 0.3 : 0),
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
            const result = await real.loadAndScan(url, admit);
            if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
            return result;
          },
          scan: () => real.scan(),
          clickAndWait: (target, admit) => real.clickAndWait(target, admit),
        };
      },
    });
    for (const spec of jobsFor()) expect(scheduler.add(spec).ok).toBe(true);
    const results = await scheduler.run().all;
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("REGISTERED"));
    expect(windows).toHaveLength(5);
    expect(new Set(windows).size).toBe(1);
    expect(h.events).toContain("fire.anchor-kept");
    expect(h.fake.getGentleness().every((entry) => entry.passed && entry.maxConcurrentRequests <= 1)).toBe(true);
  });
});
