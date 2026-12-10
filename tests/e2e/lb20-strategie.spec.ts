import { appendFileSync, mkdirSync } from "node:fs";
import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import type { OpeningLoad } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { adaptiveArrivalOffset } from "../../src/core/clock/clock-math.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { clockConfig } from "../../src/core/config.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import type { TimeTransport } from "../../src/core/ports.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { boundGate } from "../gemeinsam/gate.js";
import { OPEN } from "../gemeinsam/frist.js";

/**
 * LB-20 Teil C, D-052 (2)(c): Strategievergleich exakte Ankunft gegen Vorlauf unter H-A (Entscheidung bei der
 * Verarbeitung, FIFO-Schlange) und H-B (Entscheidung bei der Ankunft), Last hoch/niedrig. Nur mit ENGINE_PROBE=1 und
 * LB20_STRATEGIE=1. Fake-LPIS mit `openingLoad` (worker-1): Wartezeit in der Schlange und synthetische Fremdteilnehmer,
 * die um dieselbe Gruppe (9001, 25 Plätze) konkurrieren. Ergebnis je Lauf als JSONL (LB20_OUT), Auswertung in der
 * Rückgabe. Misst nur; stellt keinen Standard um (D-052 (2)(d), Stufe 2).
 */
test.skip(!process.env.ENGINE_PROBE || !process.env.LB20_STRATEGIE, "Nur mit ENGINE_PROBE=1 und LB20_STRATEGIE=1 (LB-20 Teil C)");
test.setTimeout(90 * 60 * 1000);

const runs = Number(process.env.LB20_RUNS ?? 3);
const output = process.env.LB20_OUT ?? "evidence-entwurf/lb20-strategie.jsonl";
const rtt = 50;
const opensInSec = 30;

type Strategy = { readonly name: string; readonly offset: number | "adaptive" };
const strategies: readonly Strategy[] = [
  // D-348/D-349: „exakt +20 ms“ ausdrücklich über die Obergrenze, nicht den Standard (seit D-348 −2 s).
  { name: "exakt+20ms", offset: clockConfig.arrivalOffsetMax },
  { name: "vorlauf-0.5s", offset: -0.5 },
  { name: "vorlauf-1s", offset: -1 },
  { name: "adaptiv", offset: "adaptive" },
];
const hypotheses = { "H-A": "processing", "H-B": "arrival" } as const;
/** Last: Wartezeit in der Schlange ab −2 s bis +4 s um die Öffnung und Anzahl der Fremdteilnehmer in −2 s … +2 s. */
const loads = {
  hoch: { waitMs: [8_000, 20_000] as const, foreign: 80 },
  niedrig: { waitMs: [200, 800] as const, foreign: 15 },
} as const;

test("LB-20 Strategievergleich gegen die Fake-Öffnungsschlange", async () => {
  mkdirSync(output.replace(/\/[^/]*$/, ""), { recursive: true });
  const browser = await chromium.launch();
  let run = 0;
  try {
    for (let repeat = 1; repeat <= runs; repeat += 1) {
      for (const [hypothesis, decideAt] of Object.entries(hypotheses)) {
        for (const [loadName, load] of Object.entries(loads)) {
          for (const strategy of strategies) {
            run += 1;
            const openingLoad: OpeningLoad = {
              fromMs: -2_000, toMs: 4_000, waitMs: load.waitMs, decideAt,
              foreign: { count: load.foreign, fromMs: -2_000, toMs: 2_000, sppId: "900001", lv: "9001" },
            };
            const base = loadScenario("S01");
            const fake = await startFakeLpis({
              scenario: {
                ...base, opensInSec, openingAlignment: "exact",
                latency: { normalMs: [rtt - 3, rtt + 3], atOpeningMs: [rtt - 3, rtt + 3], spikeSec: 6 },
              },
              openingLoad,
            });
            const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": `job-${run}`, "x-fake-tab": `tab-${run}` } });
            try {
              const page = await context.newPage();
              await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
              const course = `${page.url()}DLVO?SPP=900001`;
              const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
              const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
              const transport: TimeTransport = {
                async measureHttpDate(probe, limit) {
                  const t0 = clock.now();
                  const response = await fetch(probeUrl(probe), { method: probe.method, headers: { "x-fake-job": `clock-${run}` } });
                  const t1 = clock.now();
                  const date = response.headers.get("date");
                  // LB-CLK2 (PR-43 A2): Empfangsbeleg ist das übergebene Restbudget.
                  return date ? { ok: true, value: { t0, t1, server: Date.parse(date) / 1000, limit } } : { ok: false, error: { code: "io" } };
                },
                async measureNtp() {
                  return { ok: false, error: { code: "unavailable" } };
                },
              };
              const service = new ClockService(clock, transport, clockProbeFor(course), []);
              const sync = await service.measure(OPEN);
              const opening = exactInstant(fake.opensAtMs / 1000);
              // Adaptiv (D-052 (2)(b)): ein einzelner Mess-Reload je Tab bei T−20 s (L3-konform), dann Vorlauf bestimmen.
              let offset: number;
              let measuredLoadMs: number | null = null;
              if (strategy.offset === "adaptive") {
                await clock.sleepUntil(service.fireAt(opening, sync, course, clockConfig.arrivalOffsetMax) - 20);
                const t0 = clock.now();
                const measured = await adapter.loadAndScan(course, fixtureAdmission);
                const loadTime = clock.now() - t0;
                measuredLoadMs = Math.round(loadTime * 10_000) / 10;
                expect(measured.ok).toBe(true);
                offset = adaptiveArrivalOffset({ loadTime, rtt: sync.trip }, { ...clockConfig, adaptiveArrival: true });
              } else {
                offset = strategy.offset;
              }
              const fireAt = service.fireAt(opening, sync, course, offset);
              const before = fake.getRequests().length;
              const report = await runFireLoop(
                { target: { url: course, epoch: 0 }, groups: ["9001", "9002"], fireAt, waitlist: "firstChoice", clockWarnings: sync.warnings },
                boundGate(adapter, clock, { fireAt }).gate,
                clock,
                (deadline) => service.waitPrecisely(deadline),
              );
              const requests = fake.getRequests().slice(before);
              const own = requests.filter((entry) => !entry.foreign && entry.path.includes("DLVO"));
              const firstGet = own.find((entry) => entry.method === "GET");
              const post = own.find((entry) => entry.method === "POST");
              const foreignSeated = requests.filter((entry) => entry.foreign && entry.decision === "open" && !entry.rejection).length;
              const row = {
                run, repeat, hypothesis, load: loadName, strategy: strategy.name,
                offsetMs: Math.round(offset * 10_000) / 10, measuredLoadMs,
                firstGetArrivalMs: firstGet ? Math.round(firstGet.relativeToOpeningMs * 10) / 10 : null,
                firstGetQueuePosition: firstGet?.queuePosition ?? null,
                firstGetDecision: firstGet?.decision ?? null,
                postArrivalMs: post ? Math.round(post.relativeToOpeningMs * 10) / 10 : null,
                postQueuePosition: post?.queuePosition ?? null,
                ownGets: own.filter((entry) => entry.method === "GET").length,
                ownPosts: own.filter((entry) => entry.method === "POST").length,
                foreignSeatedBeforeEnd: foreignSeated,
                result: report.result.kind,
                row: "row" in report.result ? report.result.row : null,
                gentle: fake.getGentleness().every((entry) => entry.passed),
              };
              console.log(`LB20 ${JSON.stringify(row)}`);
              appendFileSync(output, `${JSON.stringify(row)}\n`);
            } finally {
              await context.close();
              await fake.close();
            }
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
});
