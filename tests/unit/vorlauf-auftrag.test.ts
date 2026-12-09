import { describe, expect, test, vi } from "vitest";
import { adaptiveArrivalOffset, arrivalOffsetIssue, arrivalOffsetRange, fireAt, jobArrivalOffset } from "../../src/core/clock/clock-math.js";
import { clockConfig, engineConfig } from "../../src/core/config.js";
import { Scheduler } from "../../src/core/engine/scheduler.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import type { EngineNotice } from "../../src/core/ports.js";
import { isJobsFile } from "../../src/main/store-app.js";
import { leadText, parseLead } from "../../src/renderer/app/logik.js";
import { texts } from "../../src/renderer/texte.js";
import { validateCommand } from "../../src/shared/ipc-contract.js";

/**
 * LB-VORLAUF (D-346, Nils 09.12.2026, Option c): Standard bleibt +20 ms; `arrivalOffset` je Auftrag −3 s … +20 ms.
 * Feste Sollwerte aus dem Auftrag, nicht aus der Konfiguration übernommen.
 */
const contractMin = -3;
const contractDefault = 0.02;
const sync = { offset: 0, trip: 0, uncertainty: 0 };

describe("Bereich und Standard", () => {
  test("Standard +20 ms (D-346), Bereich −3 s … +20 ms, openingSendLead 3 s", () => {
    expect(clockConfig.arrivalOffset).toBe(contractDefault);
    expect(engineConfig.openingSendLead).toBe(3);
    expect(arrivalOffsetRange).toEqual({ min: contractMin, max: contractDefault });
  });

  test.each([
    [undefined, null], [null, null], [-3, null], [-2, null], [0, null], [0.02, null],
    [-3.001, "too-early"], [-10, "too-early"], [0.021, "too-late"], [1, "too-late"],
    [Number.NaN, "invalid"], [Number.POSITIVE_INFINITY, "invalid"], ["-2", "invalid"],
  ] as const)("arrivalOffsetIssue(%s) = %s", (value, issue) => {
    expect(arrivalOffsetIssue(value)).toBe(issue);
  });

  test("jobArrivalOffset: ohne Angabe Standard, sonst Wert; unzulässig → RangeError (laut)", () => {
    expect(jobArrivalOffset(undefined)).toBe(contractDefault);
    expect(jobArrivalOffset(null)).toBe(contractDefault);
    expect(jobArrivalOffset(-2)).toBe(-2);
    expect(() => jobArrivalOffset(-3.5)).toThrow(RangeError);
    expect(() => jobArrivalOffset(0.5)).toThrow(RangeError);
  });

  test("fireAt nimmt −3 s an (Gegenprobe: mit openingSendLead 1 s würfe schon −2 s), früher wirft", () => {
    expect(fireAt(1000, sync, -3)).toBeCloseTo(997, 9);
    expect(fireAt(1000, sync, -2)).toBeCloseTo(998, 9);
    expect(fireAt(1000, sync)).toBeCloseTo(1000.02, 9);
    expect(() => fireAt(1000, sync, -3.001)).toThrow(RangeError);
  });
});

