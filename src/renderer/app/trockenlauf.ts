/**
 * Trockenlauf mit Messexport (AC-13, OR-SHELL §7.3 Messort 2, UI-3-H6-V Punkt 4).
 *
 * Die Oberfläche spricht über `DryRunPort`. Den Befehl gibt es im IPC-Vertrag noch nicht (src/shared ist nicht Teil
 * von UI-4, src/main/src/host auch nicht): Bis UI-3-ANSCHLUSS ihn als `dryRun.start` mit den Ereignissen
 * `dryRun.progress`/`dryRun.finished` liefert (Vorschlag in der Rückgabe UI-4), ist der Knopf in der echten App
 * gesperrt und sagt warum. Der Klickdummy nutzt `createDemoDryRun` mit erfundenen Messwerten.
 */
export type DryRunMessort = "nils-probe";

export interface DryRunOptions {
  readonly jobs: number;
  readonly runs: number;
  readonly messort: DryRunMessort;
}

/** Zusammenfassung wie `S18Summary` (tests/gemeinsam/h6-auswertung.ts), nur die angezeigten Zahlen. */
export interface DryRunSummary {
  readonly runs: number;
  readonly withinLimit: number;
  readonly medianMs: number;
  readonly maxMs: number;
  readonly passed: boolean;
}

export type DryRunEvent =
  | { readonly type: "progress"; readonly run: number; readonly runs: number }
  | { readonly type: "finished"; readonly summary: DryRunSummary; readonly file: string }
  | { readonly type: "failed"; readonly code: "unavailable" | "aborted" };

export type DryRunStartError = { readonly code: "busy" } | { readonly code: "unavailable" };

export interface DryRunPort {
  start(options: DryRunOptions, listener: (event: DryRunEvent) => void): Promise<{ ok: true } | { ok: false; error: DryRunStartError }>;
}

/** Messung für die Abnahme: 5 Aufträge derselben Öffnung, 20 Läufe (D-130/D-172). */
export const dryRunDefaults: DryRunOptions = { jobs: 5, runs: 20, messort: "nils-probe" };
export const dryRunFile = "h6-s18-electron.json";

/** Demo-Trockenlauf für den Klickdummy: erfundene Zahlen, keine Messung (P-003). */
export function createDemoDryRun(stepMs = 60): DryRunPort {
  let running = false;
  return {
    async start(options, listener) {
      if (running) return { ok: false, error: { code: "busy" } };
      running = true;
      let run = 0;
      const tick = () => {
        run += 1;
        listener({ type: "progress", run, runs: options.runs });
        if (run < options.runs) {
          setTimeout(tick, stepMs);
          return;
        }
        running = false;
        listener({
          type: "finished", file: dryRunFile,
          summary: { runs: options.runs, withinLimit: options.runs, medianMs: 3.4, maxMs: 7.9, passed: true },
        });
      };
      setTimeout(tick, stepMs);
      return { ok: true };
    },
  };
}
