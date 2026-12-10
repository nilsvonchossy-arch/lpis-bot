/**
 * UI-3-H6-V (OR-SHELL §7.2–7.4, D-203): Vertrag der H6-Testhaken und reine Auswertung, ohne Electron testbar.
 *
 * Die Specs unter `tests/e2e-electron/h6-*.spec.ts` starten Electron mit `--h6` und dem Testschalter
 * `PLATZHIRSCH_TESTNETZ=sperren` (nur Loopback, P-001). Nach UI-3-ANSCHLUSS stellt der Hauptprozess unter genau diesem
 * Schalter `globalThis.__platzhirschH6` bereit (Form: `H6Hooks`). Die Auswertung hier ist schon jetzt mit synthetischen
 * Daten getestet (`tests/unit/h6-auswertung.test.ts`); nach dem Anschluss stellt der Anschluss-Commit die Marke `hostWired` um (D-204).
 */

/** Anfrage, wie das Fake-LPIS sie aufzeichnet (Ausschnitt aus `RequestRecord`). */
export interface ServerRequest {
  readonly method: string;
  readonly path: string;
  readonly relativeToOpeningMs: number;
  readonly jobId?: string;
  readonly keepalive?: boolean;
  readonly foreign?: true;
}

/** Ergebnis des Z1-Haken je Auftrag: Gate-Starts gesamt und der höchste Fensterzähler des Gates (`gate.navigate`). */
export interface Z1Job {
  readonly id: string;
  readonly phase: string;
  readonly gateNavigations: number;
  readonly gateInWindowMax: number;
  /** UI-3-ANSCHLUSS: Zulassungszeitpunkte der Gate-Starts auf der Engine-Uhr (ms), in Reihenfolge. */
  readonly gateStartsEngineMs?: readonly number[];
}

export interface Z1Report {
  /**
   * Anker A relativ zur Öffnung (ms), über die gemessene Uhr umgerechnet. Die Date-Kopfzeile hat nur Sekunden; liegt
   * `anchorEngineMs` mit den Gate-Starts vor, rechnet `evaluateZ1` den Anker genauer über die Paare Gate-Start ↔
   * Server-Ankunft um (`anchorFromPairs`).
   */
  readonly anchorRelativeToOpeningMs: number;
  /** UI-3-ANSCHLUSS: Anker A auf der Engine-Uhr (ms). */
  readonly anchorEngineMs?: number;
  readonly jobs: readonly Z1Job[];
}

/**
 * UI-3-ANSCHLUSS: Anker relativ zur Öffnung über die Paare i-ter Gate-Start ↔ i-te Server-Ankunft je Auftrag
 * (Median der Versätze Server − Engine, ms). Genauer als der Uhrabgleich über die Date-Kopfzeile (Sekunden), weil der
 * Versatz nur noch die Laufzeit zum Fake enthält (wenige ms). Ohne Paare `null`.
 */
export function anchorFromPairs(report: Z1Report, requests: readonly ServerRequest[]): number | null {
  if (report.anchorEngineMs === undefined) return null;
  const shifts: number[] = [];
  for (const job of report.jobs) {
    const server = jobRequests(requests, job.id);
    const starts = job.gateStartsEngineMs ?? [];
    if (starts.length !== server.length) continue;
    starts.forEach((at, index) => shifts.push((server[index]?.relativeToOpeningMs ?? Number.NaN) - at));
  }
  const valid = shifts.filter(Number.isFinite);
  return valid.length === 0 ? null : report.anchorEngineMs + median(valid);
}

