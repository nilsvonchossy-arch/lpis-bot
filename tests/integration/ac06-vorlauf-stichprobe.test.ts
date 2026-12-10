import { createServer } from "node:http";
import { describe, expect, test } from "vitest";
import { loadScenario } from "../../fakelpis/scenario.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { clockConfig } from "../../src/core/config.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { sendTimeOf } from "../../src/core/engine/job-runner.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { deadlineAt, type Clock, type TimeTransport } from "../../src/core/ports.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";
import { exchange } from "../gemeinsam/fake-lpis-http.js";
import { boundGate } from "../gemeinsam/gate.js";

/**
 * AC-06 nach zielvertrag-v002 (E-079 (a), D-350): Präzisionsprüfung relativ zum Sollzeitpunkt
 * Server-Öffnung + arrivalOffset des Auftrags. Diese Datei ist die Stichprobe mit dem Standard −2 s (D-348): ≥ 10 Läufe
 * über S01–S04 mit PC-Uhrfehler bis ±2 s und RTT 20–200 ms auf der Fake-Uhr. Die Ankunft misst der Fake-LPIS-Zähler
 * (`relativeToOpeningMs`), nicht der Client. Toleranz 0–60 ms nach dem Sollzeitpunkt (S03 0–150 ms), ≥ 95 % der Läufe,
 * keine Ankunft vor dem Sollzeitpunkt. Die Serie mit +0,02 s misst dagegen ab der Server-Öffnung wie v001 (E-080 a, D-353).
 *
 * Aufbau wie die Engine-Probe (tests/e2e/engine-probe.spec.ts, Serie c): Uhrmessung, Anker mit +0,02 s, erster Reload
 * mit Vorlauf (`sendAt`, D-347 A3), Feuer-Schleife gegen den Fake. Die Serie mit +0,02 s (≥ 40 Läufe) bleibt dort.
 */
const arrivalOffset = clockConfig.arrivalOffset;
const scenarios = ["S01", "S02", "S03", "S04"] as const;
const runsPerScenario = 3;
const rtts = [20, 50, 100, 150, 200];
const pcErrors = [2000, -2000, 1500, -1200, 700, -400, 0, 1999, -1999, 250];
const openDeadline = deadlineAt(Number.POSITIVE_INFINITY, "measure");

/** Sollzeitpunkt der Ankunft relativ zur Server-Öffnung in ms (AC-06 v002): Öffnung + arrivalOffset. */
const targetRelativeToOpeningMs = (offset: number) => offset * 1000;

/** Engine-Uhr mit PC-Uhrfehler über der wahren Fake-Zeit (der Fake-LPIS läuft auf der wahren Zeit). */
function skewed(base: Clock, errorSec: number): Clock {
  return {
    now: () => base.now() + errorSec,
    sleepUntil: (deadline, signal) => base.sleepUntil(deadline - errorSec, signal),
  };
}

interface Row {
  readonly run: number;
  readonly scenario: string;
  readonly pcErrorMs: number;
  readonly rttMs: number;
  readonly forwardMs: number | null;
  readonly source: string;
  readonly arrivalMs: number | null;
  readonly deviationMs: number | null;
  readonly upperMs: number;
  readonly inWindow: boolean;
  readonly result: string;
}

