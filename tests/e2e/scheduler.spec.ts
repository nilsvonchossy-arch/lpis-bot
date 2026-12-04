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

/**
 * LB-16: Scheduler mit fünf Aufträgen derselben Öffnung (S18) im echten Browser, je Auftrag ein Tab, gegen den
 * Server-Zähler des Fake-LPIS (echter Loopback, ein Prozess). Nur mit ENGINE_PROBE=1.
 */
test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
test.setTimeout(4 * 60 * 1000);

test("S18: fünf Tabs derselben Öffnung → erste Reloads innerhalb 10 ms, alle REGISTERED, Sanftheit je Auftrag", async () => {
  const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S18"), latency } });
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
      async measureHttpDate(target) {
        const t0 = clock.now();
        const response = await fetch(probeUrl(target), { method: target.method });
        const t1 = clock.now();
        const date = response.headers.get("date");
        return date ? { ok: true, value: { t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
      },
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    const tabs = new Map<string, PageAdapter>();
    for (let index = 1; index <= 5; index++) {
      const page = await context.newPage();
      await page.setExtraHTTPHeaders({ "x-fake-job": `job-${index}`, "x-fake-tab": `tab-${index}` });
      tabs.set(`job-${index}`, new PlaywrightPageAdapter(page, undefined, "fake"));
    }
    const plan = new Scheduler({
      clock, session: new SessionManager(sessionPort), clockService: new ClockService(clock, transport, clockProbeFor(`${fake.baseUrl}/`)),
      createPage: (id) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`kein Tab für ${id}`);
        return tab;
      },
    });
    for (let index = 1; index <= 5; index++) {
      plan.add({ id: `job-${index}`, sppId: `90000${index}`, groups: [`900${index}`], waitlist: "firstChoice" });
    }
    const results = await plan.run().all;
    const arrivals = new Map<string, number>();
    for (const entry of fake.getRequests()) {
      if (entry.method === "GET" && entry.path.includes("DLVO") && entry.relativeToOpeningMs >= 0 && entry.jobId && !arrivals.has(entry.jobId)) {
        arrivals.set(entry.jobId, Math.round(entry.relativeToOpeningMs * 10) / 10);
      }
    }
    const gentleness = fake.getGentleness();
    console.log(JSON.stringify({ phases: Object.fromEntries([...results].map(([id, r]) => [id, r.state.phase])), arrivals: Object.fromEntries(arrivals),
      gentleness: gentleness.map((g) => [g.jobId, g.jobPageLoadsFirst10s, g.maxConcurrentRequests, g.passed]) }));
    expect([...results.values()].map((report) => report.state.phase)).toEqual(Array(5).fill("REGISTERED"));
    const times = [...arrivals.values()];
    expect(times).toHaveLength(5);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(10);
    expect(gentleness.every((entry) => entry.passed && entry.maxConcurrentRequests <= 1 && entry.jobPageLoadsFirst10s <= 15)).toBe(true);
    expect(fake.getRequests().filter((entry) => entry.method === "POST" && entry.path.includes("DLVO"))).toHaveLength(5);
  } finally {
    await browser.close();
    await fake.close();
  }
});