/** Ein S18-Lauf: Beginn von `Page.navigate` nach `admit` je Auftrag (ms auf der monotonen Uhr des Hauptprozesses). */
export interface S18Run {
  readonly navigateStartMs: readonly number[];
  readonly phases: readonly string[];
  /** LB-ESPEC5 (D1): synchroner Teil von `Page.navigate` je Auftrag (ms, Hauptprozess). */
  readonly sendSyncMs?: readonly number[];
  /** LB-ESPEC5 (D2): Abschnittsgrenzen (ms, `performance.now()` des Hauptprozesses). */
  readonly marks?: RunMarks;
  /** LB-SPIN30: Präzisionswarten des Laufs (Spin Weckzeit bis Frist, Verspätung; ms), nur Information. */
  readonly spins?: readonly SpinSample[];
  /** PR-68 B-3: Kurs-GETs je Auftrag um die Öffnung (±5 s), nur Information (Erwartung 1). */
  readonly courseGetsNearOpening?: readonly number[];
  /** LB-ESPEC5 (D2): größte Blockade der Ereignisschleife je Abschnitt dieses Laufs (ms). */
  readonly lag?: LagSections;
}

/** LB-ESPEC5 (D2): Zeitmarken eines Laufs, Form aus dem Testhaken. */
export type { RunMarks, SpinSample } from "../../src/testhaken/test-hooks.js";
import type { RunMarks, SpinSample } from "../../src/testhaken/test-hooks.js";

export interface ProbeRun {
  readonly scenario: string;
  /** Ankunft der Kurs-Anfragen am Fake relativ zur Öffnung (ms). */
  readonly arrivalsRelativeToOpeningMs: readonly number[];
  /** LB-AC06 (D-350): Ankunftsversatz der Aufträge (s) und Abweichung des ersten Reloads zum Sollzeitpunkt (ms). */
  readonly arrivalOffset?: number;
  readonly firstDeviationFromTargetMs?: number | null;
}

/**
 * Testhaken des Hosts im Hauptprozess (nur unter Testschalter und `--h6`): seit UI-3-ANSCHLUSS der Typ aus
 * `src/testhaken/test-hooks-electron.ts` (dort auch `declare global`). ENGINE_PROBE liefert nur die Phasen; die Ankunft
 * am Fake liest die Spec selbst (`fake.getRequests()`).
 */
export type { TestHooks as H6Hooks } from "../../src/testhaken/test-hooks-electron.js";

/** AC-08: höchstens 15 Navigationen je Auftrag in [A, A + 10 s). */
export const navigationsPerWindow = 15;
export const windowMs = 10_000;
/** AC-10, fester Sollwert (nie aus der Konfiguration). */
export const fireSpreadLimitMs = 10;
/** OR-SHELL §7.3: Die Oberfläche bleibt bedienbar, die Ereignisschleife des Hauptprozesses blockiert höchstens so lange. */
export const eventLoopLimitMs = 50;
export const s18Runs = 20;

/** Kurs-Anfragen eines Auftrags: alles mit Auftragskennung, außer HEAD (Uhr-Stichprobe) und fremden Anfragen. */
function jobRequests(requests: readonly ServerRequest[], id: string): ServerRequest[] {
  return requests.filter((entry) => entry.jobId === id && entry.method !== "HEAD" && entry.foreign !== true);
}

/**
 * Z1 im Electron-Pfad (OR-SHELL §7.2, wie LB-51 Z1): Server- und Gate-Zähler stimmen je Auftrag überein, je Auftrag
 * höchstens 15 Starts in [A, A + 10 s), und kein Fensterstart fehlt im Gate. Leere Liste = bestanden.
 */
