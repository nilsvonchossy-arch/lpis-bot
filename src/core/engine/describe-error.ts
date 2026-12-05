/**
 * Fehlertext für Logs und Zustände (PR-18 N1, LB-40c-A): ein fremdes Fehlerobjekt darf beim Beschreiben nicht werfen
 * (werfendes `message`, `toString` oder `Symbol.toPrimitive`). Der Fänger bleibt so ein sicherer Pfad (L5).
 */
export function describeError(error: unknown): string {
  try {
    if (error instanceof Error) {
      return String(error.message);
    }
    return String(error);
  } catch {
    return "unbeschreibbarer Fehler";
  }
}
