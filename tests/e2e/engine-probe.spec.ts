import { mkdirSync, writeFileSync } from "node:fs";
import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { clockConfig } from "../../src/core/config.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { sendTimeOf } from "../../src/core/engine/job-runner.js";
import { deadlineAt, type TimeTransport } from "../../src/core/ports.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { boundGate } from "../gemeinsam/gate.js";
/** PR-43 A1: Messung ohne Grenze nur ausdrücklich (vorher implizit über den Standardwert). */
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/**
 * Engine-Probe T0-3 / AC-06 (LB-03b, LB-03c). Nur mit ENGINE_PROBE=1. Echter Loopback zum Fake-LPIS, Server und
 * Client im selben Prozess; die Ankunft misst der Server (`relativeToOpeningMs`).
 * ENGINE_PROBE_SERIES: c (Standard S01–S04, +0,02 s), v (S01–S04 mit dem Standard −2 s: AC-06-Stichprobe nach
 * zielvertrag-v002, D-350; bewertet wird die Abweichung zum Sollzeitpunkt Öffnung + arrivalOffset; Serie c bleibt bei
 * 0–60 ms nach der Öffnung, E-080 a, D-353), a70/a30
 * (Hinweganteil bei RTT 200 ms), b30 (Hinweg +30 ms ab der Öffnung), p (Verarbeitungszeit 0–15 ms vor dem Date-Stempel); a/b/p ohne Zeitserver, nur Web-Uhr.
 * ENGINE_PROBE_RUNS: Läufe je Szenario (c) bzw. je Serie.
 */
const series = process.env.ENGINE_PROBE_SERIES ?? "c";
const runsPerScenario = Number(process.env.ENGINE_PROBE_RUNS ?? 10);
const scenarios = ["S01", "S02", "S03", "S04"] as const;
const rtts = [20, 50, 100, 150, 200];
const pcErrors = [2000, -2000, 1500, -1200, 700, -400, 0, 1999, -1999, 250];
const output = process.env.ENGINE_PROBE_OUT ?? "evidence-entwurf/engine-probe-runs.json";
/** Serie v: Standard −2 s (D-348) mit Vorlauf-Request (D-347 A3); sonst ausdrücklich +0,02 s (D-349). */
const lead = series === "v";
const arrivalOffset = lead ? clockConfig.arrivalOffset : clockConfig.arrivalOffsetMax;

interface Plan {
  readonly scenario: (typeof scenarios)[number];
  readonly index: number;
  readonly rtt: number;
  readonly forwardShare: number;
  readonly forwardExtraMsAfterOpening: number;
  readonly processing: number | readonly [number, number];
}

function plans(): Plan[] {
  const list: Plan[] = [];
  if (series === "c" || lead) {
    for (let index = 0; index < runsPerScenario; index++) {
      for (const scenario of scenarios) {
        list.push({ scenario, index, rtt: rtts[list.length % rtts.length] ?? 100, forwardShare: 0.5, forwardExtraMsAfterOpening: 0, processing: 0 });
      }
    }
    return list;
  }
  for (let index = 0; index < runsPerScenario; index++) {
    const fixed = series === "a70" || series === "a30";
    list.push({
      scenario: "S01", index, rtt: fixed ? 200 : rtts[index % rtts.length] ?? 100,
      forwardShare: series === "a70" ? 0.7 : series === "a30" ? 0.3 : 0.5,
      forwardExtraMsAfterOpening: series === "b30" ? 30 : 0,
      processing: series === "p" ? [0, 15] : 0,
    });
  }
  return list;
}

