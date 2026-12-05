import { _electron as electron, expect, test } from "@playwright/test";
import { hookValue, hostWired, notWiredReason, type HookAnswer } from "./anschluss-status.js";

/**
 * UI-3-H1 (vorbereitet, läuft erst in CI mit Electron, P-008): ElectronPageAdapter gegen den PageAdapter-Vertrag in
 * echtem Electron. Nicht im Standardlauf (playwright.config: testDir tests/e2e) und zusätzlich nur mit
 * ELECTRON_ADAPTER_E2E=1.
 *
 * Voraussetzung (UI-3-ANSCHLUSS nach D-191 a–c): Der Host stellt unter dem Testschalter PLATZHIRSCH_TESTNETZ=sperren
 * und `--adapter-vertrag` im Hauptprozess `globalThis.__platzhirschAdapterVertrag(base)` bereit. Der Haken öffnet ein
 * verstecktes Auftragsfenster (`hiddenJobWindows`), baut den ElectronPageAdapter (Modus fake, Budget 5 s) und spielt die
 * Fälle aus `tests/gemeinsam/adapter-vertrag.ts` gegen einen Loopback-Server (P-001) durch. Er liefert je Fall
 * Ergebnis und Serverzähler. Bis der Riegel fällt, darf der Einstieg den Adapter nicht erreichen (Sperrtest), deshalb
 * fixme, gebunden an die Marke `hostWired` (D-204); danach wirft die Spec laut, wenn der Haken fehlt.
 */
test.fixme(!hostWired, notWiredReason);
test.skip(!process.env.ELECTRON_ADAPTER_E2E, "Nur in CI mit ELECTRON_ADAPTER_E2E=1 (Electron, P-008)");

interface CaseResult {
  readonly name: string;
  readonly result: unknown;
  readonly expected: unknown;
  readonly requests: number;
  readonly expectedRequests: number;
}

declare global {
  // Testhaken des Hosts (nur unter Testschalter); siehe Kopfkommentar.
  var __platzhirschAdapterVertrag: ((base?: string) => Promise<readonly CaseResult[]>) | undefined;
}

test("ElectronPageAdapter erfüllt den PageAdapter-Vertrag in echtem Electron (backgroundThrottling aus, persist:wu)", async () => {
  const application = await electron.launch({
    args: [".", "--adapter-vertrag"],
    env: { ...process.env, PLATZHIRSCH_TESTNETZ: "sperren" },
  });
  try {
    const results = hookValue(await application.evaluate(async (): Promise<HookAnswer<readonly CaseResult[]>> => {
      const hook = globalThis.__platzhirschAdapterVertrag;
      return hook ? { value: await hook() } : { missing: "__platzhirschAdapterVertrag" };
    }));
    expect(results.length).toBeGreaterThan(0);
    for (const entry of results) {
      expect(entry.result, entry.name).toEqual(entry.expected);
      expect(entry.requests, `${entry.name}: Serverzähler`).toBe(entry.expectedRequests);
    }
    const blocked = await application.evaluate(() => (globalThis.__platzhirschTestnetz ? [...globalThis.__platzhirschTestnetz.blocked] : null));
    expect(blocked).toEqual([]);
  } finally {
    await application.close();
  }
});
