import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  eventLoopLimitMs, fireWindowMarginMs, informationLabel, installLagProbe, lagPeak, lagPhaseOf, lagSections, messortFrom, phaseBounds,
  s18TimingVerdict, spinUnmeasuredRuns, summarizeS18, type LagSample, type RunMarks, type S18Measurement, type S18Run,
} from "../gemeinsam/h6-auswertung.js";
import { navigateSendSyncMs, observeSpin, spinWakeClock, type SpinSample } from "../../src/testhaken/test-hooks.js";
import { timedTransport } from "../../src/testhaken/test-hooks-electron.js";
import type { CdpTransport } from "../../src/adapters/cdp-operation.js";
import type { JobClock } from "../../src/core/engine/job-runner.js";
import { clockConfig } from "../../src/core/config.js";
import type { Clock } from "../../src/core/ports.js";

/** LB-ESPEC5 (D-326): Messfühler D1/D2, Feuerfenster nach OR-ESPEC Frage 2, Messort (b). Ohne Electron. */
const marks: RunMarks = {
  runStartMs: 1_000, windowsEndMs: 1_500, prepEndMs: 5_000, spinStartMs: 79_960, openingMs: 80_000, releasedMs: 80_000, runEndMs: 90_000,
};
const starts = [80_000.5, 80_002.5, 80_004.5, 80_006.5, 80_008.5];

describe("D2: Phasen eines Laufs (Feuerfenster OR-ESPEC Frage 2)", () => {
  test("Grenzen: Fensteraufbau, Vorbereitung, Warten bis Spin-Beginn, Feuern bis letzter Messpunkt + 1 s, Abbau", () => {
    const bounds = phaseBounds(marks, starts);
    expect(lagPhaseOf(999, bounds)).toBeNull();
    expect(lagPhaseOf(1_000, bounds)).toBe("windows");
    expect(lagPhaseOf(1_500, bounds)).toBe("prepare");
    expect(lagPhaseOf(5_000, bounds)).toBe("wait");
    expect(lagPhaseOf(79_959.9, bounds)).toBe("wait");
    expect(lagPhaseOf(79_960, bounds)).toBe("fire");
    expect(lagPhaseOf(80_008.5 + fireWindowMarginMs, bounds)).toBe("fire");
    expect(lagPhaseOf(80_008.6 + fireWindowMarginMs, bounds)).toBe("teardown");
    expect(lagPhaseOf(90_000, bounds)).toBe("teardown");
    expect(lagPhaseOf(90_000.1, bounds)).toBeNull();
  });

  test("ohne Spin-Beginn: Öffnung − 1 s; ohne Öffnung: Freigabe − 1 s (dann nicht gemessen); Vorbereitung endet nie nach dem Feuerbeginn", () => {
    expect(phaseBounds(marks, starts).fireMeasured).toBe(true);
    expect(phaseBounds({ ...marks, spinStartMs: Number.NaN }, starts)).toMatchObject({ fireMeasured: true, ends: { wait: 79_000 } });
    expect(phaseBounds({ ...marks, spinStartMs: Number.NaN, openingMs: Number.NaN, releasedMs: 80_100 }, starts))
      .toMatchObject({ fireMeasured: false, ends: { wait: 79_100 } });
    const late = phaseBounds({ ...marks, prepEndMs: 85_000 }, starts);
    expect(late.ends.prepare).toBe(79_960);
    expect(lagPhaseOf(80_001, late)).toBe("fire");
    const none = phaseBounds({ ...marks, windowsEndMs: Number.NaN, prepEndMs: Number.NaN }, starts);
    expect(lagPhaseOf(1_000, none)).toBe("wait");
  });

  test("Maximum je Phase mit Zeitpunkt; leere Phase = 0 und NaN", () => {
    const samples: LagSample[] = [
      { dueMs: 1_200, lagMs: 893.83 }, { dueMs: 3_000, lagMs: 300.126 }, { dueMs: 60_000, lagMs: 7 },
      { dueMs: 80_003, lagMs: 41.5 }, { dueMs: 95_000, lagMs: 900 },
    ];
    expect(lagSections(samples, marks, starts)).toEqual({
      windows: { maxMs: 893.83, atMs: 1_200 }, prepare: { maxMs: 300.13, atMs: 3_000 }, wait: { maxMs: 7, atMs: 60_000 },
      fire: { maxMs: 41.5, atMs: 80_003 }, teardown: { maxMs: 0, atMs: Number.NaN },
    });
  });
});

