/**
 * Anschluss-Marke (D-204, PR-36 M1/E1): Die Electron-Specs unter `tests/e2e-electron` sind `test.fixme(!hostWired, …)`,
 * solange der Engine-Host nicht in `src/main/main.cts` angeschlossen ist. Der Anschluss-Commit (UI-3-ANSCHLUSS) stellt
 * die Marke auf `true`; die Statik `tests/unit/anschluss-status.test.ts` prüft über den Importgraphen, dass Marke und
 * `main.cts` übereinstimmen (sonst rot). So können die Specs nach dem Anschluss nie still übersprungen werden.
 */
export const hostWired = true as const;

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

/** Was `waitForHooks` von der Electron-Anwendung braucht (Playwright `ElectronApplication`). */
interface EvaluatingApp {
  evaluate<R, A>(fn: (electron: unknown, arg: A) => R | Promise<R>, arg: A): Promise<R>;
}

/**
 * LB-ESPEC1 (CI 47557893353): `electron.launch` kehrt um `app.whenReady` zurück; die Haken setzt `main.cts` aber erst
 * danach (`wire()` lädt den Test-Build per dynamischem Import). Ein `evaluate` unmittelbar nach dem Start fand sie deshalb
 * noch nicht. Hier wird im Hauptprozess bis `timeoutMs` auf alle Haken gewartet; fehlt danach einer, wirft `hookValue`
 * laut (D-204), nie still.
 */
export async function waitForHooks(application: EvaluatingApp, names: readonly string[], timeoutMs = 30_000): Promise<void> {
  const answer = await application.evaluate(async (_electron, options: { names: readonly string[]; timeoutMs: number }): Promise<HookAnswer<true>> => {
    const scope = globalThis as unknown as Record<string, unknown>;
    const missing = () => options.names.filter((name) => scope[name] === undefined);
    const until = Date.now() + options.timeoutMs;
    while (missing().length > 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const left = missing();
    return left.length > 0 ? { missing: left.join(", ") } : { value: true };
  }, { names, timeoutMs });
  hookValue(answer);
}
