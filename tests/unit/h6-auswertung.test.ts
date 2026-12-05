import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import {
  evaluateZ1, hostConnected, installLagProbe, messortFrom, summarizeS18, type ServerRequest, type Z1Report,
} from "../gemeinsam/h6-auswertung.js";

/** UI-3-H6-V: Auswertung der H6-Specs mit synthetischen Daten (die Specs selbst laufen erst nach UI-3-ANSCHLUSS in CI). */
const get = (jobId: string, relativeToOpeningMs: number, method = "GET"): ServerRequest => ({ method, path: "/kdcs/a/b/DLVO", relativeToOpeningMs, jobId });

describe("hostConnected", () => {
  test("heute nicht angeschlossen; ein Import von ../host/engine-host in main.cts hebt das fixme auf, ein Kommentar nicht", () => {
    expect(hostConnected()).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "h6-"));
    try {
      const file = join(dir, "main.cts");
      writeFileSync(file, '// require("../host/engine-host.js")\n/* "../host/engine-host" */\n');
      expect(hostConnected(pathToFileURL(file))).toBe(false);
      writeFileSync(file, 'const { EngineHost } = require("../host/engine-host.js");\n');
      expect(hostConnected(pathToFileURL(file))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evaluateZ1", () => {
  const report = (patch: Partial<Z1Report> = {}): Z1Report => ({
    anchorRelativeToOpeningMs: 600,
    jobs: [
      { id: "job-a", phase: "REGISTERED", gateNavigations: 3, gateInWindowMax: 2 },
      { id: "job-b", phase: "REGISTERED", gateNavigations: 2, gateInWindowMax: 1 },
    ],
    ...patch,
  });
  const requests = [
    get("job-a", -60_000), get("job-a", 700), get("job-a", 800), get("job-b", -30_000), get("job-b", 650),
    get("job-a", 100, "HEAD"), { ...get("job-b", 0), foreign: true as const },
  ];

  test("Server = Gate, Fenster eingehalten → bestanden; HEAD und fremde Anfragen zählen nicht", () => {
    expect(evaluateZ1(report(), requests)).toEqual([]);
  });

  test("Abweichung Server ≠ Gate, fehlender Fensterstart im Gate, kein Anker, falsche Anzahl → je ein Befund", () => {
    expect(evaluateZ1(report(), [...requests, get("job-a", 900)])).toEqual([
      "job-a: Server 4 ≠ Gate 3", "job-a: Server 3 im Fenster > Gate-Zähler 2",
    ]);
    expect(evaluateZ1(report({ anchorRelativeToOpeningMs: Number.NaN }), requests)[0]).toBe("kein Anker");
    expect(evaluateZ1(report({ jobs: report().jobs.slice(0, 1) }), requests)).toContain("erwartet 2 Aufträge, erhalten 1");
    expect(evaluateZ1(report(), [...requests, get("job-x", 0)])).toContain("1 Anfragen unbekannter Aufträge");
  });

  test("mehr als 15 Starts in [A, A + 10 s) → Befund; Starts davor und ab A + 10 s zählen nicht", () => {
    const many = Array.from({ length: 16 }, (_, index) => get("job-a", 600 + index * 100));
    const edges = [get("job-a", 599), get("job-a", 10_600)];
    const result = evaluateZ1(report({ jobs: [
      { id: "job-a", phase: "REGISTERED", gateNavigations: 18, gateInWindowMax: 16 },
      { id: "job-b", phase: "REGISTERED", gateNavigations: 0, gateInWindowMax: 0 },
    ] }), [...many, ...edges]);
    expect(result).toEqual(["job-a: 16 Starts im Fenster > 15"]);
  });
});

describe("summarizeS18", () => {
  const run = (...navigateStartMs: number[]) => ({ navigateStartMs, phases: navigateStartMs.map(() => "REGISTERED") });

  test("20 Läufe je ≤ 10 ms → bestanden; Median und Maximum", () => {
    const runs = Array.from({ length: 20 }, (_, index) => run(100, 101, 102, 103, 100 + (index % 10)));
    const summary = summarizeS18(runs, 5);
    expect(summary).toMatchObject({ runs: 20, withinLimit: 20, passed: true, maxMs: 9 });
    expect(summary.medianMs).toBe(4.5);
  });

  test("ein Lauf über 10 ms, ein fehlender Messpunkt oder weniger als 20 Läufe → nicht bestanden", () => {
    const good = Array.from({ length: 19 }, () => run(0, 1, 2, 3, 4));
    expect(summarizeS18([...good, run(0, 1, 2, 3, 10.01)], 5)).toMatchObject({ withinLimit: 19, passed: false, maxMs: 10.01 });
    expect(summarizeS18([...good, run(0, 1, 2, 3)], 5)).toMatchObject({ withinLimit: 19, passed: false, maxMs: Number.POSITIVE_INFINITY });
    expect(summarizeS18([...good, run(0, 1, 2, 3, Number.NaN)], 5).passed).toBe(false);
    expect(summarizeS18(good, 5)).toMatchObject({ runs: 19, withinLimit: 19, passed: false });
    expect(summarizeS18([...good, run(0, 1, 2, 3, 10)], 5).passed).toBe(true);
  });

  test("Messort nur aus fester Liste", () => {
    expect(messortFrom("nils-probe")).toBe("nils-probe");
    expect(messortFrom("ci")).toBe("ci");
    expect(messortFrom("C:\\Users\\name")).toBe("lokal");
    expect(messortFrom(undefined)).toBe("lokal");
  });
});

describe("installLagProbe (Ereignisschleife)", () => {
  const lag = () => (globalThis as typeof globalThis & { __h6Lag?: { stop: () => number } }).__h6Lag;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("eine Blockade von 120 ms wird gemessen; die Messung ist selbständig (keine Bezüge nach außen)", async () => {
    installLagProbe();
    await wait(30);
    const until = performance.now() + 120;
    while (performance.now() < until) { /* blockiert die Ereignisschleife */ }
    await wait(30);
    const max = lag()?.stop() ?? 0;
    expect(max).toBeGreaterThanOrEqual(90);
    // Selbständig für application.evaluate: keine Importe/Bezeichner aus diesem Modul im Funktionstext.
    expect(installLagProbe.toString()).not.toMatch(/eventLoopLimitMs|import|require/);
  });
});
