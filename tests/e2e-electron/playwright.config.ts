import { defineConfig } from "@playwright/test";

/**
 * Electron-Specs (UI-3-H1, UI-3-H6-V): nur `tests/e2e-electron/*.spec.ts`, ausdrücklich über
 * `npx playwright test -c tests/e2e-electron/playwright.config.ts` aufgerufen. Electron nur in CI bzw. bei Nils (P-008,
 * LE-032). Netz: Die App läuft unter `PLATZHIRSCH_TESTNETZ=sperren` (nur Loopback, P-001). Ein Auftrag je Worker, weil
 * die Messungen (S18, Ereignisschleife) keine Parallellast vertragen.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  workers: 1,
  fullyParallel: false,
});
