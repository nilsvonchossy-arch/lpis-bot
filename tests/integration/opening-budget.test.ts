import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { engineConfig } from "../../src/core/config.js";
import { runJob, type JobClock, type JobSpec } from "../../src/core/engine/job-runner.js";
import { deadlineAt, type Logger, type PageAdapter } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/**
 * D-128 (T2, ersetzt LB-40b GP4): Kehrt die FINAL_SYNC-Uhrmessung erst nach dem Anker zurück (LB-INT3 §3), startet der
 * Vorbereitungs-Load nicht mehr; der erste Fire-Load ersetzt ihn. Ein Absturz mit Ersatz-Load wird am tatsächlichen
 * Start gebucht: Server-Zähler im 10-s-Fenster = Gate-Zähler ≤ 15.
 */
const acLoadLimit = 15;
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice" };

function setup(id: string, delay: number) {
  const h = engineHarness({ ...loadScenario(id), latency } as MatrixScenario);
  let measures = 0;
  // FINAL_SYNC-Uhrmessung dauert länger als finalSyncBefore: der letzte Reload fiele etwa 7 bzw. 15 s in die Öffnung
  // (LB-INT3 §3). Die Verzögerung folgt dem Standardwert (OR-FS: 75 s statt 45 s, Testpflege LB-40c-A-N4-FS).
  const clockService: JobClock = {
    measure: async () => {
      const sync = await h.clockService.measure(openDeadline);
      measures += 1;
      if (measures === 2) {
        h.clock.advance(delay);
        measuredAt = h.clock.time;
      }
      return sync;
    },
    current: () => h.clockService.current(openDeadline),
    fireAt: (opensAt, sync, url, arrivalOffset) => h.clockService.fireAt(opensAt, sync, url, arrivalOffset),
    waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
  };
  let maxInWindow = 0;
  const navigations: number[] = [];
  let measuredAt = Number.NaN;
  const logger: Logger = {
    log: (event, fields) => {
      h.logger.log(event);
      if (event === "gate.navigate" && typeof fields?.inWindow === "number") maxInWindow = Math.max(maxInWindow, fields.inWindow);
      if (event === "gate.navigate") navigations.push(h.clock.time);
    },
  };
  let opensAt = Number.POSITIVE_INFINITY;
  let crashed = 0;
  // Der verspätete FINAL_SYNC-Reload stürzt einmal ab; das Gate lädt im neuen Tab nach (Ersatz-Load).
  const page: PageAdapter = {
    loadAndScan: async (url, admit) => {
      // Der Request erreicht den Server, danach stürzt der Tab ab (der Server zählt ihn, das Gate auch).
      let crashing = crashed === 0 && h.clock.time >= opensAt;
      const result = await h.page.loadAndScan(url, admit);
      if (crashing) {
        crashing = false;
        crashed += 1;
        return { ok: false, error: { code: "crashed" } };
      }
      if (result.ok && result.value.kind === "GROUPS" && result.value.opensAt !== null) opensAt = result.value.opensAt;
      return result;
    },
    scan: () => h.page.scan(),
    clickAndWait: (target, admit) => h.page.clickAndWait(target, admit),
  };
  const run = () => runJob(spec, {
    clock: h.clock, page, session: h.session, clockService, sink: h.sink, logger, recreatePage: () => h.newPage("job-1"),
  });
  const serverIn = (fromMs: number, toMs: number) => h.fake.getRequests().filter((entry) =>
    entry.path.includes("DLVO") && entry.jobId === "job-1" && entry.relativeToOpeningMs >= fromMs && entry.relativeToOpeningMs < toMs).length;
  const serverInWindow = () => serverIn(0, 10_000);
  // LB-51: Das Gate zählt im Zählfenster Z = [E − ε, E + ε + 10 s) (Fake-Uhr = Engine-Uhr, E = Öffnung).
  const epsilonMs = engineConfig.openingUncertainty * 1000;
  const serverInCountWindow = () => serverIn(-epsilonMs, 10_000 + epsilonMs);
  return {
    h, run, serverInWindow, serverInCountWindow, maxInWindow: () => maxInWindow, crashed: () => crashed,
    navigations: () => navigations, measuredAt: () => measuredAt,
  };
}

describe("T2 (D-128): FINAL_SYNC-Uhrmessung kehrt erst nach dem Anker zurück", () => {
  test.each([
    ["im Fenster (≈ 7 s nach der Öffnung)", engineConfig.finalSyncBefore + 7],
    ["nach dem Fensterende (≈ 15 s nach der Öffnung)", engineConfig.finalSyncBefore + 15],
  ])("%s → kein FINAL_SYNC-Load, erster Fire-Load ersetzt ihn; Absturz + Ersatz-Load: Server = Gate ≤ 15", async (_name, delay) => {
    const env = setup("S01", delay);
    const report = await env.run();
    // OR-FS §3.2: Messung über die Frist → kein Reload gestartet, laut (`job.final-sync-unchecked`).
    expect(env.h.events).toContain("job.final-sync-unchecked");
    // Die erste Navigation nach der Messung ist der Fire-Load (Absturz) und sofort danach der Ersatz-Load; davor keine.
    expect(env.navigations().filter((at) => at >= env.measuredAt()).length).toBeGreaterThanOrEqual(2);
    expect(env.crashed()).toBe(1);
    expect(report.state.phase).toBe("REGISTERED");
    // LB-51: Server-Zähler in Z = Gate-Zähler (Historie in Z); [A, A + 10 s) ⊆ Z, also auch dort ≤ 15.
    expect(env.serverInCountWindow()).toBe(env.maxInWindow());
    expect(env.serverInWindow()).toBeLessThanOrEqual(acLoadLimit);
  });
});
