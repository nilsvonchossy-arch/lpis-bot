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
export class SessionBrake {
  private readonly openings = new Map<number, { readonly jobs: Set<string>; readonly gates: Set<symbol>; count: number; tripped: boolean }>();

  /** Öffnungen fallen auf dieselbe Sekunde (Staffel ≤ 9 ms); verschiedene Öffnungen liegen Minuten auseinander. */
  private static key(fireAt: number): number {
    return Math.round(fireAt);
  }

  private entry(fireAt: number) {
    const key = SessionBrake.key(fireAt);
    let entry = this.openings.get(key);
    if (!entry) {
      entry = { jobs: new Set(), gates: new Set(), count: 0, tripped: false };
      this.openings.set(key, entry);
    }
    return entry;
  }

  /** Ein Auftrag (Gate) beginnt sein Öffnungsfenster. */
  register(jobId: string, gate: symbol, fireAt: number): void {
    const entry = this.entry(fireAt);
    entry.jobs.add(jobId);
    entry.gates.add(gate);
  }

  /** Grenze der Öffnung: aktive Aufträge × Budget, höchstens `maxParallelJobs` × Budget. */
  limit(fireAt: number): number {
    const jobs = Math.min(this.entry(fireAt).jobs.size, engineConfig.maxParallelJobs);
    return jobs * engineConfig.openingLoadBudget;
  }

  isTripped(fireAt: number): boolean {
    return this.entry(fireAt).tripped;
  }

  /** Zählt eine Navigation im Öffnungsfenster; `false`: Grenze erreicht, die Navigation findet nicht statt. */
  admit(fireAt: number): boolean {
    const entry = this.entry(fireAt);
    if (entry.tripped) {
      return false;
    }
    if (entry.count + 1 > this.limit(fireAt)) {
      entry.tripped = true;
      return false;
    }
    entry.count += 1;
    return true;
  }

  count(fireAt: number): number {
    return this.entry(fireAt).count;
  }
}
