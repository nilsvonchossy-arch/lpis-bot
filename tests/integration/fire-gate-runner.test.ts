import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import type { JobClock, JobSpec } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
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
          loadAndScan: async (url) => {
            // FINAL_SYNC-Reload (45 s vor der Öffnung) hängt, bis der Wartepunkt die anderen freigegeben hat.
            if (h.clock.time >= opensAt - 50 && h.clock.time < opensAt) await gateReleased;
            const result = await real.loadAndScan(url);
            if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
            return result;
          },
          scan: () => real.scan(),
          clickAndWait: (target) => real.clickAndWait(target),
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