export function evaluateZ1(report: Z1Report, requests: readonly ServerRequest[]): string[] {
  const problems: string[] = [];
  const anchor = anchorFromPairs(report, requests) ?? report.anchorRelativeToOpeningMs;
  if (!Number.isFinite(anchor)) problems.push("kein Anker");
  if (report.jobs.length !== 2) problems.push(`erwartet 2 Aufträge, erhalten ${report.jobs.length}`);
  for (const job of report.jobs) {
    const server = jobRequests(requests, job.id);
    if (server.length !== job.gateNavigations) {
      problems.push(`${job.id}: Server ${server.length} ≠ Gate ${job.gateNavigations}`);
    }
    const inWindow = server.filter((entry) => entry.relativeToOpeningMs >= anchor && entry.relativeToOpeningMs < anchor + windowMs).length;
    if (inWindow > navigationsPerWindow) problems.push(`${job.id}: ${inWindow} Starts im Fenster > ${navigationsPerWindow}`);
    if (inWindow > job.gateInWindowMax) problems.push(`${job.id}: Server ${inWindow} im Fenster > Gate-Zähler ${job.gateInWindowMax}`);
  }
  const foreign = requests.filter((entry) => entry.jobId !== undefined && !report.jobs.some((job) => job.id === entry.jobId));
  if (foreign.length > 0) problems.push(`${foreign.length} Anfragen unbekannter Aufträge`);
  return problems;
}

export interface S18Summary {
  readonly runs: number;
  readonly spreadsMs: readonly number[];
  readonly medianMs: number;
  readonly maxMs: number;
  readonly withinLimit: number;
  /** Abnahme D-130/D-172: 20/20 Läufe mit Staffel ≤ 10 ms, alle Läufe mit genau `jobs` Messpunkten. */
  readonly passed: boolean;
}

const round = (value: number) => Math.round(value * 100) / 100;

function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] ?? Number.NaN : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Staffel je Lauf = letzter minus erster Beginn von `Page.navigate`; ein Lauf mit fehlendem Messpunkt gilt als verfehlt. */
export function summarizeS18(runs: readonly S18Run[], jobs: number): S18Summary {
  const spreads = runs.map((run) => {
    const times = run.navigateStartMs;
    if (times.length !== jobs || !times.every(Number.isFinite)) return Number.POSITIVE_INFINITY;
    return round(Math.max(...times) - Math.min(...times));
  });
  const finite = spreads.filter(Number.isFinite);
  const withinLimit = spreads.filter((spread) => spread <= fireSpreadLimitMs).length;
  return {
    runs: runs.length,
    spreadsMs: spreads,
    medianMs: round(median(finite)),
    maxMs: finite.length === spreads.length ? Math.max(...spreads) : Number.POSITIVE_INFINITY,
    withinLimit,
    passed: runs.length === s18Runs && withinLimit === s18Runs,
  };
}

/**
 * Selbständige Messfunktion für die Ereignisschleife, zum Übergeben an `application.evaluate` (läuft im Hauptprozess,
 * darf deshalb nichts von außen verwenden). Ein Intervall von 10 ms misst die größte Verspätung; `stop` liefert sie.
 *
 * LB-ESPEC5 (D2): Zusätzlich wird jede Verspätung ab `sampleFromMs` mit ihrem Fälligkeitszeitpunkt aufgezeichnet
 * (`dueMs` = letzter Takt + 10 ms, `performance.now()`; die Blockade lag zwischen `dueMs` und dem verspäteten Takt).
 * Höchstens `sampleLimit` Einträge; danach `truncated`. Das Gesamtmaximum (`stop`) bleibt unverändert.
 */
export function installLagProbe(): void {
  const target = globalThis as typeof globalThis & {
    __h6Lag?: { max: number; stop: () => number; samples: () => { dueMs: number; lagMs: number }[]; truncated: () => boolean };
  };
  const step = 10;
  const sampleFromMs = 2;
  const sampleLimit = 200_000;
  const samples: { dueMs: number; lagMs: number }[] = [];
  let truncated = false;
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - last - step;
    max = Math.max(max, lag);
    if (lag >= sampleFromMs) {
      if (samples.length < sampleLimit) samples.push({ dueMs: last + step, lagMs: lag });
      else truncated = true;
    }
    last = now;
  }, step);
  target.__h6Lag = {
    get max() { return max; },
    stop: () => {
      clearInterval(timer);
      return Math.max(0, Math.round(max * 100) / 100);
    },
    samples: () => samples.slice(),
    truncated: () => truncated,
  };
}