describe("Scheduler.add prüft den Vorlauf vor jedem Platz", () => {
  const scheduler = (notices: EngineNotice[] = []) => new Scheduler({
    clock: { now: () => 0, sleepUntil: async () => undefined }, session: {} as never, clockService: {} as never,
    createPage: () => ({}) as never, sink: { report: (notice) => void notices.push(notice) },
  });
  const job = (id: string, opensAt: number | null, arrivalOffset?: number) => ({
    id, sppId: id.replace("job-", "90000"), groups: ["9001"], waitlist: "firstChoice" as const,
    opensAt: opensAt === null ? null : exactInstant(opensAt), ...(arrivalOffset === undefined ? {} : { arrivalOffset }),
  });

  test("außerhalb des Bereichs → laut abgelehnt (arrival-offset-too-early / -too-late)", () => {
    const s = scheduler();
    expect(s.add(job("job-1", 2000, -4))).toEqual({ ok: false, error: { code: "invalid-state", details: "arrival-offset-too-early" } });
    expect(s.add(job("job-2", 2000, 0.5))).toEqual({ ok: false, error: { code: "invalid-state", details: "arrival-offset-too-late" } });
  });

  test("gleiche Öffnung, anderer Vorlauf → abgelehnt mit Alarm; gleicher Vorlauf oder andere Öffnung → angenommen", () => {
    const notices: EngineNotice[] = [];
    const s = scheduler(notices);
    expect(s.add(job("job-1", 2000, -2)).ok).toBe(true);
    expect(s.add(job("job-2", 2000))).toEqual({ ok: false, error: { code: "invalid-state", details: "arrival-mismatch" } });
    expect(notices).toContainEqual({ kind: "notify", source: "job", jobId: "job-2", level: "alarm", code: "job.arrival-mismatch" });
    expect(s.add(job("job-3", 2000, -2)).ok).toBe(true);
    expect(s.add(job("job-4", 2060)).ok).toBe(true);
    // Standard ausdrücklich (0,02) und fehlend sind derselbe Vorlauf.
    expect(s.add(job("job-5", 2060, 0.02)).ok).toBe(true);
  });
});

describe("Oberfläche: Feld „Vorlauf (s)“ unter „Erweitert“", () => {
  test.each([
    ["", { ok: true, arrivalOffset: null }],
    ["  ", { ok: true, arrivalOffset: null }],
    ["2", { ok: true, arrivalOffset: -2 }],
    ["1,5", { ok: true, arrivalOffset: -1.5 }],
    ["3", { ok: true, arrivalOffset: -3 }],
    ["0", { ok: true, arrivalOffset: 0 }],
    ["-0,02", { ok: true, arrivalOffset: 0.02 }],
    ["3,1", { ok: false, issue: "too-early" }],
    ["-1", { ok: false, issue: "too-late" }],
    ["zwei", { ok: false, issue: "invalid" }],
    ["2s", { ok: false, issue: "invalid" }],
  ] as const)("parseLead(%j)", (input, expected) => {
    expect(parseLead(input)).toEqual(expected);
  });

  test("leadText zeigt den gespeicherten Wert als Vorlauf; Standard = leer", () => {
    expect(leadText(undefined)).toBe("");
    expect(leadText(null)).toBe("");
    expect(leadText(-2)).toBe("2");
    expect(leadText(-1.5)).toBe("1,5");
    expect(parseLead(leadText(-2.25))).toEqual({ ok: true, arrivalOffset: -2.25 });
  });

  test("jede Meldung hat einen verständlichen Text (P-004)", () => {
    for (const issue of ["invalid", "too-early", "too-late"] as const) expect(texts.app.editor.leadProblems[issue].length).toBeGreaterThan(20);
    expect(texts.app.editor.advanced).toBe("Erweitert");
    expect(texts.app.editor.lead).toBe("Vorlauf (s)");
    // D-347 A2: Grenzen in den Texten stammen aus der Konfiguration (eine Stelle), nicht ein zweites Mal hart.
    expect(texts.app.editor.leadProblems["too-early"]).toContain(`Höchstens ${engineConfig.openingSendLead} Sekunden`);
    expect(texts.app.editor.leadProblems["too-late"]).toContain("−0,02 s (20 ms");
    expect(texts.app.editor.leadHint).toContain(`bis ${engineConfig.openingSendLead} lädt`);
  });
});

