import { defineConfig } from "@playwright/test";

/**
 * Electron-Specs (UI-3-H1, UI-3-H6-V): nur `tests/e2e-electron/*.spec.ts`, ausdrücklich über
 * `npx playwright test -c tests/e2e-electron/playwright.config.ts` aufgerufen. Electron nur in CI bzw. bei Nils (P-008,
 * LE-032). Netz: Die App läuft unter `PLATZHIRSCH_TESTNETZ=sperren` (nur Loopback, P-001). Ein Auftrag je Worker, weil
 * die Messungen (S18, Ereignisschleife) keine Parallellast vertragen.
 *
 * `outputDir` eigens (UI-3-ANSCHLUSS, CI 47541565086): Ohne Angabe nimmt Playwright `<package.json-Ordner>/test-results`,
 * also denselben Ordner wie der Rauchtest, und leert ihn beim Start. Dadurch fehlten die PNGs des Rauchtests beim Upload.
 */
export default defineConfig({
  testDir: ".",
  outputDir: "test-results",
  testMatch: "**/*.spec.ts",
  workers: 1,
  fullyParallel: false,
});