describe("D2: Gesamtmaximum, Feuerfenster über alle Läufe", () => {
  const second: RunMarks = { ...marks, runStartMs: 100_000, windowsEndMs: 100_400, prepEndMs: 104_000, spinStartMs: 179_960, openingMs: 180_000, releasedMs: 180_000, runEndMs: 190_000 };
  const runs = [{ marks, navigateStartMs: starts }, { marks: second, navigateStartMs: starts.map((at) => at + 100_000) }];

  test("Lauf und Phase des Maximums; fireMaxMs nur aus dem Feuerfenster; Maximum zwischen den Läufen getrennt", () => {
    const samples: LagSample[] = [
      { dueMs: 3_000, lagMs: 100 }, { dueMs: 95_000, lagMs: 400 }, { dueMs: 100_100, lagMs: 893.83 }, { dueMs: 180_004, lagMs: 12 },
      { dueMs: 80_001, lagMs: 3 },
    ];
    expect(lagPeak(samples, runs, false)).toEqual({
      maxMs: 893.83, atMs: 100_100, run: 2, phase: "windows", fireMaxMs: 12, fireUnmeasuredRuns: [], betweenRunsMs: 400, samples: 5, truncated: false,
    });
  });

  test("Maximum außerhalb aller Läufe → between; ohne Aufzeichnung → 0, NaN, null", () => {
    expect(lagPeak([{ dueMs: 95_000, lagMs: 50 }], runs, true)).toMatchObject({ run: null, phase: "between", betweenRunsMs: 50, fireMaxMs: 0, truncated: true });
    expect(lagPeak([], runs, false)).toEqual({ maxMs: 0, atMs: Number.NaN, run: null, phase: null, fireMaxMs: 0, fireUnmeasuredRuns: [], betweenRunsMs: 0, samples: 0, truncated: false });
  });
});

