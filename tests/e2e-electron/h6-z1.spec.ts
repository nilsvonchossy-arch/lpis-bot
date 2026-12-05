import { _electron as electron, expect, test } from "@playwright/test";
import { hostWired, notWiredReason, waitForHooks } from "./anschluss-status.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { evaluateZ1, fakeSessionBase } from "../gemeinsam/h6-auswertung.js";

/**
 * UI-3-H6-V (OR-SHELL §7.2, D-203): Engine-Host mit Electron-Adapter fährt Z1 (zwei Aufträge, später Anker, wie
 * LB-51 Z1) im Electron-Trockenlauf gegen das Fake-LPIS auf 127.0.0.1 und vergleicht Server- und Gate-Zähler.
 *
 * Läuft nur in CI mit Electron (P-008, LE-032) und `ELECTRON_H6_E2E=1`. Bis UI-3-ANSCHLUSS den Host in `main.cts` lädt,
 * ist der Fall fixme; danach fällt nur diese Bedingung (Marke `hostWired` in `anschluss-status.ts`, D-204).
 * Voraussetzung im Hauptprozess: unter `PLATZHIRSCH_TESTNETZ=sperren` und `--h6` stellt der Host
 * `globalThis.__platzhirschH6.z1({ base, opensAtMs, serverClockOffsetMs })` bereit (`src/testhaken/test-hooks.ts`, `runZ1`). Der Haken legt zwei Aufträge derselben Öffnung an
 * (job-a, job-b, Header `x-fake-job`), lässt den ersten Load von job-a bis nach der Öffnung hängen (später Anker) und
 * liefert je Auftrag Phase, Gate-Starts und höchsten Fensterzähler (`gate.navigate`) sowie den Anker relativ zur Öffnung.
 */
test.fixme(!hostWired, notWiredReason);
test.skip(!process.env.ELECTRON_H6_E2E, "Nur in CI mit ELECTRON_H6_E2E=1 (Electron, P-008)");
test.setTimeout(5 * 60 * 1000);

const openingInSec = 75;

test("H6 Z1: zwei Aufträge, später Anker → Server = Gate je Auftrag, ≤ 15 Starts in [A, A + 10 s)", async () => {
  const base = loadScenario("S18");
  const scenario = { ...base, opensInSec: openingInSec };
  const fake = await startFakeLpis({ scenario });
  const application = await electron.launch({ args: [".", "--h6"], env: { ...process.env, PLATZHIRSCH_TESTNETZ: "sperren" } });
  try {
    await waitForHooks(application, ["__platzhirschH6"]);
    const report = await application.evaluate(async (_electron, options) => {
      const hooks = globalThis.__platzhirschH6;
      if (!hooks) throw new Error("Testhaken __platzhirschH6 fehlt (Host nicht angeschlossen)");
      return hooks.z1(options);
    }, { base: fake.baseUrl, sessionBase: await fakeSessionBase(fake.baseUrl), opensAtMs: fake.opensAtMs, serverClockOffsetMs: scenario.serverClockOffsetMs ?? 0 });
    const problems = evaluateZ1(report, fake.getRequests());
    expect(problems).toEqual([]);
    expect(report.jobs.map((job) => job.phase).every((phase) => phase !== "FIRING")).toBe(true);
    const blocked = await application.evaluate(() => (globalThis.__platzhirschTestnetz ? [...globalThis.__platzhirschTestnetz.blocked] : null));
    expect(blocked).toEqual([]);
  } finally {
    await application.close();
    await fake.close();
  }
});