interface Row {
  series: string;
  run: number;
  scenario: string;
  pcErrorMs: number;
  rttMs: number;
  forwardShare: number;
  forwardMs: number | null;
  processingMs: number | null;
  source: string;
  warnings: string;
  uncertaintyMs: number;
  arrivalMs: number | null;
  arrivalOffsetMs: number;
  /** AC-06 v002: Ankunft − Sollzeitpunkt (Öffnung + arrivalOffset), ms; bewertet nur in Serie v (E-080 a, D-353). */
  deviationMs: number | null;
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
    for (const plan of plans()) {
      {
        run += 1;
        const { scenario: id, index, rtt } = plan;
        const base = loadScenario(id);
        const configured = base.app?.pcClockOffsetsMs;
        const pcErrorMs = configured?.[index % configured.length] ?? pcErrors[index % pcErrors.length] ?? 0;
        // RTT je Lauf konstant (±3 ms Streuung, Serie a exakt), auch zur Öffnung; Spitzen prüfen andere Szenarien.
        const spread = series === "a70" || series === "a30" ? 0 : 3;
        const latency = {
          normalMs: [rtt - spread, rtt + spread], atOpeningMs: [rtt - spread, rtt + spread], spikeSec: 6,
          forwardShare: plan.forwardShare, forwardExtraMsAfterOpening: plan.forwardExtraMsAfterOpening,
        };
        const fake = await startFakeLpis({
          scenario: { ...base, latency, opensInSec: 18, openingAlignment: "exact" },
          processingMsBeforeDate: plan.processing,
        });
        console.log(`Lauf ${run} ${series}/${id}: Fake-LPIS ${fake.address}:${fake.port} (PID ${process.pid}), PC ${pcErrorMs} ms, RTT ${rtt} ms`);
        const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": `job-${run}`, "x-fake-tab": `tab-${run}` } });
        try {
          const page = await context.newPage();
          await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
          const course = `${page.url()}DLVO?SPP=900001`;
          const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
          const preflight = await adapter.loadAndScan(course, fixtureAdmission);
          expect(preflight.ok && preflight.value.kind).toBe("GROUPS");

          const clock = new EngineClock({ timeOrigin: performance.timeOrigin + pcErrorMs, now: () => performance.now() });
          // Serien a/b/p prüfen die Web-Uhr (D-037): ohne Zeitserver, sonst überdeckt NTP Asymmetrie und Verarbeitungszeit.
          const ntpOffsetMs = series !== "c" && !lead ? null : base.app?.ntpOffsetMs === undefined ? 0 : base.app.ntpOffsetMs;
          const transport: TimeTransport = {
            async measureHttpDate(probe, limit) {
              const t0 = clock.now();
              const response = await fetch(probeUrl(probe), { method: probe.method, headers: { "x-fake-job": `clock-${run}` } });
              const t1 = clock.now();
              const date = response.headers.get("date");
              return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
            },
            async measureNtp(_server, limit) {
              if (ntpOffsetMs === null) {
                return { ok: false, error: { code: "unavailable" } };
              }
              // Simulierter Zeitserver: wahre Zeit + ntpOffsetMs, RTT 20 ms, ±3 ms Messrauschen.
              const offset = ntpOffsetMs / 1000 - pcErrorMs / 1000 + (Math.random() - 0.5) * 0.006;
              return { ok: true, value: { limit, offset, rtt: 0.02 } };
            },
          };
          const service = new ClockService(clock, transport, clockProbeFor(course), ["zeitserver.fake"]);
          const sync = await service.measure(openDeadline);
          // D-348 Punkt 6 / D-349: Serie c ausdrücklich +20 ms (Standard je Auftrag ist −2 s). Der Anker bleibt immer +20 ms
          // (D-347 A1); Serie v schickt den ersten Reload mit Vorlauf (`sendAt`, D-347 A3, AC-06 v002 Stichprobe).
          const opening = exactInstant(fake.opensAtMs / 1000);
          const fireAt = service.fireAt(opening, sync, course, clockConfig.arrivalOffsetMax);
          const sendAt = lead ? sendTimeOf({ start: fireAt, arrivalOffset }) : undefined;
          const before = fake.getRequests().length;
          let spinLate: number | null = null;
          const report = await runFireLoop(
            {
              target: { url: course, epoch: 0 }, groups: ["9001", "9002"], fireAt, waitlist: "firstChoice", clockWarnings: sync.warnings,
              ...(sendAt === undefined ? {} : { sendAt, arrivalOffset }),
            },
            boundGate(adapter, clock, { fireAt }).gate,
            clock,
            async (deadline) => {
              spinLate = await service.waitPrecisely(deadline);
            },
          );
          const requests = fake.getRequests().slice(before);
          const reload = requests.find((entry) => entry.method === "GET" && entry.path.includes("DLVO"));
          const arrival = reload ? reload.relativeToOpeningMs : null;
          // Serie b30: Erwartung nur „später, nie vor 0“ (D-037 Auflage 4 b); S03 hat laut Szenario 0–150 ms.
          const upper = series === "b30" ? Infinity : id === "S03" ? 150 : 60;
          const deviation = arrival === null ? null : arrival - arrivalOffset * 1000;
          // AC-06 v002 (E-080 a, D-353): Serie v relativ zum Sollzeitpunkt; Serie c (+0,02 s) und die übrigen Serien wie v001
          // relativ zur Server-Öffnung.
          const measured = lead ? deviation : arrival;
          const gentleness = fake.getGentleness();
          rows.push({
            series, run, scenario: id, pcErrorMs, rttMs: rtt, forwardShare: plan.forwardShare,
            forwardMs: reload ? Math.round(reload.forwardMs * 10) / 10 : null,
            processingMs: reload ? Math.round(reload.processingMs * 10) / 10 : null, source: sync.source, warnings: sync.warnings.join(",") || "–",
            uncertaintyMs: Math.round(sync.uncertainty * 10_000) / 10,
            arrivalMs: arrival === null ? null : Math.round(arrival * 10) / 10,
            arrivalOffsetMs: Math.round(arrivalOffset * 1000),
            deviationMs: deviation === null ? null : Math.round(deviation * 10) / 10,
            inWindow: measured !== null && measured >= 0 && measured <= upper,
            window: upper === Infinity ? "≥ 0" : `0–${upper}`,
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
  const measuredOf = (row: Row) => (lead ? row.deviationMs : row.arrivalMs);
  const hits = rows.filter((row) => {
    const value = measuredOf(row);
    return row.inWindow && value !== null && value <= 60;
  }).length;
  console.log(`Treffer 0–60 ms: ${hits}/${rows.length}`);
  // PR-22 T1 (LB-20 Teil B): Die Spec prüft selbst. Nie vor der Öffnung (jeder Lauf mit gemessener Ankunft ≥ 0 ms);
  // AC-25 T0-3: ≥ 95 % der Läufe in 0–60 ms. Serie b30 erwartet laut D-037 Auflage 4 (b) nur „später, nie < 0“.
  expect(rows.length).toBeGreaterThan(0);
  // Serie v (AC-06 v002): dieselben Prüfungen auf der Abweichung zum Sollzeitpunkt statt auf der Ankunft.
  const arrivals = rows.map(measuredOf);
  expect(arrivals.every((arrival) => arrival !== null), "jeder Lauf mit gemessener Ankunft").toBe(true);
  expect(Math.min(...arrivals.map((arrival) => arrival ?? -Infinity)), lead ? "min(Abweichung) ≥ 0" : "min(arrival) ≥ 0").toBeGreaterThanOrEqual(0);
  if (series !== "b30") {
    expect(hits / rows.length, `Treffer 0–60 ms ${hits}/${rows.length}`).toBeGreaterThanOrEqual(0.95);
  }
});
