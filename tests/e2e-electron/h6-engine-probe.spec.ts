import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { hostWired, notWiredReason, waitForHooks } from "./anschluss-status.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { clockConfig } from "../../src/core/config.js";
import { fakeSessionBase, type ProbeRun } from "../gemeinsam/h6-auswertung.js";

/**
 * UI-3-H6-V (OR-SHELL §7.4, AC-06, D-203): Gerüst für ENGINE_PROBE im Electron-Trockenlauf, **nur informativ**. Die
 * Abnahme von AC-06 bleibt beim vorhandenen Nachweis (tests/e2e/engine-probe.spec.ts). Szenarien S01–S04, je ein Lauf,
 * Export nach `H6_PROBE_OUT` (Standard evidence-entwurf/h6-engine-probe-electron.json). LB-AC06 (zielvertrag-v002,
 * D-350): zweiter Fall mit dem Standard −2 s, Export nach `H6_PROBE_OUT_VORLAUF`; Abweichung zum Sollzeitpunkt
 * Öffnung + arrivalOffset je Szenario im Export, ebenfalls nur informativ.
 *
 * Nur mit Electron, `ELECTRON_H6_E2E=1` und `ENGINE_PROBE=1` (P-008); fixme, bis UI-3-ANSCHLUSS den Host in `main.cts`
 * lädt. Voraussetzung im Hauptprozess: `globalThis.__platzhirschH6.engineProbe({ base, scenario, jobs })`.
 */
test.fixme(!hostWired, notWiredReason);
test.skip(!process.env.ELECTRON_H6_E2E || !process.env.ENGINE_PROBE, "Nur mit Electron, ELECTRON_H6_E2E=1 und ENGINE_PROBE=1 (P-008)");
test.setTimeout(20 * 60 * 1000);

const scenarios = ["S01", "S02", "S03", "S04"] as const;
const openingInSec = 75;
const out = process.env.H6_PROBE_OUT ?? "evidence-entwurf/h6-engine-probe-electron.json";
const outLead = process.env.H6_PROBE_OUT_VORLAUF ?? "evidence-entwurf/h6-engine-probe-electron-vorlauf.json";

/** Ohne `arrivalOffset` laufen die Aufträge mit +0,02 s (Testhaken); mit Angabe ausdrücklich (−2-s-Stichprobe). */
async function probe(file: string, arrivalOffset?: number) {
  const application = await electron.launch({ args: [".", "--h6"], env: { ...process.env, PLATZHIRSCH_TESTNETZ: "sperren" } });
  const results: ProbeRun[] = [];
  try {
    await waitForHooks(application, ["__platzhirschH6"]);
    for (const scenario of scenarios) {
      const loaded = loadScenario(scenario);
      const fake = await startFakeLpis({ scenario: { ...loaded, opensInSec: openingInSec } });
      // Aufträge des Szenarios: Planpunkt und erste Gruppe (synthetisch, P-003).
      const jobs = (loaded.app?.jobPlanPoints ?? []).map((sppId, index) => ({
        id: `job-${index + 1}`, sppId, lv: loaded.planPoints?.find((point) => point.sppId === sppId)?.groups[0]?.lv ?? "",
        ...(arrivalOffset === undefined ? {} : { arrivalOffset }),
      }));
      try {
        const run = await application.evaluate(async (_electron, options) => {
          const hooks = globalThis.__platzhirschH6;
          if (!hooks) throw new Error("Testhaken __platzhirschH6 fehlt (Host nicht angeschlossen)");
          return hooks.engineProbe(options);
        }, { base: fake.baseUrl, sessionBase: await fakeSessionBase(fake.baseUrl), scenario, jobs });
        // Ankunft der Kurs-Anfragen am Fake relativ zur Öffnung (die Spec liest den Fake selbst).
        const arrivals = fake.getRequests().filter((entry) => entry.method === "GET" && entry.path.includes("DLVO")).map((entry) => entry.relativeToOpeningMs);
        // Erster Fire-Reload: ab T−5 s wie in vorlauf-szenarien (Preflight und Keepalive liegen weit davor).
        const first = arrivals.find((at) => at >= -5_000);
        results.push({
          scenario: run.scenario, arrivalsRelativeToOpeningMs: arrivals,
          ...(arrivalOffset === undefined ? {} : {
            arrivalOffset,
            // AC-06 v002: Sollzeitpunkt = Öffnung + arrivalOffset; Abweichung des ersten Reloads (nur Messwert).
            firstDeviationFromTargetMs: first === undefined ? null : first - arrivalOffset * 1000,
          }),
        });
      } finally {
        await fake.close();
      }
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ kind: "h6-engine-probe-electron", platform: `${process.platform}-${process.arch}`, results }, null, 2)}\n`);
    // Informativ: nur, dass je Szenario Messwerte vorliegen. Bewertet wird im Bericht, nicht hier.
    expect(results.map((result) => result.arrivalsRelativeToOpeningMs.length > 0)).toEqual(scenarios.map(() => true));
  } finally {
    await application.close();
  }
}

test("H6 ENGINE_PROBE im Electron-Trockenlauf (informativ): Ankunft relativ zur Öffnung je Szenario", async () => {
  await probe(out);
});

test("H6 ENGINE_PROBE −2 s (informativ, AC-06 v002 Stichprobe): Abweichung zum Sollzeitpunkt je Szenario", async () => {
  // D-348: Der Fall gilt dem Standard −2 s; ändert sich der Standard (Stufe 2), schlägt diese Prüfung laut fehl.
  expect(clockConfig.arrivalOffset).toBe(-2);
  await probe(outLead, clockConfig.arrivalOffset);
});
