import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { runJob, type JobTimeline } from "../../src/core/engine/job-runner.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { EngineNotice, SessionPort, TimeTransport } from "../../src/core/ports.js";

/**
 * LB-15: JobRunner im echten Browser gegen den Server-Zähler des Fake-LPIS (S14, S23). Server und Client im selben
 * Prozess über echten Loopback. Nur mit ENGINE_PROBE=1 (S14 dauert etwa 2 min).
 */
test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
test.setTimeout(6 * 60 * 1000);

async function run(id: "S14" | "S23", timeline?: JobTimeline) {
  const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
  const fake = await startFakeLpis({ scenario: { ...loadScenario(id), latency, ...(id === "S14" ? { opensInSec: 70 } : {}) } });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-1", "x-fake-tab": "tab-1" } });
    const page = await context.newPage();
    const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
    const notices: EngineNotice[] = [];
    const sink = { report: (notice: EngineNotice) => notices.push(notice) };
    // Stiller Login über die Login-Kette (ohne Kennungen, zählt nicht als Seitenaufruf des Auftrags).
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
    const probe = clockProbeFor(`${fake.baseUrl}/`);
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
    const clockService = new ClockService(clock, transport, probe, [], undefined, sink);
    const report = await runJob(
      { id: "job-1", sppId: "900001", groups: ["9001", "9002"], waitlist: "firstChoice", arrivalOffset: 0.02 /* D-348 Punkt 6: ausdrücklich +20 ms */ },
      { clock, page: new PlaywrightPageAdapter(page, undefined, "fake"), session, clockService, sink, ...(timeline ? { timeline } : {}) },
    );
    return { report, notices, requests: fake.getRequests(), gentleness: fake.getGentleness() };
  } finally {
    await browser.close();
    await fake.close();
  }
}

test("S14: Session läuft in HOLDING ab → stiller Re-Login, neue Kurs-URL, REGISTERED; Server-Zähler bestanden", async () => {
  const { report, notices, requests, gentleness } = await run("S14", { preflightBefore: 50, keepaliveEvery: 35, finalSyncBefore: 5 });
  const firstTen = requests.filter((e) => e.method === "GET" && e.path.includes("DLVO") && e.relativeToOpeningMs >= 0 && e.relativeToOpeningMs < 10_000);
  const posts = requests.filter((e) => e.method === "POST" && e.path.includes("DLVO"));
  const sessions = new Set(requests.filter((e) => e.path.includes("DLVO")).map((e) => e.sessionId));
  console.log(JSON.stringify({ phases: report.phases, firstTen: firstTen.length, posts: posts.map((e) => Math.round(e.relativeToOpeningMs)), sessions: sessions.size, gentleness }));
  expect(report.state.phase).toBe("REGISTERED");
  expect(report.phases).toContain("NEEDS_ATTENTION");
  expect(notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm", code: "job.attention.login" }));
  expect(sessions.size).toBeGreaterThanOrEqual(2);
  expect(posts).toHaveLength(1);
  expect(firstTen.length).toBeLessThanOrEqual(15);
  expect(gentleness.every((entry) => entry.passed && entry.maxConcurrentRequests <= 1)).toBe(true);
});

test("S23: offen ohne ab-Zeitstempel → Jetzt anmelden sofort → REGISTERED; Server-Zähler bestanden", async () => {
  const { report, requests, gentleness } = await run("S23");
  const posts = requests.filter((e) => e.method === "POST" && e.path.includes("DLVO"));
  console.log(JSON.stringify({ phases: report.phases, posts: posts.length, gentleness }));
  expect(report.phases).toEqual(["READY", "PREFLIGHT", "FIRING", "REGISTERED"]);
  expect(posts).toHaveLength(1);
  expect(gentleness.every((entry) => entry.passed && entry.maxConcurrentRequests <= 1)).toBe(true);
});
