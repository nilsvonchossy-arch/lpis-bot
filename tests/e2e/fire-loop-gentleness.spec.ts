import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import type { PageAdapter } from "../../src/core/ports.js";
import { boundGate } from "../gemeinsam/gate.js";

/**
 * B3/B4 (PR-02) gegen den Server-Zähler des Fake-LPIS: echte Feuer-Schleife, echter Adapter, echter Loopback.
 * AC-08: höchstens 15 Seitenaufrufe je Auftrag in den ersten 10 s, nie zwei Requests gleichzeitig; S12: kein
 * Zusatz-Reload während der Warteseite. Nur mit ENGINE_PROBE=1 (dauert ~1 min).
 */
test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
test.setTimeout(5 * 60 * 1000);

async function run(scenario: Parameters<typeof startFakeLpis>[0], groups: string[], waitlist: "none" | "firstChoice") {
  const fake = await startFakeLpis(scenario);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-g", "x-fake-tab": "tab-g" } });
    const page = await context.newPage();
    await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
    const course = `${page.url()}DLVO?SPP=900001`;
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const fireAt = fake.opensAtMs / 1000 + 0.02;
    const report = await runFireLoop({ target: { url: course, epoch: 0 }, groups, fireAt, waitlist }, boundGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock, { fireAt }).gate, clock);
    return { report, requests: fake.getRequests(), gentleness: fake.getGentleness() };
  } finally {
    await browser.close();
    await fake.close();
  }
}

test("B3: volle Gruppen ohne Warteliste → Server zählt ≤ 15 Seitenaufrufe in 10 s, nie parallel", async () => {
  const base = loadScenario("S01");
  const planPoints = base.planPoints.map((point) => ({
    ...point, groups: point.groups.map((group) => ({ ...group, free: 0, fillCurve: [], waitlist: false })),
  }));
  const { report, requests, gentleness } = await run(
    { scenario: { ...base, planPoints, opensInSec: 3, openingAlignment: "exact" } }, ["9001", "9002"], "none");
  const courseLoads = requests.filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") &&
    entry.relativeToOpeningMs >= 0 && entry.relativeToOpeningMs < 10_000);
  console.log(JSON.stringify({ result: report.result, loads: report.loads, firstTen: courseLoads.length, gentleness }));
  expect(courseLoads.length).toBeLessThanOrEqual(15);
  expect(gentleness.every((entry) => entry.passed)).toBe(true);
  expect(requests.filter((entry) => entry.method === "POST")).toHaveLength(0);
});

test("B4/S12: Warteseite 20 s → genau ein Kurs-GET bis Sekunde 20, danach angemeldet", async () => {
  const { report, requests, gentleness } = await run(
    { scenario: { ...loadScenario("S12"), opensInSec: 3, openingAlignment: "exact" } }, ["9001", "9002"], "firstChoice");
  const beforeTwenty = requests.filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") &&
    entry.relativeToOpeningMs >= 0 && entry.relativeToOpeningMs < 20_000);
  console.log(JSON.stringify({ result: report.result, loads: report.loads, clicks: report.clicks, beforeTwenty: beforeTwenty.length, gentleness }));
  expect(beforeTwenty).toHaveLength(1);
  expect(report.result.kind).toBe("REGISTERED");
  expect(gentleness.every((entry) => entry.passed)).toBe(true);
});

test("D-043: Dauer-Navigation (jeder Klick trifft ein neues Dokument) → Server zählt ≤ 15 in 10 s, 0 POST, nie parallel", async () => {
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S01"), opensInSec: 3, openingAlignment: "exact" } });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-s", "x-fake-tab": "tab-s" } });
    const page = await context.newPage();
    await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
    const course = `${page.url()}DLVO?SPP=900001`;
    // Eigenständige Navigation am Adapter vorbei: Playwright beantwortet sie lokal, der Fake-LPIS sieht sie nie.
    let html = "";
    await page.route("**/zz-stale-*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
    const real = new PlaywrightPageAdapter(page, undefined, "fake");
    let navigations = 0;
    const adapter: PageAdapter = {
      loadAndScan: (url, admit) => real.loadAndScan(url, admit),
      scan: () => real.scan(),
      async clickAndWait(target, admit) {
        html = await page.content();
        navigations += 1;
        await page.goto(`${page.url().replace(/DLVO.*$/, "")}zz-stale-${navigations}`, { waitUntil: "domcontentloaded" });
        return real.clickAndWait(target, admit);
      },
    };
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const fireAt = fake.opensAtMs / 1000 + 0.02;
    const report = await runFireLoop({ target: { url: course, epoch: 0 }, groups: ["9001", "9002"], fireAt, waitlist: "firstChoice" }, boundGate(adapter, clock, { fireAt }).gate, clock);
    const requests = fake.getRequests();
    const gentleness = fake.getGentleness();
    const firstTen = requests.filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") &&
      entry.relativeToOpeningMs >= 0 && entry.relativeToOpeningMs < 10_000);
    const courseGets = requests.filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") && entry.relativeToOpeningMs >= 0);
    console.log(JSON.stringify({ result: report.result, loads: report.loads, clicks: report.clicks, navigations, firstTen: firstTen.length,
      courseGets: courseGets.length, lastMs: Math.max(...courseGets.map((entry) => entry.relativeToOpeningMs)), gentleness }));
    expect(report).toMatchObject({ result: { kind: "GAVE_UP" }, clicks: 0 });
    // L3.1: Absenden zählt ins Gate-Budget; ist es im Fenster erschöpft, wird ein Klickversuch gar nicht erst gemacht.
    expect(navigations).toBeLessThanOrEqual(report.loads);
    expect(firstTen.length).toBeLessThanOrEqual(15);
    expect(requests.filter((entry) => entry.method === "POST")).toHaveLength(0);
    expect(requests.some((entry) => entry.path.includes("zz-stale"))).toBe(false);
    expect(gentleness.every((entry) => entry.passed && entry.maxConcurrentRequests <= 1)).toBe(true);
    expect(Math.max(...courseGets.map((entry) => entry.relativeToOpeningMs))).toBeLessThan(120_000);
  } finally {
    await browser.close();
    await fake.close();
  }
});