async function probe(run: number, id: (typeof scenarios)[number], index: number): Promise<Row> {
  const base = loadScenario(id);
  const rtt = rtts[(run - 1) % rtts.length] ?? 100;
  const configured = base.app?.pcClockOffsetsMs;
  const pcErrorMs = configured?.[index % configured.length] ?? pcErrors[(run - 1) % pcErrors.length] ?? 0;
  const latency = { normalMs: [rtt - 3, rtt + 3], atOpeningMs: [rtt - 3, rtt + 3], spikeSec: 6, forwardShare: 0.5, forwardExtraMsAfterOpening: 0 };
  const h = engineHarness({ ...base, latency, opensInSec: 18, openingAlignment: "exact" }, { id: `job-${run}`, tab: `tab-${run}` });
  const clock = skewed(h.clock, pcErrorMs / 1000);
  const landed = await h.navigate("/lpis");
  const course = new URL("DLVO?SPP=900001", landed.url).href;
  const preflight = await h.page.loadAndScan(course, fixtureAdmission);
  expect(preflight.ok && preflight.value.kind).toBe("GROUPS");

  const server = createServer(h.fake.handleRequest);
  const ntpOffsetMs = base.app?.ntpOffsetMs === undefined ? 0 : base.app.ntpOffsetMs;
  const transport: TimeTransport = {
    async measureHttpDate(target, limit) {
      const t0 = clock.now();
      const response = await exchange(server, target.path, target.method, "", { "x-fake-job": `clock-${run}` });
      const t1 = clock.now();
      const date = response.headers.date;
      return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
    },
    async measureNtp(_server, limit) {
      if (ntpOffsetMs === null) return { ok: false, error: { code: "unavailable" } };
      // Simulierter Zeitserver wie in der Engine-Probe: wahre Zeit + ntpOffsetMs, RTT 20 ms, ohne Messrauschen (reproduzierbar).
      return { ok: true, value: { limit, offset: ntpOffsetMs / 1000 - pcErrorMs / 1000, rtt: 0.02 } };
    },
  };
  const service = new ClockService(clock, transport, clockProbeFor(course), ntpOffsetMs === null ? [] : ["zeitserver.fake"]);
  const sync = await service.measure(openDeadline);
  const opening = exactInstant(h.fake.opensAtMs / 1000);
  // Anker mit +0,02 s (D-347 A1), erster Reload mit dem Vorlauf des Auftrags über die Produktivfunktion (D-347 A3,
  // PR-71 N2): ein Fehler in `sendTimeOf` wird hier rot.
  const fireAt = service.fireAt(opening, sync, course, clockConfig.arrivalOffsetMax);
  const sendAt = sendTimeOf({ start: fireAt, arrivalOffset });
  const before = h.fake.getRequests().length;
  const report = await runFireLoop(
    { target: { url: course, epoch: 0 }, groups: ["9001", "9002"], fireAt, sendAt, arrivalOffset, waitlist: "firstChoice", clockWarnings: sync.warnings },
    boundGate(h.page, clock, { fireAt }).gate,
    clock,
    async (deadline) => {
      await service.waitPrecisely(deadline);
    },
  );
  const reload = h.fake.getRequests().slice(before).find((entry) => entry.method === "GET" && entry.path.includes("DLVO"));
  const arrival = reload ? reload.relativeToOpeningMs : null;
  const deviation = arrival === null ? null : arrival - targetRelativeToOpeningMs(arrivalOffset);
  const upperMs = id === "S03" ? 150 : 60;
  const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);
  return {
    run, scenario: id, pcErrorMs, rttMs: rtt, forwardMs: round(reload ? reload.forwardMs : null), source: sync.source,
    arrivalMs: round(arrival), deviationMs: round(deviation), upperMs,
    inWindow: deviation !== null && deviation >= 0 && deviation <= upperMs,
    result: report.result.kind,
  };
}

describe("AC-06 v002 · Stichprobe Standard −2 s gegen den Fake-LPIS-Zähler (E-079 (a), D-350)", () => {
  test(`≥ 10 Läufe über S01–S04, PC-Uhrfehler ±2 s, RTT 20–200 ms: Ankunft 0–60 ms (S03 0–150 ms) nach Öffnung ${arrivalOffset} s`, async () => {
    expect(arrivalOffset).toBe(-2);
    const rows: Row[] = [];
    let run = 0;
    for (let index = 0; index < runsPerScenario; index++) {
      for (const id of scenarios) {
        run += 1;
        rows.push(await probe(run, id, index));
      }
    }
    for (const row of rows) console.log(`AC06-VORLAUF ${JSON.stringify(row)}`);
    expect(rows.length).toBeGreaterThanOrEqual(10);
    expect(new Set(rows.map((row) => row.scenario))).toEqual(new Set(scenarios));
    expect(Math.max(...rows.map((row) => Math.abs(row.pcErrorMs)))).toBe(2000);
    expect(Math.min(...rows.map((row) => row.rttMs))).toBe(20);
    expect(Math.max(...rows.map((row) => row.rttMs))).toBe(200);
    // Die RTT wirkt im Fake wirklich (Hinweg des Reloads = RTT/2 ± 2 ms Streuung).
    for (const row of rows) expect(Math.abs((row.forwardMs ?? Number.NaN) - row.rttMs / 2)).toBeLessThanOrEqual(2);
    const deviations = rows.map((row) => row.deviationMs);
    expect(deviations.every((value) => value !== null), "jeder Lauf mit gemessener Ankunft").toBe(true);
    expect(Math.min(...deviations.map((value) => value ?? -Infinity)), "nie vor dem Sollzeitpunkt").toBeGreaterThanOrEqual(0);
    const hits = rows.filter((row) => row.inWindow).length;
    expect(hits / rows.length, `Treffer ${hits}/${rows.length}`).toBeGreaterThanOrEqual(0.95);
    // Der Vorlauf wirkt wirklich: jede Ankunft liegt vor der Öffnung (gegen die Öffnung gemessen wäre jeder Lauf ein Fehlschlag).
    expect(rows.every((row) => row.arrivalMs !== null && row.arrivalMs < 0)).toBe(true);
    // Ein Endzustand je Lauf (L5); ohne Last ist die erste Antwort gesperrt, der Reload am Anker trifft die Öffnung.
    for (const row of rows) expect(row.result).toBe("REGISTERED");
    // PR-71 N1: 12 Läufe mit Echt-HTTP über Speicherstreams brauchen unter Last mehr als die 5 s von vitest.
  }, 60_000);
});
