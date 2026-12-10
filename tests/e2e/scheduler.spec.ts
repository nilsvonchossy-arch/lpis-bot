import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { PageAdapter, SessionPort, TimeTransport } from "../../src/core/ports.js";

import { appendFileSync } from "node:fs";
import type { Logger } from "../../src/core/ports.js";

/**
 * AC-10 (LB-40b, D-109, PR-12 A1, D-130): S18 mit N Aufträgen derselben Öffnung im echten Chromium, je Auftrag ein Tab.
 * N = 5 ist die Vertragsabnahme (D-130), N = 10 das Ziel (D-110), wählbar über S18_JOBS. Gemessen
 * wird am Auslösepunkt der Engine: Zeitpunkt, zu dem das RequestGate nach der Freigabe des Wartepunkts den ersten
 * Kurs-Load an den Adapter übergibt (performance.now, gleiche Uhr wie die Engine). Die Server-Ankunft zählt nur noch für
 * Anzahl und „nie vor der Öffnung“ (Testkorrektur 2b). Nur mit ENGINE_PROBE=1.
 */
test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
test.setTimeout(6 * 60 * 1000);

/** AC-10, fester Sollwert (nie aus der Konfiguration). */
const acFireSpreadMs = 10;
/** D-130: 5 = Abnahme (Standard), 10 = Ziel. */
const jobCount = Number(process.env.S18_JOBS ?? 5);
const out = process.env.S18_OUT;

function scenarioFor(count: number) {
  const base = loadScenario("S18");
  const planPoints = Array.from({ length: count }, (_, index) => ({
    sppId: `9000${String(index + 1).padStart(2, "0")}`, type: "PI", name: `Synthetischer Planpunkt ${index + 1}`,
    groups: [{ lv: `90${String(index + 1).padStart(2, "0")}`, capacity: 25, free: 25, fillCurve: [], waitlist: true }],
  }));
  return { ...base, planPoints, app: { ...base.app, jobPlanPoints: planPoints.map((point) => point.sppId) } } as typeof base;
}

