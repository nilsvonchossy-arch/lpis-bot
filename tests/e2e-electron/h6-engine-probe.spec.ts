import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { hostConnected, type ProbeRun } from "../gemeinsam/h6-auswertung.js";

/**
 * UI-3-H6-V (OR-SHELL §7.4, AC-06, D-203): Gerüst für ENGINE_PROBE im Electron-Trockenlauf, **nur informativ**. Die
 * Abnahme von AC-06 bleibt beim vorhandenen Nachweis (tests/e2e/engine-probe.spec.ts). Szenarien S01–S04, je ein Lauf,
 * Export nach `H6_PROBE_OUT` (Standard evidence-entwurf/h6-engine-probe-electron.json).
 *
 * Nur mit Electron, `ELECTRON_H6_E2E=1` und `ENGINE_PROBE=1` (P-008); fixme, bis UI-3-ANSCHLUSS den Host in `main.cts`
 * lädt. Voraussetzung im Hauptprozess: `globalThis.__platzhirschH6.engineProbe({ base, scenario, openingInSec })`.
 */
test.fixme(!hostConnected(), "Engine-Host noch nicht in main.cts angeschlossen (UI-3-ANSCHLUSS, Riegel D-069/D-191)");
test.skip(!process.env.ELECTRON_H6_E2E || !process.env.ENGINE_PROBE, "Nur mit Electron, ELECTRON_H6_E2E=1 und ENGINE_PROBE=1 (P-008)");
test.setTimeout(20 * 60 * 1000);

const scenarios = ["S01", "S02", "S03", "S04"] as const;
const openingInSec = 75;
const out = process.env.H6_PROBE_OUT ?? "evidence-entwurf/h6-engine-probe-electron.json";

test("H6 ENGINE_PROBE im Electron-Trockenlauf (informativ): Ankunft relativ zur Öffnung je Szenario", async () => {
  const application = await electron.launch({ args: [".", "--h6"], env: { ...process.env, PLATZHIRSCH_TESTNETZ: "sperren" } });
  const results: ProbeRun[] = [];
  try {
    for (const scenario of scenarios) {
      const fake = await startFakeLpis({ scenario: { ...loadScenario(scenario), opensInSec: openingInSec } });
      try {
        results.push(await application.evaluate(async (_electron, options) => {
          const hooks = globalThis.__platzhirschH6;
          if (!hooks) throw new Error("Testhaken __platzhirschH6 fehlt (Host nicht angeschlossen)");
          return hooks.engineProbe(options);
        }, { base: fake.baseUrl, scenario, openingInSec }));
      } finally {
        await fake.close();
      }
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ kind: "h6-engine-probe-electron", platform: `${process.platform}-${process.arch}`, results }, null, 2)}\n`);
    // Informativ: nur, dass je Szenario Messwerte vorliegen. Bewertet wird im Bericht, nicht hier.
    expect(results.map((result) => result.arrivalsRelativeToOpeningMs.length > 0)).toEqual(scenarios.map(() => true));
  } finally {
    await application.close();
  }
});
