import { engineConfig } from "../config.js";

/**
 * Session-Fehlerbremse (D-049 a): Die Summe der Navigationen (Laden und Absenden, wie im RequestGate gezählt) aller
 * Tabs einer Session in den ersten `openingWindow` Sekunden einer Öffnung ist hart auf
 * Anzahl Aufträge × `openingLoadBudget` begrenzt (höchstens `maxParallelJobs` × Budget = 150). Wird das überschritten,
 * verweigern alle Gates dieser Öffnung jede weitere Navigation, und die Aufträge halten laut an (L5).
 *
 * Im Normalbetrieb greift sie nie, weil jedes Gate selbst höchstens das Budget verbraucht; sie fängt nur Fehler wie
 * doppelte Schleifen ab. Sie ist kein Netzweg: Sie zählt nur, was die Gates ihr melden.
 */
/**
 * Schlüssel einer Öffnung für die Bremse (B12). Er kommt aus `opensAt` des Auftrags (LPIS-Zeit), nie aus dem
 * gestaffelten Feuerzeitpunkt: Aufträge derselben Öffnung teilen ihn unabhängig von Versatz und Uhrmessung. Ohne
 * `opensAt` („Jetzt anmelden“) gilt ein eigener Schlüssel je Auftrag; eine doppelte Schleife desselben Auftrags teilt ihn.
 */
export type OpeningKey = `opens:${number}` | `now:${string}`;

export function openingKey(opensAt: number | null, jobId: string): OpeningKey {
  return opensAt === null ? `now:${jobId}` : `opens:${opensAt}`;
}

/**
 * Ein Start: Zulassungszeitpunkt oder, bei ungeklärtem Start (GP11 R1), die Spanne vom frühesten bis zum spätesten
 * möglichen Start.
 */
export type StartSpan = number | { readonly from: number; readonly to: number };

/** Liegt der Start in [start, end)? Eine Spanne zählt konservativ, sobald sie das Fenster schneidet (GP11 R1). */
export function overlaps(span: StartSpan, window: { readonly start: number; readonly end: number }): boolean {
  const from = typeof span === "number" ? span : span.from;
  const to = typeof span === "number" ? span : span.to;
  return from < window.end && to >= window.start;
}

/** Starthistorie eines Gates (LB-51, OR-N3 §1.3): alle gebuchten oder reservierten Starts. */
export type StartHistory = () => readonly StartSpan[];

/**
 * LB-51 (OR-N3 §1.3): Die Bremse zählt nicht mehr mit, sondern summiert bei jeder Zulassung die Starts aller Gates eines
 * OpeningKey im Zählfenster Z aus deren Historien. Ein Start, der vor dem Festlegen von Z oder A lag und später in Z
 * fällt, zählt damit immer mit; die Reihenfolge von Messung und Adapterstart spielt keine Rolle.
 */
export class SessionBrake {
  private readonly openings = new Map<OpeningKey, { readonly jobs: Set<string>; readonly gates: Map<symbol, StartHistory>; tripped: boolean }>();

  private entry(key: OpeningKey) {
    let entry = this.openings.get(key);
    if (!entry) {
      entry = { jobs: new Set(), gates: new Map(), tripped: false };
      this.openings.set(key, entry);
    }
    return entry;
  }

  /** Ein Gate (Auftrag) gehört zu dieser Öffnung; seine Historie zählt ab jetzt in jede Zulassung. */
  register(jobId: string, gate: symbol, opening: OpeningKey, history: StartHistory): void {
    const entry = this.entry(opening);
    entry.jobs.add(jobId);
    entry.gates.set(gate, history);
  }

  /** Grenze der Öffnung: aktive Aufträge × Budget, höchstens `maxParallelJobs` × Budget. */
  limit(opening: OpeningKey): number {
    const jobs = Math.min(this.entry(opening).jobs.size, engineConfig.maxParallelJobs);
    return jobs * engineConfig.openingLoadBudget;
  }

  isTripped(opening: OpeningKey): boolean {
    return this.entry(opening).tripped;
  }

  /** Starts aller Gates der Öffnung in [start, end). */
  count(opening: OpeningKey, window: { readonly start: number; readonly end: number }): number {
    let count = 0;
    for (const history of this.entry(opening).gates.values()) {
      count += history().filter((span) => overlaps(span, window)).length;
    }
    return count;
  }

  /** Darf ein weiterer Start in Z stattfinden? `false`: Grenze erreicht, die Bremse bleibt ausgelöst. */
  admit(opening: OpeningKey, window: { readonly start: number; readonly end: number }): boolean {
    const entry = this.entry(opening);
    if (entry.tripped) {
      return false;
    }
    if (this.count(opening, window) + 1 > this.limit(opening)) {
      entry.tripped = true;
      return false;
    }
    return true;
  }
}
