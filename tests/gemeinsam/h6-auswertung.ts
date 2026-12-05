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
}

export interface ProbeRun {
  readonly scenario: string;
  /** Ankunft der Kurs-Anfragen am Fake relativ zur Öffnung (ms). */
  readonly arrivalsRelativeToOpeningMs: readonly number[];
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
 */
export function installLagProbe(): void {
  const target = globalThis as typeof globalThis & { __h6Lag?: { max: number; stop: () => number } };
  const step = 10;
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - step);
    last = now;
  }, step);
  target.__h6Lag = {
    get max() { return max; },
    stop: () => {
      clearInterval(timer);
      return Math.max(0, Math.round(max * 100) / 100);
    },
  };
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
}

export function messortFrom(value: string | undefined): S18Export["messort"] {
  return value === "ci" || value === "nils-probe" ? value : "lokal";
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