/** LB-ESPEC5 (D2): eine aufgezeichnete Verspätung der Ereignisschleife (siehe `installLagProbe`). */
export interface LagSample {
  readonly dueMs: number;
  readonly lagMs: number;
}

/**
 * LB-ESPEC5 (D2, D-326/OR-ESPEC Frage 2): Phasen eines Laufs. Das harte Messfenster der Grenze 50 ms ist `fire`:
 * Beginn des frühesten Präzisionswartens (`spinStartMs`), ersatzweise Öffnung − 1 s, bis letzter Messpunkt + 1 s.
 * - `windows`: Laufbeginn bis alle Auftragsfenster angelegt
 * - `prepare`: bis Ende des letzten Loads vor der Freigabe (Login, Vorbereitungs-Loads)
 * - `wait`: bis Beginn des Feuerfensters (Uhrabgleich, grobes Warten)
 * - `fire`: Feuerfenster
 * - `teardown`: danach bis Laufende (Klick-Ergebnis, Abbau)
 */
export type LagPhase = "windows" | "prepare" | "wait" | "fire" | "teardown";
export const lagPhases: readonly LagPhase[] = ["windows", "prepare", "wait", "fire", "teardown"];

/** Rand des Feuerfensters um die Öffnung bzw. den letzten Messpunkt (OR-ESPEC Frage 2). */
export const fireWindowMarginMs = 1_000;

export interface PhaseBounds {
  readonly start: number;
  /** Phasenende je Phase (exklusiv, außer `fire` inklusiv); monoton. */
  readonly ends: Readonly<Record<LagPhase, number>>;
  /**
   * PR-68 B-2: Feuerfenster gemessen = Beginn aus Spin oder Öffnung (nicht nur aus dem Ersatz Freigabe − 1 s) und das
   * Fenster ist positiv lang. Sonst „nicht gemessen“ (Befund bei nils-probe), nie still 0 ms.
   */
  readonly fireMeasured: boolean;
}

/** Monotone Phasengrenzen eines Laufs; fehlende Marken lassen die Phase leer. */
export function phaseBounds(marks: RunMarks, navigateStartMs: readonly number[]): PhaseBounds {
  const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
  const starts = navigateStartMs.filter(Number.isFinite);
  // PR-69 B-3 (PR-68b B-6): Ein Spin-Beginn nach dem ersten Messpunkt ist unplausibel → nicht verwenden, nicht gemessen.
  const spinFinite = Number.isFinite(marks.spinStartMs);
  const spinPlausible = !spinFinite || starts.length === 0 || marks.spinStartMs <= Math.min(...starts);
  const spinOk = spinFinite && spinPlausible;
  const anchored = spinOk || Number.isFinite(marks.openingMs);
  // Ersatzkette ohne Fall auf runEndMs (PR-68 B-2): Spin → Öffnung − 1 s → Freigabe − 1 s → erster Messpunkt − 1 s.
  const fireStartRaw = spinOk ? marks.spinStartMs
    : Number.isFinite(marks.openingMs) ? marks.openingMs - fireWindowMarginMs
    : Number.isFinite(marks.releasedMs) ? marks.releasedMs - fireWindowMarginMs
    : starts.length > 0 ? Math.min(...starts) - fireWindowMarginMs : Number.NaN;
  const fireEndRaw = starts.length > 0 ? Math.max(...starts) + fireWindowMarginMs
    : Number.isFinite(marks.releasedMs) ? marks.releasedMs + fireWindowMarginMs : Number.NaN;
  const clamp = (value: number, low: number) => Math.min(Math.max(value, low), marks.runEndMs);
  // Ohne jeden Anhaltspunkt keine Feuerphase (leer am Laufende), dann aber ausdrücklich nicht gemessen.
  const fireStart = Number.isFinite(fireStartRaw) ? clamp(fireStartRaw, marks.runStartMs) : marks.runEndMs;
  const windows = Math.min(clamp(finite(marks.windowsEndMs, marks.runStartMs), marks.runStartMs), fireStart);
  const prepare = Math.min(clamp(finite(marks.prepEndMs, windows), windows), fireStart);
  const fire = Number.isFinite(fireEndRaw) ? clamp(fireEndRaw, fireStart) : fireStart;
  return {
    start: marks.runStartMs, ends: { windows, prepare, wait: fireStart, fire, teardown: marks.runEndMs },
    fireMeasured: anchored && spinPlausible && fire > fireStart,
  };
}

