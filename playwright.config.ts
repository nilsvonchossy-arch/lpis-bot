import { defineConfig } from "@playwright/test";

/**
 * Browsertests (LB-CI1): nur `tests/e2e/*.spec.ts`. Ohne diese Datei sammelte `playwright test` auch die
 * Vitest-Dateien ein und brach ab. Alle Browser-Specs laufen über den Netzriegel `tests/e2e/riegel.ts` (P-001).
 *
 * Der Electron-Rauchtest braucht das Electron-Binary (P-008: nur CI-Job `electron-smoke` auf Windows/macOS bzw. bei
 * Nils). Er läuft deshalb nur, wenn er ausdrücklich genannt wird (`npm run test:electron`), nicht im Gesamtlauf.
 */
const electronRequested = process.argv.some((argument) => argument.includes("electron-smoke"));

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.spec.ts",
  testIgnore: electronRequested ? [] : ["**/electron-smoke.spec.ts"],
  workers: 1,
  fullyParallel: false,
  // PR-55 H3: auf CI die Namen jedes Falls im Log (sonst nur Punkte), z. B. beide F2-Fälle des Rauchtests (D-250).
  reporter: process.env.CI ? [["list"]] : "list",
});
