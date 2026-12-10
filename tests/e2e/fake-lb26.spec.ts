import { engineConfig } from "../../src/core/config.js";
import { chromium, expect, test } from "./riegel.js";
import { loadScenario, type Scenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { runJob, type JobTimeline } from "../../src/core/engine/job-runner.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { EngineNotice, SessionPort, TimeTransport } from "../../src/core/ports.js";

/**
 * LB-NL3 (Regel 19, D-061 c/e, D-085): Browser-Gegenprobe der Fake-Änderungen aus LB-26 über echten Loopback.
 * Engine (JobRunner, RequestGate, Playwright-Adapter) gegen den Server-Zähler des Fake-LPIS. Kein Netz außer Loopback.
 */
test.setTimeout(2 * 60 * 1000);

async function run(scenario: Scenario, timeline?: JobTimeline) {
  const fake = await startFakeLpis({ scenario });
  const exact = scenario.openingAlignment === "exact";
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-1", "x-fake-tab": "tab-1" } });
    const page = await context.newPage();
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const notices: EngineNotice[] = [];
    const events: { at: number; event: string; fields?: Readonly<Record<string, string | number | boolean | null>> }[] = [];
    const sink = { report: (notice: EngineNotice) => notices.push(notice) };
    const logger = { log: (event: string, fields?: Readonly<Record<string, string | number | boolean | null>>) => events.push({ at: Date.now(), event, fields }) };
    const sessionPort: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      async silentLogin() {
        const response = await fetch(`${fake.baseUrl}/lpis`, { redirect: "follow" });
        const base = sessionBaseOf(response.url);
        return base
          ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: clock.now() } }
          : { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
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
    const session = new SessionManager(sessionPort, sink);
    const clockService = new ClockService(clock, transport, clockProbeFor(`${fake.baseUrl}/`), [], undefined, sink);
    const report = await runJob(
      // Exakte Öffnung (nicht auf voller Minute): Der Fake zeigt dann „ab hh:mm:ss“, das der Parser laut ablehnt (D-047,
      // LB-35 Z4). Wie in der App kommt der genaue Zeitpunkt deshalb aus dem Auftrag.
      { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", arrivalOffset: 0.02 /* D-348 Punkt 6: ausdrücklich +20 ms */, ...(exact ? { opensAt: exactInstant(fake.opensAtMs / 1000) } : {}) },
      { clock, page: new PlaywrightPageAdapter(page, undefined, "fake"), session, clockService, sink, logger, ...(timeline ? { timeline } : {}) },
    );
    const requests = fake.getRequests().filter((entry) => entry.path.includes("DLVO"));
    return { report, notices, events, requests, gentleness: fake.getGentleness(), opensAtMs: fake.opensAtMs };
  } finally {
    await browser.close();
    await fake.close();
  }
}

test("a) S24: bis-Frist, aktiver Submit in LVA_9001 → genau 1 POST, REGISTERED", async () => {
  const { report, requests, gentleness } = await run(loadScenario("S24"));
  const posts = requests.filter((entry) => entry.method === "POST");
  console.log(JSON.stringify({ phases: report.phases, posts: posts.length, gentleness }));
  expect(report.phases).toEqual(["READY", "PREFLIGHT", "FIRING", "REGISTERED"]);
  expect(posts).toHaveLength(1);
  expect(gentleness.every((entry) => entry.passed && entry.maxConcurrentRequests <= 1)).toBe(true);
});

test("b) S31: nur Aktionslink → früh erkannt, laut abgelehnt (Alarm), 0 POST, 0 GET auf LV=9001", async () => {
  const { report, notices, requests } = await run(loadScenario("S31"));
  console.log(JSON.stringify({ phases: report.phases, phase: report.state.phase, notices: notices.map((n) => `${"level" in n ? n.level : ""}:${"code" in n ? n.code : n.kind}`) }));
  expect(report.state.phase).not.toBe("REGISTERED");
  expect(report.phases).not.toContain("FIRING");
  expect(requests.filter((entry) => entry.method === "POST")).toHaveLength(0);
  expect(requests.filter((entry) => entry.path.includes("LV=9001"))).toHaveLength(0);
  expect(notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm" }));
});

const busyPageSec = 10;
async function runBusyRefresh() {
  const base = loadScenario("S12");
  const scenario: Scenario = {
    ...base, opensInSec: 4, openingAlignment: "exact",
    faults: { ...base.faults, busyPageSec, busyPageRefreshSec: 2 },
  };
  // OR-FS §4 F6 (Testpflege aus PR-30): FINAL_SYNC mit dem Standardwert, Erwartung „≥ 2 BUSY-GETs“ unverändert (Regel 6).
  const { report, events, requests } = await run(scenario, { preflightBefore: 3, keepaliveEvery: 35, finalSyncBefore: engineConfig.finalSyncBefore });
  // Zeitunabhängig über die Reihenfolge der Timeline (Engine- und Server-Uhr laufen hier nicht synchron).
  const gate = events.filter(({ event }) => event.startsWith("gate."));
  const firstSelf = gate.findIndex(({ event }) => event === "gate.self-navigation");
  const busyEnded = gate.findIndex(({ event }) => event === "gate.busy-ended");
  const ownNavigations = gate.filter(({ event }) => event === "gate.navigate").length;
  const selfTotal = Math.max(0, ...gate.filter(({ event }) => event === "gate.self-navigation").map(({ fields }) => Number(fields?.total ?? 0)));
  const busyGets = requests.filter((entry) => entry.method === "GET" && entry.relativeToOpeningMs >= 0 && entry.relativeToOpeningMs < busyPageSec * 1000);
  console.log(JSON.stringify({
    phase: report.state.phase, busyEnded: gate[busyEnded]?.fields?.kind ?? null, ownNavigations, selfTotal,
    busyGets: busyGets.map((entry) => Math.round(entry.relativeToOpeningMs)), requests: requests.length,
  }));
  return { report, gate, firstSelf, busyEnded, ownNavigations, selfTotal, busyGets, requests };
}

test("c) D-061 (e): S12 mit meta refresh 2 s → Selbst-Navigationen in der Timeline, 0 Gate-Loads während BUSY", async () => {
  const { gate, firstSelf, busyEnded, busyGets } = await runBusyRefresh();
  // Die Warteseite wurde getroffen, und der meta refresh lud sie während BUSY mindestens einmal selbst neu.
  expect(busyGets.length).toBeGreaterThanOrEqual(2);
  // Timeline: Selbst-Navigationen werden aufgezeichnet und gezählt.
  expect(firstSelf).toBeGreaterThanOrEqual(0);
  // Während BUSY (erste Selbst-Navigation bis busy-ended) stößt das Gate kein eigenes Laden an.
  expect(busyEnded).toBeGreaterThan(firstSelf);
  expect(gate.slice(firstSelf, busyEnded).filter(({ event }) => event === "gate.navigate")).toHaveLength(0);
});

// Regression B1 (LB-NL3, behoben in LB-31): Trifft das Lesen während BUSY genau die Refresh-Navigation, meldet
// PlaywrightPageAdapter.scan() {code:"io", details:"navigation-in-progress"}; RequestGate.settleBusy liest bis zur Frist
// weiter wie bei "observe-failed" (vorher NEEDS_ATTENTION in 7 von 45 Läufen).
test("c2) D-061 (e): nach BUSY erscheint die Kurstabelle, REGISTERED, Server sah nur Gate- und Selbst-Navigationen", async () => {
  const { report, gate, busyEnded, ownNavigations, selfTotal, requests } = await runBusyRefresh();
  expect(gate[busyEnded]?.fields?.kind).toBe("GROUPS");
  expect(report.state.phase).toBe("REGISTERED");
  expect(requests).toHaveLength(ownNavigations + selfTotal);
});
