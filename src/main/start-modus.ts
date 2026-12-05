/**
 * UI-3-ANSCHLUSS-N1 (GP32 F1, D-191 R1): Moduswahl beim Start, bevor irgendetwas aus `src/host` oder den Testhaken
 * geladen wird. Ohne Importe (rein), damit `main.cts` sie vor jedem dynamischen Import entscheidet und Tests sie direkt
 * prüfen.
 *
 * - `exploration`: `--erkundung` gewinnt immer; es wird weder der Host noch ein Testhaken geladen.
 * - `test-hooks`: nur unter dem Testschalter (ungepackt + `PLATZHIRSCH_TESTNETZ=sperren`) mit `--h6` bzw.
 *   `--adapter-vertrag` **und** im Projekt-Checkout (GP33 F1: `checkoutMarker` liegt im App-Ordner; ein Weg-B-Bündel
 *   oder Installer enthält ihn nie). Geladen wird der getrennte Test-Build (`dist-test`), nie `dist`.
 * - `host`: sonst der volle Engine-Host (`src/host/app-main.ts`).
 */
export type StartMode = "exploration" | "test-hooks" | "host";

export const testHookSwitches = ["--h6", "--adapter-vertrag"] as const;

/** GP33 F1: Datei, die nur im Projekt-Checkout liegt (Bündel und Installer packen nur `dist`). */
export const checkoutMarker = "tsconfig.electron-test.json";

export function startMode(argv: readonly string[], underTest: boolean, checkout: boolean): StartMode {
  if (argv.includes("--erkundung")) return "exploration";
  if (underTest && checkout && testHookSwitches.some((flag) => argv.includes(flag))) return "test-hooks";
  return "host";
}

/**
 * GP33 N1: Startreihenfolge. Erst das Fenster erzeugen, dann (außer in der Erkundung) Host bzw. Testhaken samt
 * IPC-Handlern bereitstellen und erst danach die Oberfläche laden. So fragt der Renderer `app.snapshot` nie vor dem
 * Handler. Ein Fehler beim Verdrahten lädt die Oberfläche nicht (laut scheitern, L5; der Aufrufer beendet die App).
 */
export interface BootSteps<W> {
  readonly openWindow: () => W;
  readonly wire: () => Promise<void>;
  readonly load: (window: W) => Promise<void>;
  /** GP36 N1: Fenster noch offen? Ein inzwischen geschlossenes Fenster wird nicht mehr geladen. */
  readonly alive?: (window: W) => boolean;
}

export async function bootSequence<W>(mode: StartMode, steps: BootSteps<W>): Promise<void> {
  await createBoot(mode, steps).start();
}

/**
 * GP36 N1: eine gemeinsame Bereitschaftsschranke für den Start und jedes Wiederöffnen (macOS `activate`). Verdrahtet
 * wird genau einmal; jedes Fenster lädt die Oberfläche erst danach und nur, wenn es dann noch offen ist.
 */
export function createBoot<W>(mode: StartMode, steps: BootSteps<W>) {
  let ready: Promise<void> | null = null;
  const wired = () => (ready ??= mode === "exploration" ? Promise.resolve() : steps.wire());
  const loadWhenReady = async (window: W) => {
    await wired();
    if (steps.alive && !steps.alive(window)) return;
    await steps.load(window);
  };
  return {
    /** Erstes Fenster sofort erzeugen, Oberfläche nach dem Verdrahten laden. */
    start: () => loadWhenReady(steps.openWindow()),
    /** Wiederöffnen (macOS `activate`): neues Fenster, dieselbe Schranke. */
    reopen: () => loadWhenReady(steps.openWindow()),
  };
}

/**
 * Ort der Testhaken relativ zu `dist/main/main.cjs`: der getrennte Test-Build. Er liegt nie im Produktbündel
 * (`build/electron-builder.yml` packt nur `dist/**`, `scripts/app-bundle.mjs` kopiert nur `dist`).
 */
export const testHooksEntry = ["..", "..", "dist-test", "testhaken", "test-hooks-electron.js"] as const;