/** Phase eines Zeitpunkts in einem Lauf, oder null außerhalb des Laufs. */
export function lagPhaseOf(atMs: number, bounds: PhaseBounds): LagPhase | null {
  if (!(atMs >= bounds.start && atMs <= bounds.ends.teardown)) return null;
  if (atMs < bounds.ends.windows) return "windows";
  if (atMs < bounds.ends.prepare) return "prepare";
  if (atMs < bounds.ends.wait) return "wait";
  if (atMs <= bounds.ends.fire) return "fire";
  return "teardown";
}

/** Größte Verspätung einer Phase (ms) mit Zeitpunkt (`dueMs`, NaN ohne Eintrag ab 2 ms). */
export interface PhaseLag {
  readonly maxMs: number;
  readonly atMs: number;
}

export type LagSections = Readonly<Record<LagPhase, PhaseLag>>;

/** Maximum je Phase eines Laufs, jeweils mit Zeitpunkt. */
export function lagSections(samples: readonly LagSample[], marks: RunMarks, navigateStartMs: readonly number[]): LagSections {
  const bounds = phaseBounds(marks, navigateStartMs);
  const best: Record<LagPhase, LagSample | null> = { windows: null, prepare: null, wait: null, fire: null, teardown: null };
  for (const sample of samples) {
    const phase = lagPhaseOf(sample.dueMs, bounds);
    if (phase !== null && (best[phase] === null || sample.lagMs > (best[phase]?.lagMs ?? 0))) best[phase] = sample;
  }
  const out = (sample: LagSample | null): PhaseLag => (sample === null ? { maxMs: 0, atMs: Number.NaN } : { maxMs: round(sample.lagMs), atMs: round(sample.dueMs) });
  return { windows: out(best.windows), prepare: out(best.prepare), wait: out(best.wait), fire: out(best.fire), teardown: out(best.teardown) };
}

/** LB-ESPEC5 (D2): Gesamtmaximum mit Lauf und Phase, Maximum im Feuerfenster über alle Läufe und außerhalb der Läufe. */
export interface LagPeak {
  readonly maxMs: number;
  /** Fälligkeitszeitpunkt (ms, `performance.now()` des Hauptprozesses); NaN ohne Aufzeichnung. */
  readonly atMs: number;
  readonly run: number | null;
  readonly phase: LagPhase | "between" | null;
  /** Größtes Maximum der Phase `fire` über alle Läufe (Messfenster der Grenze 50 ms). */
  readonly fireMaxMs: number;
  /** PR-68 B-2: Läufe (1…n), deren Feuerfenster nicht gemessen ist (fehlende `marks`, kein Spin/keine Öffnung, leer). */
  readonly fireUnmeasuredRuns: readonly number[];
  /** Größte Verspätung außerhalb aller Läufe (Spec-Seite: Fake starten, Auswertung). */
  readonly betweenRunsMs: number;
  readonly samples: number;
  readonly truncated: boolean;
}

