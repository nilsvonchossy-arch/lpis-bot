import { mkdirSync, writeFileSync } from "node:fs";
import { chromium, expect, test } from "@playwright/test";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import type { TimeTransport } from "../../src/core/ports.js";

/**
 * Engine-Probe T0-3 / AC-06 (LB-03b). Nur mit ENGINE_PROBE=1. Echter Loopback zum Fake-LPIS, Server und Client
 * im selben Prozess; die Ankunft misst der Server (`relativeToOpeningMs`).
 * ENGINE_PROBE_RUNS: Läufe je Szenario (Standard 10 → 40 über S01–S04).
 */
const runsPerScenario = Number(process.env.ENGINE_PROBE_RUNS ?? 10);
const scenarios = ["S01", "S02", "S03", "S04"] as const;
const rtts = [20, 50, 100, 150, 200];
const pcErrors = [2000, -2000, 1500, -1200, 700, -400, 0, 1999, -1999, 250];
const output = process.env.ENGINE_PROBE_OUT ?? "evidence-entwurf/engine-probe-runs.json";

interface Row {
  run: number;
  scenario: string;
  pcErrorMs: number;
  rttMs: number;
  source: string;
  warnings: string;
  uncertaintyMs: number;
  arrivalMs: number | null;
  inWindow: boolean;
  window: string;
  inFlightAtArrival: number | null;
  result: string;
  loads: number;
  clicks: number;
  gentle: boolean;
  spinLateMs: number | null;
}

test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
test.setTimeout(60 * 60 * 1000);

test("Engine-Probe über S01–S04 gegen den Fake-LPIS", async () => {
  const browser = await chromium.launch();
  const rows: Row[] = [];
  let run = 0;
  try {
    for (let index = 0; index < runsPerScenario; index++) {
      for (const id of scenarios) {
        run += 1;
        const base = loadScenario(id);
        const rtt = rtts[(run - 1) % rtts.length] ?? 100;
        const configured = base.app?.pcClockOffsetsMs;
        const pcErrorMs = configured?.[index % configured.length] ?? pcErrors[index % pcErrors.length] ?? 0;
        // RTT je Lauf konstant (±3 ms Streuung), auch zur Öffnung; Spitzen prüfen andere Szenarien.
        const latency = { normalMs: [rtt - 3, rtt + 3], atOpeningMs: [rtt - 3, rtt + 3], spikeSec: 6 };
        const fake = await startFakeLpis({ scenario: { ...base, latency, opensInSec: 18, openingAlignment: "exact" } });
        console.log(`Lauf ${run} ${id}: Fake-LPIS ${fake.address}:${fake.port} (PID ${process.pid}), PC ${pcErrorMs} ms, RTT ${rtt} ms`);
        const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": `job-${run}`, "x-fake-tab": `tab-${run}` } });
        try {
          const page = await context.newPage();
          await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
          const course = `${page.url()}DLVO?SPP=900001`;
          const adapter = new PlaywrightPageAdapter(page);
          const preflight = await adapter.loadAndScan(course);
          expect(preflight.ok && preflight.value.kind).toBe("GROUPS");

          const clock = new EngineClock({ timeOrigin: performance.timeOrigin + pcErrorMs, now: () => performance.now() });
          const ntpOffsetMs = base.app?.ntpOffsetMs === undefined ? 0 : base.app.ntpOffsetMs;
          const transport: TimeTransport = {
            async measureHttpDate(probe) {
              const t0 = clock.now();
              const response = await fetch(probeUrl(probe), { method: probe.method, headers: { "x-fake-job": `clock-${run}` } });
              const t1 = clock.now();
              const date = response.headers.get("date");
              return date ? { ok: true, value: { t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
            },
            async measureNtp() {
              if (ntpOffsetMs === null) {
                return { ok: false, error: { code: "unavailable" } };
              }
              // Simulierter Zeitserver: wahre Zeit + ntpOffsetMs, RTT 20 ms, ±3 ms Messrauschen.
              const offset = ntpOffsetMs / 1000 - pcErrorMs / 1000 + (Math.random() - 0.5) * 0.006;
              return { ok: true, value: { offset, rtt: 0.02 } };
            },
          };
          const service = new ClockService(clock, transport, clockProbeFor(course), ["zeitserver.fake"]);
          const sync = await service.measure();
          const fireAt = service.fireAt(fake.opensAtMs / 1000, sync, course);
          const before = fake.getRequests().length;
          let spinLate: number | null = null;
          const report = await runFireLoop(
            { url: course, groups: ["9001", "9002"], fireAt, waitlist: "firstChoice", clockWarnings: sync.warnings },
            adapter,
            clock,
            async (deadline) => {
              spinLate = await service.waitPrecisely(deadline);
            },
          );
          const requests = fake.getRequests().slice(before);
          const reload = requests.find((entry) => entry.method === "GET" && entry.path.includes("DLVO"));
          const arrival = reload ? reload.relativeToOpeningMs : null;
          const upper = id === "S03" ? 150 : 60;
          const gentleness = fake.getGentleness();
          rows.push({
            run, scenario: id, pcErrorMs, rttMs: rtt, source: sync.source, warnings: sync.warnings.join(",") || "–",
            uncertaintyMs: Math.round(sync.uncertainty * 10_000) / 10,
            arrivalMs: arrival === null ? null : Math.round(arrival * 10) / 10,
            inWindow: arrival !== null && arrival >= 0 && arrival <= upper,
            window: `0–${upper}`,
            inFlightAtArrival: reload?.inFlightAtArrival ?? null,
            result: report.result.kind, loads: report.loads, clicks: report.clicks,
            gentle: gentleness.every((entry) => entry.passed),
            spinLateMs: spinLate === null ? null : Math.round(spinLate * 10_000) / 10,
          });
          console.log(`  → ${JSON.stringify(rows.at(-1))}`);
        } finally {
          await context.close();
          await fake.close();
          console.log(`  Fake-LPIS ${fake.address}:${fake.port} beendet`);
        }
      }
    }
  } finally {
    await browser.close();
    mkdirSync(output.replace(/\/[^/]*$/, ""), { recursive: true });
    writeFileSync(output, `${JSON.stringify(rows, null, 2)}\n`);
  }
  const hits = rows.filter((row) => row.inWindow && row.arrivalMs !== null && row.arrivalMs <= 60).length;
  console.log(`Treffer 0–60 ms: ${hits}/${rows.length}`);
});
