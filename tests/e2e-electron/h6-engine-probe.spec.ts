import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { hostWired, notWiredReason, waitForHooks } from "./anschluss-status.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { fakeSessionBase, type ProbeRun } from "../gemeinsam/h6-auswertung.js";

/**
 * UI-3-H6-V (OR-SHELL §7.4, AC-06, D-203): Gerüst für ENGINE_PROBE im Electron-Trockenlauf, **nur informativ**. Die
 * Abnahme von AC-06 bleibt beim vorhandenen Nachweis (tests/e2e/engine-probe.spec.ts). Szenarien S01–S04, je ein Lauf,
 * Export nach `H6_PROBE_OUT` (Standard evidence-entwurf/h6-engine-probe-electron.json).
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

test("H6 ENGINE_PROBE im Electron-Trockenlauf (informativ): Ankunft relativ zur Öffnung je Szenario", async () => {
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
      }));
      try {
        const run = await application.evaluate(async (_electron, options) => {
          const hooks = globalThis.__platzhirschH6;
          if (!hooks) throw new Error("Testhaken __platzhirschH6 fehlt (Host nicht angeschlossen)");
          return hooks.engineProbe(options);
        }, { base: fake.baseUrl, sessionBase: await fakeSessionBase(fake.baseUrl), scenario, jobs });
        // Ankunft der Kurs-Anfragen am Fake relativ zur Öffnung (die Spec liest den Fake selbst).
        const arrivals = fake.getRequests().filter((entry) => entry.method === "GET" && entry.path.includes("DLVO")).map((entry) => entry.relativeToOpeningMs);
        results.push({ scenario: run.scenario, arrivalsRelativeToOpeningMs: arrivals });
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
