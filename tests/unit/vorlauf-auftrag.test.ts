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
 * LB-VORLAUF (D-348, Nils 09.12.2026, Option a): Standard −2 s wie von Hand; `arrivalOffset` je Auftrag −3 s … +20 ms.
 * Feste Sollwerte aus dem Auftrag, nicht aus der Konfiguration übernommen.
 */
const contractMin = -3;
const contractDefault = -2;
const contractMax = 0.02;
const sync = { offset: 0, trip: 0, uncertainty: 0 };

describe("Bereich und Standard", () => {
  test("Standard −2 s (D-348), Bereich −3 s … +20 ms (eigene Konstante arrivalOffsetMax), openingSendLead 3 s", () => {
    expect(clockConfig.arrivalOffset).toBe(contractDefault);
    expect(clockConfig.arrivalOffsetMax).toBe(contractMax);
    expect(engineConfig.openingSendLead).toBe(3);
    expect(arrivalOffsetRange).toEqual({ min: contractMin, max: contractMax });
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
    expect(jobArrivalOffset(0.02)).toBe(0.02);
    expect(() => jobArrivalOffset(-3.5)).toThrow(RangeError);
    expect(() => jobArrivalOffset(0.5)).toThrow(RangeError);
  });

  test("fireAt nimmt −3 s an (Gegenprobe: mit openingSendLead 1 s würfe schon −2 s), früher wirft", () => {
    expect(fireAt(1000, sync, -3)).toBeCloseTo(997, 9);
    expect(fireAt(1000, sync, -2)).toBeCloseTo(998, 9);
    expect(fireAt(1000, sync, jobArrivalOffset(undefined))).toBeCloseTo(998, 9);
    expect(fireAt(1000, sync, contractMax)).toBeCloseTo(1000.02, 9);
    // Ohne Angabe: Ankunft am Anker, damit eine Hülle ohne Versatz den Anker nicht verschiebt.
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
    expect(s.add(job("job-1", 2000, 0.02)).ok).toBe(true);
    expect(s.add(job("job-2", 2000))).toEqual({ ok: false, error: { code: "invalid-state", details: "arrival-mismatch" } });
    expect(notices).toContainEqual({ kind: "notify", source: "job", jobId: "job-2", level: "alarm", code: "job.arrival-mismatch" });
    expect(s.add(job("job-3", 2000, 0.02)).ok).toBe(true);
    expect(s.add(job("job-4", 2060)).ok).toBe(true);
    // Standard ausdrücklich (−2) und fehlend sind derselbe Vorlauf (D-348).
    expect(s.add(job("job-5", 2060, -2)).ok).toBe(true);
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
    // PR-70 H3: typografisches Minus wie im Hinweistext (U+2212).
    ["\u22120,02", { ok: true, arrivalOffset: 0.02 }],
    ["\u22121", { ok: false, issue: "too-late" }],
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

  test("PR-70 H3: der Wert aus dem Hinweistext (mit U+2212) lässt sich so eingeben", () => {
    const hinted = /bis \d+ Sekunden; (\S+) heißt/.exec(texts.app.editor.leadHint)?.[1];
    expect(hinted).toBe("\u22120,02");
    expect(parseLead(hinted ?? "")).toEqual({ ok: true, arrivalOffset: 0.02 });
  });

  test("jede Meldung hat einen verständlichen Text (P-004)", () => {
    for (const issue of ["invalid", "too-early", "too-late"] as const) expect(texts.app.editor.leadProblems[issue].length).toBeGreaterThan(20);
    expect(texts.app.editor.advanced).toBe("Erweitert");
    expect(texts.app.editor.lead).toBe("Vorlauf (s)");
    // D-347 A2: Grenzen in den Texten stammen aus der Konfiguration (eine Stelle), nicht ein zweites Mal hart.
    expect(texts.app.editor.leadProblems["too-early"]).toContain(`Höchstens ${engineConfig.openingSendLead} Sekunden`);
    expect(texts.app.editor.leadProblems["too-late"]).toContain("−0,02 s (20 ms");
    expect(texts.app.editor.leadHint).toContain(`bis ${engineConfig.openingSendLead} Sekunden`);
    // D-348 Punkt 5: leeres Feld = Standard 2 s, als Platzhalter sichtbar.
    expect(texts.app.editor.leadPlaceholder).toBe("2");
    expect(texts.app.editor.leadHint).toContain("Platzhirsch lädt 2 Sekunden vor der Öffnung neu");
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

describe("D-347/D-348 A1: ausdrücklich +0,02 s bitgenau wie vor LB-VORLAUF (Formeln aus d29008c); Standard −2 s", () => {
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

  test("Auftrag mit ausdrücklich +0,02 s: fireAt bitgenau (Object.is) wie vorher, in 2000 Stichproben; ohne Angabe −2 s", () => {
    for (const { opensAt, sync: s } of samples) {
      expect(Object.is(fireAt(opensAt, s, 0.02), oldFireAt(opensAt, s))).toBe(true);
      expect(Object.is(fireAt(opensAt, s, clockConfig.arrivalOffsetMax), oldFireAt(opensAt, s))).toBe(true);
      expect(Object.is(fireAt(opensAt, s, jobArrivalOffset(0.02)), oldFireAt(opensAt, s))).toBe(true);
      // Neuer Standardauftrag (ohne Angabe): −2 s.
      expect(Object.is(fireAt(opensAt, s, jobArrivalOffset(undefined)), oldFireAt(opensAt, s, -2))).toBe(true);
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
    // Ohne Freischaltung: +20 ms wie vorher; weder openingSendLead 3 s noch Standard −2 s (D-348) ändern den Modus.
    expect(adaptiveArrivalOffset({ loadTime: 30, rtt: 0.05 })).toBe(0.02);
    expect(adaptiveArrivalOffset(null, on)).toBe(0.02);
  });
});

describe("D-349 A1: Standard −2 s schaltet den adaptiven Pfad nicht ein und hebt sein Limit nicht", () => {
  test("Konfiguration: adaptiv aus, adaptiveMaxLead 2 s und adaptiveSendLead 1 s unverändert", () => {
    expect(clockConfig.arrivalOffset).toBe(-2);
    expect(clockConfig.adaptiveArrival).toBe(false);
    expect(clockConfig.adaptiveMaxLead).toBe(2);
    expect(clockConfig.adaptiveSendLead).toBe(1);
  });

  test("ohne Freischaltung: Ergebnis immer +20 ms, auch bei Messwerten, die sonst einen Vorlauf ergäben (kein stilles Einschalten)", () => {
    for (const loadTime of [0, 0.5, 1.5, 3, 10, 40]) {
      expect(adaptiveArrivalOffset({ loadTime, rtt: 0.05 })).toBe(clockConfig.arrivalOffsetMax);
    }
  });

  test("mit Freischaltung: Vorlauf nie größer als min(adaptiveMaxLead, adaptiveSendLead) = 1 s, also nie der Standard 2 s", () => {
    const on = { ...clockConfig, adaptiveArrival: true };
    const cap = Math.min(clockConfig.adaptiveMaxLead, clockConfig.adaptiveSendLead);
    for (let loadTime = 0; loadTime <= 60; loadTime += 0.25) {
      const value = adaptiveArrivalOffset({ loadTime, rtt: 0.05 }, on);
      expect(value).toBeGreaterThanOrEqual(-cap);
      expect(value).toBeGreaterThan(clockConfig.arrivalOffset);
    }
  });

  test("Auftragspfad: Standard kommt nur aus jobArrivalOffset; kein Quellcode außerhalb von clock-math nutzt den adaptiven Modus", async () => {
    expect(jobArrivalOffset(undefined)).toBe(clockConfig.arrivalOffset);
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|cts|mts)$/.test(name)) files.push(path);
      }
    };
    walk("src");
    expect(files.length).toBeGreaterThan(50);
    const users = files.filter((file) => !file.endsWith(join("clock", "clock-math.ts")) && !file.endsWith("config.ts") &&
      /adaptiveArrivalOffset|adaptiveArrival\b|adaptiveMaxLead|adaptiveSendLead/.test(readFileSync(file, "utf8")));
    expect(users).toEqual([]);
  });
});

describe("D-349 A2: +0,02 s steht genau einmal in der Konfiguration", () => {
  test("safetyMargin liest arrivalOffsetMax; die Zahl 0.02 kommt in config.ts nur einmal vor", async () => {
    expect(clockConfig.safetyMargin).toBe(clockConfig.arrivalOffsetMax);
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/core/config.ts", "utf8").split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join("\n");
    expect(source.match(/\b0\.02\b/g)).toHaveLength(1);
    expect(source).toMatch(/arrivalOffset: -2,\s*\n(?:\s*(?:\/\*\*|\*).*\n)*\s*arrivalOffsetMax: 0\.02,/);
  });
});
