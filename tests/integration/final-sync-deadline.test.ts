import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { clockConfig, engineConfig } from "../../src/core/config.js";
import type { JobClock, JobSpec, JobTimeline } from "../../src/core/engine/job-runner.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { OperationLimit, NavigationAdmission, PageAdapter, Result } from "../../src/core/ports.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";

/**
 * LB-40c-A-N4-FS (OR-FS §3/§4, D-192): FINAL_SYNC pünktlich. finalSyncBefore 75 s, harte Frist für den FINAL_SYNC-Reload
 * bei Z.start − tabReplaceReserve als Aufrufer-Frist des Adapters. Langsame Ladezeiten simuliert eine Tab-Hülle, die wie
 * der echte Adapter (OR-40d) nach dem Budget abbricht: gestartet und gebucht, Ergebnis `timeout/domcontentloaded`.
 */
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const scenario = (): MatrixScenario => ({ ...loadScenario("S18"), opensInSec: 900, latency });
// D-348 Punkt 6 / D-349: Ankunft ausdrücklich +20 ms (AC-06, Klassifikation Vorbereitung/Feuer nach Zeit), nicht der Standard −2 s.
const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", arrivalOffset: clockConfig.arrivalOffsetMax };
type Harness = ReturnType<typeof engineHarness>;

interface Load { readonly startedAt: number; readonly budget: number; readonly latency: number; readonly aborted: boolean }

