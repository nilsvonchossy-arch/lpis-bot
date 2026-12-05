import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { hostWired, notWiredReason, waitForHooks } from "./anschluss-status.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import {
  eventLoopLimitMs, fakeSessionBase, installLagProbe, messortFrom, s18Runs, summarizeS18, type H6Hooks, type S18Export, type S18Run,
} from "../gemeinsam/h6-auswertung.js";

/**
 * UI-3-H6-V (OR-SHELL §7.3, AC-10, D-130/D-172, D-203): S18 im Electron-Pfad. 5 Aufträge derselben Öffnung, 20 Läufe.
 * Messpunkt wie OR-S18: Beginn von `Page.navigate` nach `admit` je Auftrag; Grenze 10 ms (20/20). Dazu: Die
 * Ereignisschleife des Hauptprozesses blockiert dabei höchstens 50 ms (Oberfläche bleibt bedienbar).
 *
 * Messort 1 CI Windows (nur Information), Messort 2 Nils' Rechner (`H6_MESSORT=nils-probe`, maßgeblich; Anleitung
 * docs/anleitungen/messung-s18-electron.md). Messexport nach `H6_S18_OUT` (Standard evidence-entwurf/h6-s18-electron.json).
 *
 * Nur mit Electron und `ELECTRON_H6_E2E=1` (P-008); fixme, bis UI-3-ANSCHLUSS den Host in `main.cts` lädt. Voraussetzung
 * im Hauptprozess: `globalThis.__platzhirschH6.s18({ base, jobs })` (`src/testhaken/test-hooks.ts`, `runScheduledJobs`)
 * legt `jobs` Aufträge derselben Öffnung an (Header `x-fake-job`) und liefert je Auftrag den Beginn von `Page.navigate`
 * nach `admit` (ms, `performance.now()` des Hauptprozesses) und die Endphase.
 */
test.fixme(!hostWired, notWiredReason);
test.skip(!process.env.ELECTRON_H6_E2E, "Nur mit Electron und ELECTRON_H6_E2E=1 (P-008)");
test.setTimeout(45 * 60 * 1000);

const jobs = Number(process.env.S18_JOBS ?? 5);
const openingInSec = 75;
const out = process.env.H6_S18_OUT ?? "evidence-entwurf/h6-s18-electron.json";

function scenarioFor(count: number) {
  const base = loadScenario("S18");
  const planPoints = Array.from({ length: count }, (_, index) => ({
    sppId: `9000${String(index + 1).padStart(2, "0")}`, type: "PI", name: `Synthetischer Planpunkt ${index + 1}`,
    groups: [{ lv: `90${String(index + 1).padStart(2, "0")}`, capacity: 25, free: 25, fillCurve: [], waitlist: true }],
  }));
  return { ...base, opensInSec: openingInSec, planPoints, app: { ...base.app, jobPlanPoints: planPoints.map((point) => point.sppId) } } as typeof base;
}

test(`H6 S18: ${jobs} Aufträge derselben Öffnung, ${s18Runs} Läufe → Staffel ≤ 10 ms (20/20), Ereignisschleife ≤ ${eventLoopLimitMs} ms`, async () => {
  const application = await electron.launch({ args: [".", "--h6"], env: { ...process.env, PLATZHIRSCH_TESTNETZ: "sperren" } });
  const runs: S18Run[] = [];
  try {
    await waitForHooks(application, ["__platzhirschH6"]);
    const electronVersion = await application.evaluate(({ app }) => app.getVersion());
    await application.evaluate(installLagProbe);
    for (let index = 0; index < s18Runs; index++) {
      const fake = await startFakeLpis({ scenario: scenarioFor(jobs) });
      try {
        // LB-ESPEC1: Der Lauf wird im Hauptprozess gehalten (globale Referenz) und hat eine Frist. So kann sein Promise
        // nicht still eingesammelt werden; überschreitet er die Frist, nennt der Fehler die letzten Engine-Ereignisse.
        const run = await application.evaluate(async (_electron, options) => {
          const hooks = globalThis.__platzhirschH6;
          if (!hooks) throw new Error("Testhaken __platzhirschH6 fehlt (Host nicht angeschlossen)");
          globalThis.__platzhirschH6Trace = [];
          const scope = globalThis as typeof globalThis & { __h6Pending?: Promise<unknown> };
          const pending = hooks.s18(options);
          scope.__h6Pending = pending;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const overdue = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              const last = (globalThis.__platzhirschH6Trace ?? []).slice(-40).map((entry) => `${entry.atMs} ${entry.event}${entry.phase ? ` ${entry.phase}` : ""}${entry.job ? ` ${entry.job}` : ""}`);
              reject(new Error(`S18-Lauf nach ${options.limitMs} ms nicht fertig; letzte Engine-Ereignisse:\n${last.join("\n")}`));
            }, options.limitMs);
          });
          try {
            return await Promise.race([pending, overdue]);
          } finally {
            clearTimeout(timer);
            scope.__h6Pending = undefined;
          }
        }, { base: fake.baseUrl, sessionBase: await fakeSessionBase(fake.baseUrl), jobs, limitMs: (openingInSec + 120) * 1000 });
        runs.push(run);
        // Je Lauf genau ein Kurs-GET je Auftrag um die Öffnung, keiner davor (wie scheduler.spec.ts).
        const near = fake.getRequests().filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") && Math.abs(entry.relativeToOpeningMs) < 5000);
        expect(near.every((entry) => entry.relativeToOpeningMs >= 0), `Lauf ${index + 1}: nie vor der Öffnung`).toBe(true);
      } finally {
        await fake.close();
      }
    }
    const eventLoopMaxMs = await application.evaluate(() => {
      const probe = (globalThis as typeof globalThis & { __h6Lag?: { stop: () => number } }).__h6Lag;
      return probe ? probe.stop() : Number.POSITIVE_INFINITY;
    });
    const summary = summarizeS18(runs, jobs);
    const report: S18Export = {
      kind: "h6-s18-electron", messort: messortFrom(process.env.H6_MESSORT), platform: `${process.platform}-${process.arch}`,
      electron: electronVersion, jobs, summary, runs, eventLoopMaxMs,
    };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ out, ...summary, eventLoopMaxMs }));
    expect(runs.flatMap((run) => run.phases).every((phase) => phase === "REGISTERED")).toBe(true);
    expect(summary.passed, `Staffel je Lauf: ${summary.spreadsMs.join(", ")} ms`).toBe(true);
    expect(eventLoopMaxMs).toBeLessThanOrEqual(eventLoopLimitMs);
  } finally {
    await application.close();
  }
});
