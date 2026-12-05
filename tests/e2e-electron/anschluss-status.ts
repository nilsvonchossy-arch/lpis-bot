/**
 * Anschluss-Marke (D-204, PR-36 M1/E1): Die Electron-Specs unter `tests/e2e-electron` sind `test.fixme(!hostWired, …)`,
 * solange der Engine-Host nicht in `src/main/main.cts` angeschlossen ist. Der Anschluss-Commit (UI-3-ANSCHLUSS) stellt
 * die Marke auf `true`; die Statik `tests/unit/anschluss-status.test.ts` prüft über den Importgraphen, dass Marke und
 * `main.cts` übereinstimmen (sonst rot). So können die Specs nach dem Anschluss nie still übersprungen werden.
 */
export const hostWired = false as const;

/** Grund für `test.fixme`, einheitlich in allen Electron-Specs. */
export const notWiredReason = "Engine-Host noch nicht in main.cts angeschlossen (UI-3-ANSCHLUSS, Marke hostWired, D-204)";

/** Antwort eines Testhakens aus dem Hauptprozess: Ergebnis oder die Meldung, dass der Haken fehlt. */
export type HookAnswer<T> = { readonly missing: string } | { readonly value: T };

/**
 * Laut statt still (D-204 Punkt 3): Fehlt der Haken im Hauptprozess, wirft die Spec. `application.evaluate` läuft im
 * Hauptprozess und kann diese Funktion nicht importieren; deshalb liefert der Rumpf dort `{ missing }` bzw. `{ value }`,
 * und die Spec wertet hier aus.
 */
export function hookValue<T>(answer: HookAnswer<T>): T {
  if ("missing" in answer) {
    throw new Error(`Testhaken ${answer.missing} fehlt (Host nicht angeschlossen, obwohl hostWired = true)`);
  }
  return answer.value;
}
