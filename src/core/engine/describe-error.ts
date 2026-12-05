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
 * GP45 R4, GP46 R4-Rest (P-003): Adressteile in fremden Fehler- und Freitexten (CDP, Electron, Playwright) nie ins Log
 * oder in `details`: vollständige Adressen (`schema://…`) → `<url>`, relative Pfade (`/…` am Wortanfang) → `<path>`,
 * Query-Teile (`?…`, `&name=wert`) → `<query>`.
 */
export function withoutUrls(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s)"'<>\]]*/gi, "<url>")
    .replace(/(^|[\s("'=:,\[])\/[^\s)"'<>\],]+/g, "$1<path>")
    .replace(/\?[^\s)"'<>\],]+/g, "<query>")
    .replace(/&[^\s&=]+=[^\s&)"'<>\],]*/g, "<query>");
}