test(`S18: ${jobCount} Tabs derselben Öffnung → Dispatch-Staffel am Auslösepunkt ≤ 10 ms, kein Makrotask zwischen Freigabe und Dispatch, alle REGISTERED`, async () => {
  const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
  const scenario = scenarioFor(jobCount);
  const fake = await startFakeLpis({ scenario: { ...scenario, latency } });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const sessionPort: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      async silentLogin() {
        const response = await fetch(`${fake.baseUrl}/lpis`, { redirect: "follow" });
        const base = sessionBaseOf(response.url);
        return base ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: clock.now() } } : { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      },
    };
    const transport: TimeTransport = {
      async measureHttpDate(target, limit) {
        const t0 = clock.now();
        const response = await fetch(probeUrl(target), { method: target.method });
        const t1 = clock.now();
        const date = response.headers.get("date");
        return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
      },
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    // Freigabe des Wartepunkts und ein Makrotask-Marker direkt danach: Alle Dispatches müssen vor dem Marker liegen.
    let releasedAt: number | null = null;
    let nextMacrotaskAt: number | null = null;
    const events: string[] = [];
    const logger: Logger = {
      log: (event) => {
        events.push(event);
        if (event === "fire.gate-released" && releasedAt === null) {
          releasedAt = performance.now();
          setImmediate(() => { nextMacrotaskAt = performance.now(); });
        }
      },
    };
    const dispatch = new Map<string, number>();
    /** Synchroner Anteil des Adapteraufrufs (bis goto den Auftrag an Playwright übergeben hat), je Auftrag in ms. */
    const syncCost = new Map<string, number>();
    const tabs = new Map<string, PageAdapter>();
    const ids = Array.from({ length: jobCount }, (_, index) => `job-${index + 1}`);
    for (const id of ids) {
      const page = await context.newPage();
      await page.setExtraHTTPHeaders({ "x-fake-job": id, "x-fake-tab": `tab-${id}` });
      const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
      tabs.set(id, {
        loadAndScan: (url, admit) => {
          const first = releasedAt !== null && !dispatch.has(id);
          const start = performance.now();
          if (first) dispatch.set(id, start);
          const pending = adapter.loadAndScan(url, admit);
          if (first) syncCost.set(id, performance.now() - start);
          return pending;
        },
        scan: () => adapter.scan(),
        clickAndWait: (target, admit) => adapter.clickAndWait(target, admit),
        takeSelfNavigations: () => adapter.takeSelfNavigations(),
      });
    }
    const plan = new Scheduler({
      clock, session: new SessionManager(sessionPort), clockService: new ClockService(clock, transport, clockProbeFor(`${fake.baseUrl}/`)), logger,
      createPage: (id) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`kein Tab für ${id}`);
        return tab;
      },
    });
    for (const [index, id] of ids.entries()) {
      plan.add({ id, sppId: scenario.planPoints?.[index]?.sppId ?? "", groups: [scenario.planPoints?.[index]?.groups[0]?.lv ?? ""], waitlist: "firstChoice", arrivalOffset: 0.02 }); // D-348 Punkt 6: ausdrücklich +20 ms
    }
    const results = await plan.run().all;
    const times = ids.map((id) => dispatch.get(id) ?? Number.NaN);
    const spreadMs = Math.max(...times) - Math.min(...times);
    const order = [...dispatch.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    const near = fake.getRequests().filter((entry) => entry.path.includes("DLVO") && Math.abs(entry.relativeToOpeningMs) < 5000);
    const gentleness = fake.getGentleness();
    const line = {
      phases: [...results.values()].map((report) => report.state.phase),
      spreadMs: Math.round(spreadMs * 100) / 100,
      afterReleaseMs: times.map((time) => Math.round((time - (releasedAt ?? 0)) * 100) / 100),
      macrotaskAfterReleaseMs: nextMacrotaskAt === null ? null : Math.round(((nextMacrotaskAt as number) - (releasedAt ?? 0)) * 100) / 100,
      syncMs: ids.map((id) => Math.round((syncCost.get(id) ?? Number.NaN) * 100) / 100),
      order, lateJoins: events.filter((event) => event === "fire.late-join").length,
      gatesReleased: events.filter((event) => event === "fire.gate-released").length,
      firstGetRelMs: near.filter((entry) => entry.method === "GET").map((entry) => Math.round(entry.relativeToOpeningMs * 10) / 10),
    };
    console.log(JSON.stringify(line));
    if (out) appendFileSync(out, `${JSON.stringify(line)}\n`);
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(jobCount).fill("REGISTERED"));
    // Ein gemeinsamer Wartepunkt, niemand verspätet, Freigabe in der Reihenfolge von add.
    expect(line.gatesReleased).toBe(1);
    expect(line.lateJoins).toBe(0);
    expect(order).toEqual(ids);
    expect(times.every(Number.isFinite)).toBe(true);
    // Kein Timer/Makrotask zwischen Freigabe und Dispatch: alle Dispatches vor dem ersten Makrotask nach der Freigabe.
    expect(nextMacrotaskAt).not.toBeNull();
    expect(Math.max(...times)).toBeLessThanOrEqual(nextMacrotaskAt ?? 0);
    expect(spreadMs).toBeLessThanOrEqual(acFireSpreadMs);
    // Nie vor der Öffnung: kein Kurs-Request um die Öffnung herum kommt vor ihr an; Anzahl 10 GET + 10 POST.
    expect(near.every((entry) => entry.relativeToOpeningMs >= 0)).toBe(true);
    expect(near.filter((entry) => entry.method === "GET")).toHaveLength(jobCount);
    expect(fake.getRequests().filter((entry) => entry.method === "POST" && entry.path.includes("DLVO"))).toHaveLength(jobCount);
    expect(gentleness.every((entry) => entry.passed && entry.maxConcurrentRequests <= 1 && entry.jobPageLoadsFirst10s <= 15)).toBe(true);
  } finally {
    await browser.close();
    await fake.close();
  }
});