describe("D-326 Messort (b): Zeitkriterien hart nur bei nils-probe", () => {
  const run = (spread: number): S18Run => ({ navigateStartMs: [0, 1, 2, 3, spread], phases: Array(5).fill("REGISTERED") });
  const eightOfTwenty = summarizeS18([...Array.from({ length: 8 }, () => run(9)), ...Array.from({ length: 12 }, () => run(11.88))], 5);
  const twentyOfTwenty = summarizeS18(Array.from({ length: 20 }, () => run(10)), 5);
  const m = (fireLagMaxMs: number, extra: Partial<S18Measurement> = {}): S18Measurement =>
    ({ fireLagMaxMs, fireUnmeasuredRuns: [], truncated: false, jobs: 5, spinUnmeasuredRuns: [], ...extra });

  test("Gegenprobe: nils-probe mit 8/20 → Fehlschlag (failures nicht leer), Grenze 10 ms und 20/20 unverändert", () => {
    expect(eightOfTwenty).toMatchObject({ withinLimit: 8, passed: false });
    const verdict = s18TimingVerdict("nils-probe", eightOfTwenty, m(12));
    expect(verdict.binding).toBe(true);
    expect(verdict.failures).toEqual(["Staffel 8/20 ≤ 10 ms (Läufe 20)"]);
  });

  test("nils-probe: Ereignisschleife im Feuerfenster über 50 ms → Fehlschlag; genau 50 ms und 20/20 → bestanden", () => {
    expect(s18TimingVerdict("nils-probe", twentyOfTwenty, m(50.01)).failures).toEqual([`Ereignisschleife im Feuerfenster 50.01 ms > ${eventLoopLimitMs} ms`]);
    expect(s18TimingVerdict("nils-probe", twentyOfTwenty, m(eventLoopLimitMs)).failures).toEqual([]);
    expect(s18TimingVerdict("nils-probe", twentyOfTwenty, m(Number.POSITIVE_INFINITY)).failures).toHaveLength(1);
  });

  test("ci und lokal: dieselben Befunde nur als Information, ohne Fehlschlag", () => {
    for (const messort of ["ci", "lokal"] as const) {
      const verdict = s18TimingVerdict(messort, eightOfTwenty, m(893.83));
      expect(verdict).toMatchObject({ binding: false, failures: [], label: informationLabel });
      expect(verdict.findings).toHaveLength(2);
    }
    expect(informationLabel).toBe("Information, nicht maßgeblich (OR-SHELL §7.3)");
  });

  test("Statik: Die Spec prüft die Zeitkriterien nur über verdict.failures, Messort nur über messortFrom; Phasen und „nie vor der Öffnung“ bleiben hart", () => {
    const spec = readFileSync(new URL("../e2e-electron/h6-s18.spec.ts", import.meta.url), "utf8");
    expect(spec).toMatch(/const messort = messortFrom\(process\.env\.H6_MESSORT\);/);
    expect(spec).toMatch(/s18TimingVerdict\(messort, summary, \{/);
    expect(spec).toMatch(/fireUnmeasuredRuns: eventLoopPeak\.fireUnmeasuredRuns, truncated: eventLoopPeak\.truncated, jobs,\s+spinUnmeasuredRuns: spinUnmeasuredRuns\(runs\),/);
    // PR-68 B-1: Messort am Dateianfang, also vor dem ersten Lauf.
    expect(spec.indexOf("const messort = messortFrom(")).toBeLessThan(spec.indexOf("test(`H6 S18"));
    expect(spec).toMatch(/expect\(verdict\.failures,[^\n]*\)\.toEqual\(\[\]\);/);
    expect(spec).toMatch(/every\(\(phase\) => phase === "REGISTERED"\)\)\.toBe\(true\)/);
    expect(spec).toMatch(/nie vor der Öffnung`\)\.toBe\(true\)/);
    // Kein weiterer Bezug des Messorts (kein eigenes nils-probe in der Spec) und keine zweite harte Zeitprüfung.
    expect(spec).not.toMatch(/nils-probe"/);
    expect(spec).not.toMatch(/expect\(summary\.passed|expect\(eventLoopMaxMs\)|expect\(fireLagMaxMs\)/);
  });
});

describe("PR-68 B-1/B-2/B-3/B-5: fail-closed bei nils-probe", () => {
  const run = (spread: number, extra: Partial<S18Run> = {}): S18Run => ({ navigateStartMs: [0, 1, 2, 3, spread], phases: Array(5).fill("REGISTERED"), ...extra });
  const good = summarizeS18(Array.from({ length: 20 }, () => run(8)), 5);
  const m = (extra: Partial<S18Measurement> = {}): S18Measurement => ({ fireLagMaxMs: 10, fireUnmeasuredRuns: [], truncated: false, jobs: 5, spinUnmeasuredRuns: [], ...extra });

  test("B-1: Sondenwerte aus PR-68 werfen; nur ci, lokal, nils-probe gelten; fehlend = lokal", () => {
    for (const value of ["nils_probe", "Nils-Probe", " nils-probe", "nils-probe ", "CI", "local"]) {
      expect(() => messortFrom(value), value).toThrow(/H6_MESSORT unbekannt/);
    }
    expect(["ci", "lokal", "nils-probe"].map((value) => messortFrom(value))).toEqual(["ci", "lokal", "nils-probe"]);
    expect(messortFrom(undefined)).toBe("lokal");
  });

  test("B-2 Sonde: Blockade 300 ms mitten im Feuern, aber Spin/Öffnung/Freigabe fehlen → nicht gemessen → nils-probe rot", () => {
    // 20 Läufe à ~120 s, Messpunkte bei 76 000 ms + Lauf; Blockade 76 005 ms im ersten Lauf zwischen den Messpunkten.
    const runs = Array.from({ length: 20 }, (_, index) => {
      const base = index * 120_000;
      const navigateStartMs = [76_000, 76_002, 76_004, 76_006, 76_008].map((at) => at + base);
      const runMarks: RunMarks = { runStartMs: base, windowsEndMs: base + 500, prepEndMs: base + 5_000, spinStartMs: Number.NaN, openingMs: Number.NaN, releasedMs: Number.NaN, runEndMs: base + 90_000 };
      return { navigateStartMs, marks: runMarks };
    });
    const peak = lagPeak([{ dueMs: 76_005, lagMs: 300 }], runs, false);
    expect(peak.fireUnmeasuredRuns).toHaveLength(20);
    // Ersatz „erster Messpunkt − 1 s“ statt runEndMs: die Blockade liegt sichtbar im Feuerfenster.
    expect(peak.phase).toBe("fire");
    const verdict = s18TimingVerdict("nils-probe", good, m({ fireLagMaxMs: peak.fireMaxMs, fireUnmeasuredRuns: peak.fireUnmeasuredRuns }));
    expect(verdict.failures).toContain("Feuerfenster nicht gemessen (Läufe 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20)");
    expect(verdict.failures).toContain("Ereignisschleife im Feuerfenster 300 ms > 50 ms");
  });

  test("B-2 Sonde: Lauf ohne marks → nicht gemessen; ci nur Information mit Hinweis", () => {
    const runs = [{ navigateStartMs: [76_000, 76_002] }];
    const peak = lagPeak([{ dueMs: 76_001, lagMs: 300 }], runs, false);
    expect(peak).toMatchObject({ phase: "between", fireMaxMs: 0, fireUnmeasuredRuns: [1] });
    expect(s18TimingVerdict("nils-probe", good, m({ fireLagMaxMs: peak.fireMaxMs, fireUnmeasuredRuns: peak.fireUnmeasuredRuns })).failures)
      .toEqual(["Feuerfenster nicht gemessen (Läufe 1)"]);
    const info = s18TimingVerdict("ci", good, m({ fireLagMaxMs: peak.fireMaxMs, fireUnmeasuredRuns: peak.fireUnmeasuredRuns }));
    expect(info).toMatchObject({ failures: [], findings: ["Feuerfenster nicht gemessen (Läufe 1)"] });
  });

  test("B-2: ohne Freigabe fällt der Feuerbeginn nie auf runEndMs, solange Messpunkte da sind", () => {
    const bounds = phaseBounds({ ...marks, spinStartMs: Number.NaN, openingMs: Number.NaN, releasedMs: Number.NaN }, starts);
    expect(bounds.ends.wait).toBe(79_000.5);
    expect(bounds.ends.fire).toBe(81_008.5);
    expect(bounds.fireMeasured).toBe(false);
    // Ganz ohne Anhaltspunkt: leere Feuerphase, ausdrücklich nicht gemessen.
    expect(phaseBounds({ ...marks, spinStartMs: Number.NaN, openingMs: Number.NaN, releasedMs: Number.NaN }, []).fireMeasured).toBe(false);
  });

  test("B-3: nils-probe verlangt genau 5 Aufträge; B-5: truncated ist Befund; beides bei ci nur Information", () => {
    expect(s18TimingVerdict("nils-probe", good, m({ jobs: 1 })).failures).toEqual(["Aufträge je Öffnung 1 ≠ 5"]);
    expect(s18TimingVerdict("nils-probe", good, m({ truncated: true })).failures).toEqual(["Aufzeichnung der Ereignisschleife abgeschnitten (truncated)"]);
    expect(s18TimingVerdict("nils-probe", good, m()).failures).toEqual([]);
    expect(s18TimingVerdict("ci", good, m({ jobs: 1, truncated: true }))).toMatchObject({ failures: [], findings: ["Aufträge je Öffnung 1 ≠ 5", "Aufzeichnung der Ereignisschleife abgeschnitten (truncated)"] });
  });
});

describe("PR-69 B-3: Spin bei nils-probe gemessen und plausibel", () => {
  const good = summarizeS18(Array.from({ length: 20 }, () => ({ navigateStartMs: [0, 1, 2, 3, 8], phases: Array(5).fill("REGISTERED") })), 5);
  const base = { fireLagMaxMs: 10, fireUnmeasuredRuns: [], truncated: false, jobs: 5 };
  const spin = (measured: boolean) => ({ startMs: 1, spinMs: 30, latenessMs: 0, measured });

  test("measured false oder fehlender Spin → Befund; bei nils-probe rot, bei ci nur Information", () => {
    const runs = [{ spins: [spin(true)] }, { spins: [spin(false)] }, {}, { spins: [] }];
    expect(spinUnmeasuredRuns(runs)).toEqual([2, 3, 4]);
    expect(s18TimingVerdict("nils-probe", good, { ...base, spinUnmeasuredRuns: [2, 3, 4] }).failures).toEqual(["Spin nicht gemessen (Läufe 2,3,4)"]);
    expect(s18TimingVerdict("ci", good, { ...base, spinUnmeasuredRuns: [2] })).toMatchObject({ failures: [], findings: ["Spin nicht gemessen (Läufe 2)"] });
    expect(s18TimingVerdict("nils-probe", good, { ...base, spinUnmeasuredRuns: spinUnmeasuredRuns([{ spins: [spin(true)] }]) }).failures).toEqual([]);
  });

  test("Spin-Beginn nach dem ersten Messpunkt → unplausibel: Feuerfenster nicht gemessen, Beginn aus Öffnung − 1 s", () => {
    const starts = [80_000.5, 80_002, 80_004, 80_006, 80_008.5];
    const okMarks: RunMarks = { runStartMs: 1_000, windowsEndMs: 2_000, prepEndMs: 5_000, spinStartMs: 79_970, openingMs: 80_000, releasedMs: 80_000.3, runEndMs: 90_000 };
    expect(phaseBounds(okMarks, starts).fireMeasured).toBe(true);
    const late = phaseBounds({ ...okMarks, spinStartMs: 80_001 }, starts);
    expect(late.fireMeasured).toBe(false);
    expect(late.ends.wait).toBe(79_000);
    // Gleich am ersten Messpunkt ist noch plausibel.
    expect(phaseBounds({ ...okMarks, spinStartMs: 80_000.5 }, starts).fireMeasured).toBe(true);
  });
});

describe("D2: Beginn des Präzisionswartens (observeSpin)", () => {
  test("ohne Weckzeit: meldet rechnerisch Frist − spinLead (auf performance.now()), frühestens den Aufruf, und reicht alles unverändert durch", async () => {
    const seen: number[] = [];
    const samples: SpinSample[] = [];
    const calls: string[] = [];
    const inner = {
      fireAt: () => { calls.push("fireAt"); return 1; },
      current: async () => { calls.push("current"); return null; },
      measure: async () => { calls.push("measure"); return null; },
      waitPrecisely: async (deadline: number) => { calls.push(`wait:${deadline}`); return 0.001; },
      latest: null,
    } as unknown as JobClock;
    const observed = observeSpin(inner, (spin) => { seen.push(spin.startMs); samples.push(spin); });
    const future = (performance.timeOrigin + performance.now() + 5_000) / 1000;
    const before = performance.now();
    expect(await observed.waitPrecisely(future)).toBe(0.001);
    // PR-69 B-1: ausgewertet wird erst nach dem Lauf.
    expect(seen).toEqual([]);
    await observed.settle();
    expect(seen[0]! - (future * 1000 - performance.timeOrigin - clockConfig.spinLead * 1000)).toBeCloseTo(0, 3);
    const past = (performance.timeOrigin + performance.now() - 5_000) / 1000;
    await observed.waitPrecisely(past);
    await observed.settle();
    expect(seen[1]!).toBeGreaterThanOrEqual(before);
    expect(observed.latest).toBeNull();
    expect(calls).toEqual([`wait:${future}`, `wait:${past}`]);
    expect(samples[0]).toMatchObject({ measured: false, latenessMs: 1 });
    expect(samples[0]!.spinMs).toBeCloseTo(clockConfig.spinLead * 1000, 3);
  });

  test("LB-SPIN30: mit spinWakeClock ist der Beginn die echte Weckzeit aus dem groben Schlaf (Frist − spinLead)", async () => {
    let wakeAtMs = 0;
    const inner: Clock = { now: () => 0, sleepUntil: async () => { wakeAtMs = performance.now(); } };
    const wake = spinWakeClock(inner);
    const deadline = (performance.timeOrigin + performance.now() + 5_000) / 1000;
    const service = {
      waitPrecisely: async (frist: number) => { await wake.clock.sleepUntil(frist - clockConfig.spinLead); return 0.0004; },
    } as unknown as JobClock;
    const samples: SpinSample[] = [];
    const observed = observeSpin(service, (spin) => samples.push(spin), wake.wokeAt);
    expect(await observed.waitPrecisely(deadline)).toBe(0.0004);
    await observed.settle();
    expect(samples).toHaveLength(1);
    expect(samples[0]!.measured).toBe(true);
    expect(samples[0]!.startMs).toBeGreaterThanOrEqual(wakeAtMs);
    expect(samples[0]!.startMs - wakeAtMs).toBeLessThan(5);
    expect(samples[0]!.spinMs).toBeCloseTo(deadline * 1000 - performance.timeOrigin - samples[0]!.startMs, 6);
    expect(samples[0]!.latenessMs).toBeCloseTo(0.4, 6);
    // Weckzeit wird je Schlafziel einmal verbraucht.
    expect(wake.wokeAt(deadline - clockConfig.spinLead)).toBeUndefined();
  });

  test("PR-69 B-1: Hüllen geben das innere Promise selbst zurück (kein zusätzlicher Promise-Schritt im Feuerpfad)", async () => {
    const slept = Promise.resolve();
    const inner: Clock = { now: () => 0, sleepUntil: () => slept };
    expect(spinWakeClock(inner).clock.sleepUntil(1)).toBe(slept);
    const waited = Promise.resolve(0.0002);
    const service = { waitPrecisely: () => waited } as unknown as JobClock;
    expect(observeSpin(service, () => undefined).waitPrecisely(1)).toBe(waited);
    // Reihenfolge: Der Aufrufer ist so früh dran wie ohne Hülle; aufgezeichnet wird erst mit settle() nach dem Lauf.
    const order: string[] = [];
    const recorded = observeSpin({ waitPrecisely: () => waited } as unknown as JobClock, () => order.push("record"));
    const plain = Promise.resolve(0);
    await Promise.all([recorded.waitPrecisely(1).then(() => order.push("gate")), plain.then(() => order.push("other"))]);
    expect(order).toEqual(["gate", "other"]);
    await recorded.settle();
    expect(order).toEqual(["gate", "other", "record"]);
    // Abgelehntes Warten: Fehler bleibt beim Aufrufer, die Messung überspringt es.
    const failing = observeSpin({ waitPrecisely: () => Promise.reject(new Error("x")) } as unknown as JobClock, () => order.push("never"));
    await expect(failing.waitPrecisely(1)).rejects.toThrow("x");
    await failing.settle();
    expect(order).not.toContain("never");
  });

  test("PR-69 B-4: geweckt erst nach der Frist → spinMs negativ (kein Spin), Betrag ≈ Verspätung", async () => {
    const deadline = (performance.timeOrigin + performance.now() - 20) / 1000;
    const inner: Clock = { now: () => 0, sleepUntil: async () => undefined };
    const wake = spinWakeClock(inner);
    const service = {
      waitPrecisely: async (frist: number) => { await wake.clock.sleepUntil(frist - clockConfig.spinLead); return (performance.timeOrigin + performance.now()) / 1000 - frist; },
    } as unknown as JobClock;
    const samples: SpinSample[] = [];
    const observedLate = observeSpin(service, (sample) => samples.push(sample), wake.wokeAt);
    await observedLate.waitPrecisely(deadline);
    await observedLate.settle();
    expect(samples[0]!.measured).toBe(true);
    expect(samples[0]!.spinMs).toBeLessThan(-19);
    expect(samples[0]!.latenessMs).toBeGreaterThanOrEqual(20);
    expect(Math.abs(samples[0]!.latenessMs + samples[0]!.spinMs)).toBeLessThan(5);
  });
});

describe("D2: installLagProbe zeichnet Verspätungen mit Zeitpunkt auf", () => {
  const probe = () => (globalThis as typeof globalThis & {
    __h6Lag?: { stop: () => number; samples: () => LagSample[]; truncated: () => boolean };
  }).__h6Lag;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("eine Blockade von 120 ms erscheint als Eintrag mit Zeitpunkt in der Blockade; Gesamtmaximum wie bisher", async (ctx) => {
    const probeStart = performance.now();
    installLagProbe();
    const waitStart = performance.now();
    await wait(30);
    const blockStart = performance.now();
    while (performance.now() < blockStart + 120) { /* blockiert die Ereignisschleife */ }
    const blockEnd = performance.now();
    await wait(30);
    const lag = probe();
    const max = lag?.stop() ?? 0;
    const samples = lag?.samples() ?? [];
    expect(max).toBeGreaterThanOrEqual(90);
    const peak = samples.reduce((best, sample) => (sample.lagMs > best.lagMs ? sample : best), { dueMs: 0, lagMs: 0 });
    expect(Math.round(peak.lagMs * 100) / 100).toBe(max);
    expect(peak.dueMs).toBeLessThanOrEqual(blockEnd);
    expect(lag?.truncated()).toBe(false);
    expect(installLagProbe.toString()).not.toMatch(/eventLoopLimitMs|import|require/);

    // LB-FLAKE-H6 / D-358: Läuft wait(30) mehr als einen Takt zu spät ab, kann der nächste Tick
    // Verdrängung und Blockade zusammen erfassen. Nur ein größerer, separater Peak davor führt zum Skip.
    const waitMs = blockStart - waitStart;
    const delayed = waitMs > 30 + 10;
    const peakEnd = peak.dueMs + peak.lagMs;
    expect(peak.dueMs).toBeGreaterThanOrEqual(delayed ? probeStart : blockStart - 20);
    if (delayed && peakEnd <= blockStart) {
      const blockSample = samples.find(({ dueMs, lagMs }) =>
        dueMs >= probeStart && dueMs <= blockEnd && dueMs + lagMs >= blockEnd && lagMs >= 90);
      if (blockSample && peak.lagMs > blockSample.lagMs) {
        ctx.skip(`nicht aussagekräftig (Überlast): wait(30) dauerte ${waitMs.toFixed(2)} ms, ` +
          `Peak vor der Blockade ${peak.lagMs.toFixed(2)} ms, Blockade-Eintrag ${blockSample.lagMs.toFixed(2)} ms`);
      }
    }
    expect(peakEnd).toBeGreaterThanOrEqual(blockEnd);
  });
});

describe("D1: synchroner Teil von Page.navigate je Auftrag", () => {
  test("erster Sendeaufruf des Auftrags ab seinem Messpunkt; fremde und frühere Aufrufe zählen nicht; NaN ohne Messpunkt", () => {
    const sends = [
      { job: "job-1", startedMs: 10, syncMs: 9 }, // Vorbereitung, vor dem Messpunkt
      { job: "job-1", startedMs: 100.01, syncMs: 2.1234 }, // Page.navigate direkt nach start()
      { job: "job-2", startedMs: 102.2, syncMs: 2.5 },
      { job: "job-1", startedMs: 150, syncMs: 0.2 }, // späterer Befehl
    ];
    expect(navigateSendSyncMs(["job-1", "job-2", "job-3"], [100, 102.2, 104], sends)).toEqual([2.123, 2.5, Number.NaN]);
    expect(navigateSendSyncMs(["job-1"], [Number.NaN], sends)).toEqual([Number.NaN]);
  });

  test("timedTransport misst nur die synchrone Rückkehr und reicht Aufruf, Antwort, Ereignisse und close unverändert durch", async () => {
    const calls: string[] = [];
    let resolveSend: (value: unknown) => void = () => undefined;
    const inner: CdpTransport = {
      send: (method, params) => {
        calls.push(`${method}:${JSON.stringify(params ?? {})}`);
        const until = performance.now() + 15;
        while (performance.now() < until) { /* synchroner Anteil */ }
        return new Promise((resolve) => { resolveSend = resolve; });
      },
      on: (event) => { calls.push(`on:${event}`); return () => { calls.push(`off:${event}`); }; },
      close: async () => { calls.push("close"); },
    };
    const samples: { startedMs: number; syncMs: number }[] = [];
    const timed = timedTransport(inner, (startedMs, syncMs) => samples.push({ startedMs, syncMs }));
    const pending = timed.send("Page.navigate", { url: "http://127.0.0.1:1/x" });
    expect(samples).toHaveLength(1);
    expect(samples[0]!.syncMs).toBeGreaterThanOrEqual(14);
    resolveSend({ frameId: "f", loaderId: "l" });
    expect(await pending).toEqual({ frameId: "f", loaderId: "l" });
    expect(samples).toHaveLength(1);
    timed.on("close", () => undefined)();
    await timed.close();
    expect(calls).toEqual(['Page.navigate:{"url":"http://127.0.0.1:1/x"}', "on:close", "off:close", "close"]);
  });
});
