/**
 * UI-3-ANSCHLUSS-N1 (GP32 F1, D-191 R1): Moduswahl beim Start, bevor irgendetwas aus `src/host` oder den Testhaken
 * geladen wird. Ohne Importe (rein), damit `main.cts` sie vor jedem dynamischen Import entscheidet und Tests sie direkt
 * prüfen.
 *
 * - `exploration`: `--erkundung` gewinnt immer; es wird weder der Host noch ein Testhaken geladen.
 * - `test-hooks`: nur unter dem Testschalter (ungepackt + `PLATZHIRSCH_TESTNETZ=sperren`) mit `--h6` bzw.
 *   `--adapter-vertrag`; geladen wird der getrennte Test-Build (`dist-test`, `tsconfig.electron-test.json`), nie `dist`.
 * - `host`: sonst der volle Engine-Host (`src/host/app-main.ts`).
 */
export type StartMode = "exploration" | "test-hooks" | "host";

export const testHookSwitches = ["--h6", "--adapter-vertrag"] as const;

export function startMode(argv: readonly string[], underTest: boolean): StartMode {
  if (argv.includes("--erkundung")) return "exploration";
  if (underTest && testHookSwitches.some((flag) => argv.includes(flag))) return "test-hooks";
  return "host";
}

/**
 * Ort der Testhaken relativ zu `dist/main/main.cjs`: der getrennte Test-Build. Er liegt nie im Produktbündel
 * (`build/electron-builder.yml` packt nur `dist/**`, `scripts/app-bundle.mjs` kopiert nur `dist`).
 */
export const testHooksEntry = ["..", "..", "dist-test", "testhaken", "test-hooks-electron.js"] as const;
