#!/usr/bin/env node
// Messtabelle LB-T0-3 aus den Rohdaten der Engine-Probe erzeugen (LB-03c).
// Aufruf: node scripts/engine-probe-tabelle.mjs <Commit der Messung>
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const commit = process.argv[2] ?? "unbekannt";
const dir = new URL("../evidence-entwurf/", import.meta.url);

const series = [
  ["a70", "D-037 Auflage 4 (a): Hinweganteil 0,7 bei RTT 200 ms (Hinweg 140 ms, Rückweg 60 ms)", "0–60 ms"],
  ["a30", "D-037 Auflage 4 (a): Hinweganteil 0,3 bei RTT 200 ms (Hinweg 60 ms, Rückweg 140 ms)", "0–60 ms"],
  ["b30", "D-037 Auflage 4 (b): Hinweg ab der Öffnung +30 ms gegenüber der Messung, symmetrische Basis", "später, nie < 0 ms"],
  ["p", "D-037 Präzisierung (a): Verarbeitungszeit 0–15 ms vor dem Date-Stempel", "≥ 0 ms"],
  ["c", "D-037 Auflage 4 (c) / AC-25 T0-3: S01–S04 Standard (PC-Fehler ±2 s, RTT 20–200 ms)", "≥ 95 % in 0–60 ms"],
];

const fmt = (value) => (value === null || value === undefined ? "–" : typeof value === "number" ? String(Math.round(value * 10) / 10) : String(value));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const out = [
  "# LB-T0-3 Engine-Probe (Entwurf, worker-2, LB-03b + LB-03c)\n",
  `- **LB-03c-Messungen auf Commit \`${commit}\`** (HEAD nach Merge e135650, D-037 Präzisierung b, LB-R4 mit BUSY-Fix). Messwerkzeug: \`tests/e2e/engine-probe.spec.ts\` mit \`ENGINE_PROBE=1 ENGINE_PROBE_SERIES=<serie> ENGINE_PROBE_RUNS=10\`; Tabelle: \`node scripts/engine-probe-tabelle.mjs <commit>\`.`,
  "- Aufbau je Lauf: frischer Fake-LPIS (LB-10/LB-13, `openingAlignment: \"exact\"`, `opensInSec: 18`) auf 127.0.0.1, Client im selben Prozess: Playwright-Chromium 1.65.1, `PlaywrightPageAdapter`, `ClockService` (HTTP-Date-HEADs gegen denselben Ursprung, Sekundenkanten-Messung), `fireAt`, `runFireLoop` mit echtem DOM-Klick.",
  "- **Ankunft = `relativeToOpeningMs` des ersten Kurs-GETs nach fireAt laut Server**, erfasst nach dem Hinweg `forwardMs`. `processingMs` = Verarbeitungszeit des Servers vor dem Date-Stempel bei diesem Request.",
  "- Serien a/b/p: **ohne Zeitserver** (nur Web-Uhr), damit Hinweganteil und Verarbeitungszeit auf die geprüfte Schätzung wirken; Szenario S01, PC-Fehler aus der festen Liste bis ±2 s. Serie a: RTT exakt 200 ms; b/p: RTT 20–200 ms ±3 ms. Serie c: S01–S04 mit Szenario-Zeitserver wie in LB-03b (S03 ohne, S04 verworfen).",
  "- Die LB-03b-Messung (40 Läufe auf `f7dc6fb`) steht in der Git-Historie dieser Datei und in `engine-probe-runs.json` (unverändert).\n",
];

const summary = [
  "## Übersicht\n",
  "| Serie | Bedingung | Erwartung | Läufe | Ankunft min / Median / max ms | < 0 ms | 0–60 ms | REGISTERED | inFlight = 1 | Sanftheit |",
  "|---|---|---|---|---|---|---|---|---|---|",
];
const sections = [];
const negative = [];
for (const [key, title, expect] of series) {
  const file = new URL(`engine-probe-${key}.json`, dir);
  if (!existsSync(file)) {
    summary.push(`| ${key} | ${title} | ${expect} | nicht gemessen | – | – | – | – | – | – |`);
    continue;
  }
  const rows = JSON.parse(readFileSync(file, "utf8"));
  const arrivals = rows.map((r) => r.arrivalMs).filter((a) => a !== null);
  const below = rows.filter((r) => r.arrivalMs !== null && r.arrivalMs < 0);
  negative.push(...below.map((r) => [key, r]));
  const n = rows.length;
  const in60 = rows.filter((r) => r.arrivalMs !== null && r.arrivalMs >= 0 && r.arrivalMs <= 60).length;
  const count = (test) => rows.filter(test).length;
  const stats = arrivals.length ? `${fmt(Math.min(...arrivals))} / ${fmt(median(arrivals))} / ${fmt(Math.max(...arrivals))}` : "–";
  summary.push(`| ${key} | ${title} | ${expect} | ${n} | ${stats} | ${below.length} | ${in60}/${n} = ${(100 * in60 / n).toFixed(1)} % | ` +
    `${count((r) => r.result === "REGISTERED")}/${n} | ${count((r) => r.inFlightAtArrival === 1)}/${n} | ${count((r) => r.gentle)}/${n} |`);
  const section = [
    `## Serie ${key}: ${title}\n`, `Erwartung: ${expect}.\n`,
    "| Lauf | Szenario | PC-Fehler ms | RTT ms | Hinweganteil | forwardMs | processingMs | Quelle | Unsicherheit ms | Ankunft ms | 0–60 ms | Fenster | im Fenster | inFlightAtArrival | Ergebnis | Warnungen |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const a = r.arrivalMs;
    section.push(`| ${[r.run, r.scenario, r.pcErrorMs, r.rttMs, r.forwardShare, r.forwardMs, r.processingMs, r.source, r.uncertaintyMs, a,
      a !== null && a >= 0 && a <= 60 ? "ja" : "nein", r.window, r.inWindow ? "ja" : "nein", r.inFlightAtArrival, r.result, r.warnings].map(fmt).join(" | ")} |`);
  }
  sections.push(`${section.join("\n")}\n`);
}

out.push(...summary, "");
out.push(negative.length
  ? `**Ankünfte vor der Öffnung (< 0 ms): ${negative.map(([k, r]) => `Serie ${k} Lauf ${r.run}: ${r.arrivalMs} ms`).join(", ")}** – nicht nachjustiert, Frage an den Orchestrator.\n`
  : "Keine Ankunft vor der Öffnung (< 0 ms) in irgendeiner Serie.\n");
out.push(...sections);
writeFileSync(new URL("LB-T0-3-engine-probe.md", dir), out.join("\n"));
console.log(summary.join("\n"));
if (negative.length) {
  console.log("NEGATIV:", JSON.stringify(negative.map(([k, r]) => [k, r.run, r.arrivalMs])));
}
