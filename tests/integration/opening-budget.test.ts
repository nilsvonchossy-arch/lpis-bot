import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { runJob, type JobClock, type JobSpec } from "../../src/core/engine/job-runner.js";
import type { Logger, PageAdapter } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";

/** LB-40b GP4: Vorbereitungs-Loads, die schon in das Öffnungsfenster fallen (LB-INT3 §3), zählen gegen das Budget. */
const acLoadLimit = 15;
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };

function setup(id: string) {
  const h = engineHarness({ ...loadScenario(id), latency } as MatrixScenario);
  let measures = 0;
  // FINAL_SYNC-Uhrmessung dauert rund 53 s (länger als finalSyncBefore 45 s): der letzte Reload fällt etwa 7 s in die
  // Öffnung, also noch ins 10-s-Fenster (LB-INT3 §3).
  const clockService: JobClock = {
    measure: async () => {
      const sync = await h.clockService.measure();
      measures += 1;
      if (measures === 2) h.clock.advance(47);
      return sync;
    },
    current: () => h.clockService.current(),
    fireAt: (opensAt, sync, url) => h.clockService.fireAt(opensAt, sync, url),
    waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
  };
  let maxInWindow = 0;
  const logger: Logger = {
    log: (event, fields) => {
      h.logger.log(event);
      if (event === "gate.navigate" && typeof fields?.inWindow === "number") maxInWindow = Math.max(maxInWindow, fields.inWindow);
    },
  };
  let opensAt = Number.POSITIVE_INFINITY;
  let crashed = 0;
  // Der verspätete FINAL_SYNC-Reload stürzt einmal ab; das Gate lädt im neuen Tab nach (Ersatz-Load).
  const page: PageAdapter = {
    loadAndScan: async (url) => {
      // Der Request erreicht den Server, danach stürzt der Tab ab (der Server zählt ihn, das Gate auch).
      let crashing = crashed === 0 && h.clock.time >= opensAt;
      const result = await h.page.loadAndScan(url);
      if (crashing) {
        crashing = false;
        crashed += 1;
        return { ok: false, error: { code: "crashed" } };
      }
      if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
      return result;
    },
    scan: () => h.page.scan(),
    clickAndWait: (target) => h.page.clickAndWait(target),
  };
  const run = () => runJob(spec, {
    clock: h.clock, page, session: h.session, clockService, sink: h.sink, logger, recreatePage: () => h.newPage("job-1"),
  });
  const serverInWindow = () => h.fake.getRequests().filter((entry) =>
    entry.path.includes("DLVO") && entry.jobId === "job-1" && entry.relativeToOpeningMs >= 0 && entry.relativeToOpeningMs < 10_000).length;
  return { h, run, serverInWindow, maxInWindow: () => maxInWindow, crashed: () => crashed };
}

describe("GP4: Öffnungsbudget für Vorbereitungs-Loads (LB-40b)", () => {
  test("S01: verspäteter FINAL_SYNC mit Absturz und Ersatz-Load → Server-Zähler im 10-s-Fenster = Summe der Gate-Zähler ≤ 15", async () => {
    const env = setup("S01");
    const report = await env.run();
    expect(env.crashed()).toBe(1);
    expect(env.h.events).toContain("gate.window-counted-early");
    expect(report.state.phase).toBe("REGISTERED");
    expect(env.serverInWindow()).toBe(env.maxInWindow());
    expect(env.serverInWindow()).toBeLessThanOrEqual(acLoadLimit);
  });
});