export function lagPeak(samples: readonly LagSample[], runs: readonly { readonly marks?: RunMarks; readonly navigateStartMs: readonly number[] }[], truncated: boolean): LagPeak {
  const bounds = runs.map((run) => (run.marks ? phaseBounds(run.marks, run.navigateStartMs) : null));
  const locate = (atMs: number): { run: number | null; phase: LagPhase | "between" } => {
    for (const [index, entry] of bounds.entries()) {
      const phase = entry === null ? null : lagPhaseOf(atMs, entry);
      if (phase !== null) return { run: index + 1, phase };
    }
    return { run: null, phase: "between" };
  };
  let peak: LagSample | null = null;
  let between = 0;
  let fire = 0;
  for (const sample of samples) {
    if (peak === null || sample.lagMs > peak.lagMs) peak = sample;
    const where = locate(sample.dueMs);
    if (where.phase === "between") between = Math.max(between, sample.lagMs);
    if (where.phase === "fire") fire = Math.max(fire, sample.lagMs);
  }
  const where = peak === null ? { run: null, phase: null } : locate(peak.dueMs);
  const fireUnmeasuredRuns = bounds.flatMap((entry, index) => (entry === null || !entry.fireMeasured ? [index + 1] : []));
  return {
    maxMs: peak === null ? 0 : round(peak.lagMs), atMs: peak === null ? Number.NaN : round(peak.dueMs),
    run: where.run, phase: where.phase, fireMaxMs: round(fire), fireUnmeasuredRuns, betweenRunsMs: round(between),
    samples: samples.length, truncated,
  };
}

/** Kennzeichnung der Werte außerhalb des maßgeblichen Messorts (D-326, OR-SHELL §7.3). */
export const informationLabel = "Information, nicht maßgeblich (OR-SHELL §7.3)";

/**
 * D-326 (OR-ESPEC Frage 1, Messort (b)): Befunde der Zeitkriterien von S18. Hart, also Fehlschlag der Spec, nur bei
 * `nils-probe` (maßgeblicher Messort). Bei `ci` und `lokal` sind dieselben Befunde nur Information (Export, Konsole).
 * Grenzen unverändert: 20/20 Läufe mit Staffel ≤ 10 ms (`summary.passed`, D-130/D-172) und Ereignisschleife ≤ 50 ms im
 * Feuerfenster (`fireLagMaxMs`, OR-SHELL §5/§7.3).
 */
/** Auftragszahl je Öffnung für S18 (D-130/D-172, E-031); fest, nie aus `S18_JOBS`. */
export const s18JobCount = 5;

/** Messwerte zum Urteil: Feuerfenster, ob es gemessen ist, ob die Aufzeichnung vollständig ist, Auftragszahl. */
export interface S18Measurement {
  readonly fireLagMaxMs: number;
  readonly fireUnmeasuredRuns: readonly number[];
  readonly truncated: boolean;
  readonly jobs: number;
  /** PR-69 B-3: Läufe (1…n) ohne gemessenen Spin (kein `spins`-Eintrag oder `measured: false`). */
  readonly spinUnmeasuredRuns: readonly number[];
}

/** PR-69 B-3: Läufe (1…n), deren Präzisionswarten nicht gemessen ist (fehlt oder rechnerischer Ersatz). */
export function spinUnmeasuredRuns(runs: readonly Pick<S18Run, "spins">[]): number[] {
  return runs.flatMap((run, index) => (run.spins && run.spins.length > 0 && run.spins.every((spin) => spin.measured) ? [] : [index + 1]));
}

