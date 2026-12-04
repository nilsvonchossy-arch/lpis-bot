/**
 * Öffnungszeiten als Brand-Typen (D-047), Unix-Sekunden in LPIS-Serverzeit.
 * - `PageOpening`: von der Kursseite, minutengenau (Sekunden = 0); entsteht nur über den Kursseiten-Parser
 *   (`snapshotFromScan` in course-page.ts).
 * - `ExactInstant`: exakter Zeitpunkt; entsteht nur über `exactInstant` (manuelle Eingabe, Tests, Fake-Szenarien).
 * Die Engine nimmt beide entgegen (`Opening`).
 */
declare const pageOpeningBrand: unique symbol;
declare const exactInstantBrand: unique symbol;

export type PageOpening = number & { readonly [pageOpeningBrand]: true };
export type ExactInstant = number & { readonly [exactInstantBrand]: true };
export type Opening = PageOpening | ExactInstant;

/** Ausdrückliche Fabrik für einen exakten Zeitpunkt (manuelle Eingabe oder Test/Fake-Szenario). */
export function exactInstant(unixSeconds: number): ExactInstant {
  if (!Number.isFinite(unixSeconds)) {
    throw new RangeError("Invalid exact instant");
  }
  return unixSeconds as ExactInstant;
}

/**
 * Nur für den Kursseiten-Parser: ein Seitenwert muss auf der vollen Minute liegen. Sekunden oder Millisekunden ≠ 0
 * ergeben null; der Parser meldet das laut (L5) statt still zu runden.
 */
export function pageOpening(unixSeconds: number): PageOpening | null {
  return Number.isFinite(unixSeconds) && unixSeconds % 60 === 0 ? (unixSeconds as PageOpening) : null;
}