describe("IPC-Vertrag und Speicher", () => {
  const draft = { sppId: "900001", groups: ["9001"], waitlist: "firstChoice", opensAt: null };
  test("job.create: Vorlauf im Bereich oder fehlend gültig, außerhalb ungültig", () => {
    expect(validateCommand({ type: "job.create", payload: { draft } }).ok).toBe(true);
    expect(validateCommand({ type: "job.create", payload: { draft: { ...draft, arrivalOffset: -2 } } }).ok).toBe(true);
    expect(validateCommand({ type: "job.create", payload: { draft: { ...draft, arrivalOffset: null } } }).ok).toBe(true);
    for (const bad of [-4, 1, "2", Number.NaN]) {
      expect(validateCommand({ type: "job.create", payload: { draft: { ...draft, arrivalOffset: bad } } })).toEqual({ ok: false, error: "invalid-payload" });
    }
  });

  test("Auftragsdatei: alter Stand ohne Feld und neuer mit Feld gültig, unzulässiger Wert ungültig", () => {
    const stored = {
      id: "job-1", sppId: "900001", title: "X", groups: ["9001"], waitlist: "firstChoice", opensAt: 2000, opensAtSource: "manual",
      armedAt: null, phase: "DRAFT", immediate: false, attention: null, outcome: null,
    };
    expect(isJobsFile({ jobs: [stored] })).toBe(true);
    expect(isJobsFile({ jobs: [{ ...stored, arrivalOffset: -2 }] })).toBe(true);
    expect(isJobsFile({ jobs: [{ ...stored, arrivalOffset: -9 }] })).toBe(false);
  });
});

vi.restoreAllMocks();

describe("D-347 A1: Standard bitgenau wie vor LB-VORLAUF (Formeln aus d29008c)", () => {
  /** d29008c clock-math.ts `fireAt`: opensAt − offset − trip/2 + uncertainty + arrivalOffset (Standard 0,02). */
  const oldFireAt = (opensAt: number, s: { offset: number; trip: number; uncertainty: number }, arrival = 0.02) =>
    opensAt - s.offset - s.trip / 2 + s.uncertainty + arrival;
  /** d29008c `adaptiveArrivalOffset` mit damaligem openingSendLead = 1 s. */
  const oldAdaptive = (sample: { loadTime: number; rtt: number }) =>
    sample.loadTime - sample.rtt <= 1 ? 0.02 : -Math.min(0.5 * sample.loadTime, 2, 1);
  const samples = Array.from({ length: 2000 }, (_, index) => {
    const x = Math.sin(index * 12.9898) * 43_758.5453;
    const frac = (n: number) => n - Math.floor(n);
    return {
      opensAt: 1_765_000_000 + Math.floor(frac(x) * 1e6) + frac(x * 7),
      sync: { offset: (frac(x * 3) - 0.5) * 4, trip: frac(x * 5) * 0.3, uncertainty: frac(x * 11) * 0.5 },
      sample: { loadTime: frac(x * 13) * 40, rtt: frac(x * 17) * 0.2 },
    };
  });

  test("Standardauftrag: fireAt ohne arrivalOffset ist bitgenau (Object.is) wie vorher, in 2000 Stichproben", () => {
    for (const { opensAt, sync: s } of samples) {
      expect(Object.is(fireAt(opensAt, s), oldFireAt(opensAt, s))).toBe(true);
      expect(Object.is(fireAt(opensAt, s, undefined), oldFireAt(opensAt, s))).toBe(true);
    }
  });

  test("adaptiver Fall: Versatz und fireAt bitgenau wie vorher (Obergrenze 1 s bleibt trotz openingSendLead 3 s)", () => {
    const on = { ...clockConfig, adaptiveArrival: true };
    expect(clockConfig.adaptiveMaxLead).toBe(2);
    let capped = 0;
    for (const { opensAt, sync: s, sample } of samples) {
      const now = adaptiveArrivalOffset(sample, on);
      expect(Object.is(now, oldAdaptive(sample))).toBe(true);
      expect(Object.is(fireAt(opensAt, s, now), oldFireAt(opensAt, s, oldAdaptive(sample)))).toBe(true);
      if (now === -1) capped += 1;
    }
    // Die Stichproben treffen den Bereich, in dem openingSendLead 3 s sonst einen größeren Vorlauf ergäbe.
    expect(capped).toBeGreaterThan(100);
    // Ohne Freischaltung: fester Standard.
    expect(adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 })).toBe(0.02);
  });
});