export function s18TimingVerdict(messort: S18Export["messort"], summary: S18Summary, measurement: S18Measurement): {
  readonly binding: boolean;
  readonly findings: readonly string[];
  /** Befunde, an denen die Spec scheitert (leer außer bei `nils-probe`). */
  readonly failures: readonly string[];
  readonly label: string;
} {
  const findings: string[] = [];
  const { fireLagMaxMs, fireUnmeasuredRuns, truncated, jobs, spinUnmeasuredRuns: spinless } = measurement;
  // PR-68 B-3: Die Grenze gilt für 5 Aufträge je Öffnung; mit weniger wäre die Staffel trivial klein.
  if (jobs !== s18JobCount) findings.push(`Aufträge je Öffnung ${jobs} ≠ ${s18JobCount}`);
  if (!summary.passed) findings.push(`Staffel ${summary.withinLimit}/${s18Runs} ≤ ${fireSpreadLimitMs} ms (Läufe ${summary.runs})`);
  // PR-68 B-2: Ein nicht gemessenes Feuerfenster ist ein Befund, nie 0 ms.
  if (fireUnmeasuredRuns.length > 0) findings.push(`Feuerfenster nicht gemessen (Läufe ${fireUnmeasuredRuns.join(",")})`);
  if (!(fireLagMaxMs <= eventLoopLimitMs)) findings.push(`Ereignisschleife im Feuerfenster ${fireLagMaxMs} ms > ${eventLoopLimitMs} ms`);
  // PR-68 B-5: abgeschnittene Aufzeichnung kann späte Feuerfenster-Proben verschweigen.
  if (truncated) findings.push("Aufzeichnung der Ereignisschleife abgeschnitten (truncated)");
  // PR-69 B-3: rechnerischer Spin-Beginn (measured false) ist bei nils-probe kein gültiger Feuerfenster-Beginn.
  if (spinless.length > 0) findings.push(`Spin nicht gemessen (Läufe ${spinless.join(",")})`);
  const binding = messort === "nils-probe";
  return { binding, findings, failures: binding ? findings : [], label: binding ? "maßgeblich (nils-probe)" : informationLabel };
}

/** Messdatei (S18, Messort 1 CI oder 2 `nils-probe`): nur Zahlen, Phasen und Umgebung, keine personenbezogenen Daten (P-003). */
export interface S18Export {
  readonly kind: "h6-s18-electron";
  readonly messort: "ci" | "nils-probe" | "lokal";
  readonly platform: string;
  readonly electron: string;
  readonly jobs: number;
  readonly summary: S18Summary;
  readonly runs: readonly S18Run[];
  readonly eventLoopMaxMs: number;
  /** LB-ESPEC5 (D2): Lage des Gesamtmaximums, Maximum im Feuerfenster und außerhalb der Läufe (nur Zahlen). */
  readonly eventLoopPeak?: LagPeak;
  /** D-326: Zeitkriterien maßgeblich (nils-probe) oder Information, mit Befunden. */
  readonly timing?: { readonly label: string; readonly binding: boolean; readonly findings: readonly string[] };
}

/**
 * Messort aus `H6_MESSORT` (D-326, PR-68 B-1): fail-closed. Gültig sind nur `ci`, `lokal`, `nils-probe`, exakt so
 * geschrieben. Fehlt der Wert (nicht gesetzt oder leer), gilt `lokal`. Jeder andere Wert (Tippfehler, Großschreibung,
 * Leerzeichen) wirft, denn der Messort entscheidet, ob die Zeitkriterien hart sind; nie still eine weichere Stufe.
 */
export function messortFrom(value: string | undefined): S18Export["messort"] {
  if (value === undefined || value === "") return "lokal";
  if (value === "ci" || value === "lokal" || value === "nils-probe") return value;
  throw new Error(`H6_MESSORT unbekannt (${JSON.stringify(value.slice(0, 40))}); gültig nur ci, lokal, nils-probe`);
}

/**
 * UI-3-ANSCHLUSS: Session-Basis des Fake-LPIS (`…/kdcs/fake/<id>/`) für die Testhaken. Die Spec ermittelt sie (Testcode
 * darf das Fake auf 127.0.0.1 direkt fragen); der Läufer in `src/host` baut selbst keinen Request (L1, D-061 d).
 */
export async function fakeSessionBase(base: string): Promise<string> {
  const response = await fetch(`${base}/lpis`, { redirect: "follow" });
  const match = /^(.*\/kdcs\/fake\/[^/]+\/)/.exec(response.url);
  if (!match?.[1]) throw new Error("Fake-LPIS lieferte keine Session-Basis");
  return match[1];
}
