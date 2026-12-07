import { chromium, expect, test, type Browser } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { runScheduledJobs, runZ1, s18Jobs } from "../../src/testhaken/test-hooks.js";
import { evaluateZ1, fakeSessionBase, summarizeS18 } from "../gemeinsam/h6-auswertung.js";
import { probeUrl } from "../../src/core/clock/clock-probe.js";
import type { EngineClock } from "../../src/core/clock/engine-clock.js";
import type { TimeTransport } from "../../src/core/ports.js";

/** Uhr-Stichprobe für den lokalen Lauf (Testcode; in Electron nimmt der Haken `createElectronTimeTransport`). */
const fetchTransport = (clock: EngineClock): TimeTransport => ({
  async measureHttpDate(target, limit) {
    const t0 = clock.now();
    const response = await fetch(probeUrl(target), { method: target.method });
    const t1 = clock.now();
    const date = response.headers.get("date");
    return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
  },
  measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
});

/**
 * UI-3-ANSCHLUSS: Der Läufer der Electron-Testhaken (`src/testhaken/test-hooks.ts`) lokal in echtem Chromium, mit dem
 * Playwright-Adapter statt des Electron-Adapters (Electron nur in CI, P-008). Belegt Z1 (Server = Gate, ≤ 15 im
 * Fenster) und einen S18-Lauf mit derselben Auswertung wie die Electron-Specs. Dauer je Fall ~80 s → nur mit H6_HAKEN=1.
 */
test.skip(!process.env.H6_HAKEN, "Nur mit H6_HAKEN=1 (Echtzeit, je Fall ~80 s)");
test.setTimeout(5 * 60 * 1000);

const openingInSec = 75;

async function tabsIn(browser: Browser) {
  const context = await browser.newContext();
  return {
    context,
    createTab: async (jobId: string) => {
      const page = await context.newPage();
      await page.setExtraHTTPHeaders({ "x-fake-job": jobId, "x-fake-tab": `tab-${jobId}` });
      return new PlaywrightPageAdapter(page, undefined, "fake");
    },
  };
}

test("Läufer Z1: zwei Aufträge, später Anker → evaluateZ1 leer, kein FIRING am Ende", async () => {
  const scenario = { ...loadScenario("S18"), opensInSec: openingInSec };
  const fake = await startFakeLpis({ scenario });
  const browser = await chromium.launch();
  try {
    const { createTab } = await tabsIn(browser);
    const pages = new Map([["job-a", await createTab("job-a")], ["job-b", await createTab("job-b")]]);
    const report = await runZ1({
      base: fake.baseUrl, sessionBase: await fakeSessionBase(fake.baseUrl), transport: fetchTransport, opensAtMs: fake.opensAtMs, serverClockOffsetMs: scenario.serverClockOffsetMs ?? 0,
      createTab: (id) => pages.get(id) as PlaywrightPageAdapter,
    });
    console.log(JSON.stringify(report));
    expect(evaluateZ1(report, fake.getRequests())).toEqual([]);
    expect(report.anchorRelativeToOpeningMs).toBeGreaterThan(0);
    expect(report.jobs.every((job) => job.phase !== "FIRING")).toBe(true);
  } finally {
    await browser.close();
    await fake.close();
  }
});

test("Läufer S18: 5 Aufträge, ein Lauf → alle REGISTERED, Staffel gemessen", async () => {
  const base = loadScenario("S18");
  const jobs = s18Jobs(5);
  const planPoints = jobs.map((job, index) => ({
    sppId: job.sppId, type: "PI", name: `Synthetischer Planpunkt ${index + 1}`,
    groups: [{ lv: job.lv, capacity: 25, free: 25, fillCurve: [], waitlist: true }],
  }));
  const scenario = { ...base, opensInSec: openingInSec, planPoints, app: { ...base.app, jobPlanPoints: jobs.map((job) => job.sppId) } } as typeof base;
  const fake = await startFakeLpis({ scenario });
  const browser = await chromium.launch();
  try {
    const { createTab } = await tabsIn(browser);
    const pages = new Map<string, PlaywrightPageAdapter>();
    for (const job of jobs) pages.set(job.id, await createTab(job.id));
    const run = await runScheduledJobs({ base: fake.baseUrl, sessionBase: await fakeSessionBase(fake.baseUrl), transport: fetchTransport, jobs, createTab: (id) => pages.get(id) as PlaywrightPageAdapter });
    const summary = summarizeS18([{ navigateStartMs: run.navigateStartMs, phases: run.phases }], jobs.length);
    // PR-69 B-1 (A/B): Freigabe − Frist (performance.now(), ms) und Spin, nur Zahlen.
    const releasedMinusOpeningMs = run.marks.releasedMs - run.marks.openingMs;
    console.log(JSON.stringify({ phases: run.phases, summary, releasedMinusOpeningMs, spins: run.spins }));
    expect(run.phases).toEqual(Array(5).fill("REGISTERED"));
    expect(run.navigateStartMs.every(Number.isFinite)).toBe(true);
    // PR-69 B-2: Der Wartepunkt spint genau einmal, und die Weckzeit ist gemessen (Schlüssel Frist − spinLead trifft).
    expect(run.spins).toHaveLength(1);
    expect(run.spins[0]?.measured).toBe(true);
  } finally {
    await browser.close();
    await fake.close();
  }
});

/** Der Vertragsläufer der App (`test-hooks-vertrag.ts`) gegen den Playwright-Adapter: gleiche Erwartungen wie der Vertrag. */
test("Vertragsläufer der App mit dem Playwright-Adapter: alle Fälle wie erwartet", async () => {
  const { runAdapterContract } = await import("../../src/testhaken/test-hooks-vertrag.js");
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const cases = await runAdapterContract({
      createTab: async () => {
        const page = await context.newPage();
        return {
          adapter: new PlaywrightPageAdapter(page, undefined, "fake", { budgetMs: 5_000 }),
          title: () => page.title(),
          close: () => page.close(),
        };
      },
    });
    for (const entry of cases) {
      expect(entry.result, entry.name).toEqual(entry.expected);
      expect(entry.requests, `${entry.name}: Serverzähler`).toBe(entry.expectedRequests);
    }
    expect(cases).toHaveLength(6);
  } finally {
    await browser.close();
  }
});
