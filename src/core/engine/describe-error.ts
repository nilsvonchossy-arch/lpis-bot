/**
 * Fehlertext für Logs und Zustände (PR-18 N1, LB-40c-A): ein fremdes Fehlerobjekt darf beim Beschreiben nicht werfen
 * (werfendes `message`, `toString` oder `Symbol.toPrimitive`). Der Fänger bleibt so ein sicherer Pfad (L5).
 */
export function describeError(error: unknown): string {
  try {
    return withoutUrls(error instanceof Error ? String(error.message) : String(error));
  } catch {
    return "unbeschreibbarer Fehler";
  }
}

/**
 * GP45 R4 (P-003): Adressen in fremden Fehlertexten (CDP, Electron, Playwright) nie ins Log oder in `details`. Alles
 * ab einem Schema `x://` bis zum nächsten Leer- oder Begrenzungszeichen wird zu `<url>`.
 */
export function withoutUrls(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s)"'<>\]]*/gi, "<url>");
}
