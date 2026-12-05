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

export class SessionBrake {
  private readonly openings = new Map<OpeningKey, { readonly jobs: Set<string>; readonly gates: Set<symbol>; count: number; tripped: boolean }>();

  private entry(key: OpeningKey) {
    let entry = this.openings.get(key);
    if (!entry) {
      entry = { jobs: new Set(), gates: new Set(), count: 0, tripped: false };
      this.openings.set(key, entry);
    }
    return entry;
  }

  /** Ein Auftrag (Gate) beginnt sein Öffnungsfenster. */
  register(jobId: string, gate: symbol, opening: OpeningKey): void {
    const entry = this.entry(opening);
    entry.jobs.add(jobId);
    entry.gates.add(gate);
  }

  /** Grenze der Öffnung: aktive Aufträge × Budget, höchstens `maxParallelJobs` × Budget. */
  limit(opening: OpeningKey): number {
    const jobs = Math.min(this.entry(opening).jobs.size, engineConfig.maxParallelJobs);
    return jobs * engineConfig.openingLoadBudget;
  }

  isTripped(opening: OpeningKey): boolean {
    return this.entry(opening).tripped;
  }

  /** Zählt eine Navigation im Öffnungsfenster; `false`: Grenze erreicht, die Navigation findet nicht statt. */
  admit(opening: OpeningKey): boolean {
    const entry = this.entry(opening);
    if (entry.tripped) {
      return false;
    }
    if (entry.count + 1 > this.limit(opening)) {
      entry.tripped = true;
      return false;
    }
    entry.count += 1;
    return true;
  }

  /**
   * Gibt eine reservierte Navigation zurück (LB-40b-N3, N3): Ein Submit reserviert seinen Platz vor dem Klick; lehnt der
   * Adapter den Klick sicher ab (kein Klick ausgelöst), wird die Reservierung freigegeben. Eine ausgelöste Bremse bleibt.
   */
  release(opening: OpeningKey): void {
    const entry = this.entry(opening);
    entry.count = Math.max(0, entry.count - 1);
  }

  count(opening: OpeningKey): number {
    return this.entry(opening).count;
  }
}