/** Tab-Hülle: Ladezeit je Start (Engine-Uhr), Abbruch nach dem Budget der Aufrufer-Frist bzw. navTimeout. */
function slowPage(h: Harness, inner: PageAdapter, latencyFor: (startedAt: number) => number, loads: Load[]): PageAdapter {
  return new Proxy(inner, {
    get(target, property) {
      if (property === "loadAndScan") {
        return async (url: string, admit: NavigationAdmission, limit: OperationLimit): Promise<Result<PageSnapshot>> => {
          let startedAt: number | null = null;
          const result = await target.loadAndScan(url, () => {
            const admitted = admit();
            if (!admitted.ok) return admitted;
            return { ok: true, value: { start: () => { startedAt = h.clock.time; admitted.value.start(); } } };
          }, limit);
          if (startedAt === null) return result;
          const budget = Math.min(engineConfig.navTimeout, (limit?.budgetMs ?? Number.POSITIVE_INFINITY) / 1000);
          const wanted = latencyFor(startedAt);
          const aborted = wanted > budget;
          h.clock.time = Math.max(h.clock.time, startedAt + (aborted ? budget : wanted));
          loads.push({ startedAt, budget, latency: wanted, aborted });
          return aborted ? { ok: false, error: { code: "timeout", details: "domcontentloaded" } } : result;
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Uhrdienst, dessen FINAL_SYNC-Messung ihr Budget ganz ausschöpft. */
function exhaustingClock(h: Harness, exhaust: boolean): JobClock {
  return {
    measure: async (deadline, signal) => {
      const measured = await h.clockService.measure(deadline, signal);
      // Nur die befristete FINAL_SYNC-Messung (Restbudget ≤ 12 s); seit LB-40c-A-N5 hat auch die erste Messung eine Frist (Z.start).
      if (exhaust && Number.isFinite(deadline.at) && deadline.at - h.clock.time <= engineConfig.finalSyncMeasureBudgetMs / 1000 + 0.5) {
        h.clock.time = Math.max(h.clock.time, deadline.at);
      }
      return measured;
    },
    current: (deadline, signal) => h.clockService.current(deadline, signal),
    fireAt: (opensAt, sync, fireUrl, arrivalOffset) => h.clockService.fireAt(opensAt, sync, fireUrl, arrivalOffset),
    waitPrecisely: (deadline) => h.clockService.waitPrecisely(deadline),
    get latest() { return h.clockService.latest; },
  };
}

async function runOnce(options: {
  readonly latencyFor: (startedAt: number, opensAt: number) => number;
  readonly exhaustMeasure?: boolean;
  readonly timeline?: JobTimeline;
  readonly onEvent?: (h: Harness, event: string) => void;
}) {
  const h = engineHarness(scenario());
  const opensAt = h.fake.opensAtMs / 1000;
  const loads: Load[] = [];
  const events: { event: string; at: number; fields: Readonly<Record<string, unknown>> }[] = [];
  const scheduler = new Scheduler({
    clock: h.clock, session: h.session, clockService: exhaustingClock(h, options.exhaustMeasure ?? false), sink: h.sink,
    logger: { log: (event, fields) => { h.logger.log(event, fields); events.push({ event, at: h.clock.time, fields: fields ?? {} }); options.onEvent?.(h, event); } },
    createPage: (id) => slowPage(h, h.newPage(id), (at) => options.latencyFor(at, opensAt), loads),
    ...(options.timeline ? { timeline: options.timeline } : {}),
  });
  expect(scheduler.add(spec).ok).toBe(true);
  const report = await scheduler.run().each.get("job-1")!;
  const requests = h.fake.getRequests().filter((entry) => entry.jobId === "job-1" && entry.path.includes("DLVO"));
  const firstFire = requests.find((entry) => entry.relativeToOpeningMs >= -100);
  const post = requests.find((entry) => entry.method === "POST");
  const zoneStartMs = -engineConfig.openingUncertainty * 1000;
  // Vorbereitungs-Loads, die ab Z.start starten (verboten): Ankunft in [Z.start, Anker − 100 ms).
  const prepInZone = requests.filter((entry) => entry.relativeToOpeningMs >= zoneStartMs && entry.relativeToOpeningMs < -100);
  const codes = h.notices.flatMap((notice) => (notice.kind === "notify" && notice.jobId === "job-1" ? [notice.code] : []));
  return { h, report, loads, events, requests, firstFire, post, prepInZone, codes, opensAt };
}

const finalSyncAt = (opensAt: number) => opensAt - engineConfig.finalSyncBefore;
const isFinalSyncReload = (at: number, opensAt: number) => at >= finalSyncAt(opensAt) - 1 && at < opensAt - engineConfig.openingUncertainty;

describe("LB-40c-A-N4-FS: FINAL_SYNC pünktlich (OR-FS §4)", () => {
  test("F1: Ladezeit 35 s, Messung schöpft 12 s aus → FINAL_SYNC-Reload endet vor Z.start, erster Fire-Load am Anker, POST ≤ +60 ms", async () => {
    const run = await runOnce({ latencyFor: (at, opensAt) => (at < opensAt - 1 ? 35 : 0), exhaustMeasure: true });
    const reload = run.loads.find((load) => isFinalSyncReload(load.startedAt, run.opensAt));
    expect(reload).toBeDefined();
    expect(reload!.aborted).toBe(false);
    expect(reload!.startedAt + reload!.latency).toBeLessThan(run.opensAt - engineConfig.openingUncertainty);
    expect(run.codes).not.toContain("job.final-sync-unchecked");
    expect(run.prepInZone).toEqual([]);
    expect(run.firstFire!.relativeToOpeningMs).toBeLessThanOrEqual(60);
    expect(run.post!.relativeToOpeningMs).toBeLessThanOrEqual(60);
    expect(run.report.state.phase).toBe("REGISTERED");
  });

  test("F2: Reload hängt (Antwort nach 60 s) → Abbruch bei Z.start − 2 s, laut ungeprüft, gezählt, erster Fire-Load pünktlich", async () => {
    let reloadStart = Number.NaN;
    const run = await runOnce({
      latencyFor: (at, opensAt) => {
        if (isFinalSyncReload(at, opensAt) && Number.isNaN(reloadStart)) {
          reloadStart = at;
          return 60;
        }
        return 0;
      },
      exhaustMeasure: true,
    });
    const reload = run.loads.find((load) => load.startedAt === reloadStart);
    const deadline = run.opensAt - engineConfig.openingUncertainty - engineConfig.tabReplaceReserve;
    expect(reload).toMatchObject({ aborted: true });
    // Budget = Restzeit bis zur Frist (Messung 12 s ab FINAL_SYNC), also kleiner als navTimeout.
    expect(reload!.startedAt + reload!.budget).toBeCloseTo(deadline, 1);
    expect(reload!.budget).toBeLessThan(engineConfig.navTimeout);
    expect(run.codes).toContain("job.final-sync-unchecked");
    expect(run.events.find(({ event }) => event === "job.final-sync-unchecked")?.fields).toMatchObject({ result: "timeout/domcontentloaded" });
    // Der Server hat den abgebrochenen Reload gesehen (gestartet und gebucht).
    expect(run.requests.filter((entry) => entry.relativeToOpeningMs < 0 && entry.relativeToOpeningMs >= (reloadStart - run.opensAt) * 1000 - 50)).toHaveLength(1);
    expect(run.prepInZone).toEqual([]);
    expect(run.firstFire!.relativeToOpeningMs).toBeLessThanOrEqual(60);
    expect(run.post!.relativeToOpeningMs).toBeLessThanOrEqual(60);
    expect(run.report.state.phase).toBe("REGISTERED");
  });

  test("F3: Session-Erneuerung dauert über die Frist → kein Reload gestartet, laut, kein Load ab Z.start bis zum Anker", async () => {
    let renewedAt = Number.NaN;
    let requestsAtRenew = -1;
    const run = await runOnce({
      latencyFor: () => 0,
      timeline: {
        preflightBefore: engineConfig.preflightBefore, keepaliveEvery: engineConfig.keepaliveEvery,
        finalSyncBefore: engineConfig.finalSyncBefore, earlyRenewLead: 0, sessionTtl: engineConfig.sessionRenewMargin + 1,
      },
      onEvent: (h, event) => {
        if (event === "job.session-renew" && Number.isNaN(renewedAt)) {
          renewedAt = h.clock.time;
          requestsAtRenew = h.fake.getRequests().filter((entry) => entry.jobId === "job-1" && entry.path.includes("DLVO")).length;
          // Die Erneuerung (Login) dauert bis kurz vor die Öffnung, also über die Frist Z.start − 2 s.
          h.clock.time = h.fake.opensAtMs / 1000 - 1.5;
        }
      },
    });
    expect(Number.isNaN(renewedAt)).toBe(false);
    expect(run.codes).toContain("job.final-sync-unchecked");
    expect(run.events.find(({ event }) => event === "job.final-sync-unchecked")?.fields).toMatchObject({ result: "not-started" });
    const afterRenew = run.requests.slice(requestsAtRenew);
    expect(afterRenew.filter((entry) => entry.relativeToOpeningMs < -100)).toEqual([]);
    expect(run.prepInZone).toEqual([]);
    expect(run.report.phases).toContain("FIRING");
  });

  test("F4: Ladezeiten zufällig 15–35 s über alle Vorbereitungs-Loads (120 Läufe) → erster Fire-Load ≤ Anker + 60 ms, kein Vorbereitungs-Load ab Z.start", async () => {
    let seed = 2026;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const failures: string[] = [];
    for (let index = 0; index < 120; index++) {
      const exhaust = random() < 0.5;
      const run = await runOnce({ latencyFor: (at, opensAt) => (at < opensAt - 1 ? 15 + random() * 20 : 0), exhaustMeasure: exhaust });
      const first = run.firstFire?.relativeToOpeningMs ?? Number.POSITIVE_INFINITY;
      if (run.prepInZone.length > 0 || first > 60) {
        failures.push(`Lauf ${index} (Messung voll: ${exhaust}): erster Fire-Load ${first.toFixed(1)} ms, Prep in Z: ${run.prepInZone.map((entry) => Math.round(entry.relativeToOpeningMs)).join(",")}`);
      }
    }
    expect(failures).toEqual([]);
  }, 600_000);
});
