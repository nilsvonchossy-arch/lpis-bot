import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";

/**
 * S27 im echten Browserpfad (D-033 d, L2): Chromium liest den falsch beschrifteten <button> über den Kursseiten-Leser,
 * die Klicksperre verweigert, kein POST erreicht den Fake-LPIS. Server und Client im selben Prozess (echter Loopback).
 */
test("S27: falsch beschrifteter Abmeldebutton wird im Browser gesperrt, kein POST", async () => {
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S27"), opensInSec: 1, openingAlignment: "exact" } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
    const course = `${page.url()}DLVO?SPP=900001`;
    await page.waitForTimeout(Math.max(0, fake.opensAtMs - Date.now()) + 300);
    const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
    const loaded = await adapter.loadAndScan(course, fixtureAdmission);
    expect(loaded.ok && loaded.value.kind).toBe("GROUPS");
    if (!loaded.ok || loaded.value.kind !== "GROUPS") return;
    // Erhebung über alle Attribute im echten DOM (NamedNodeMap, K1.1): Wert und Formularname kommen ohne Feldliste an.
    const button = loaded.value.rowsByLv["9001"]?.button;
    expect(button).toMatchObject({ verdict: "ambiguous", action: "unregister", label: "anmelden" });
    expect(button?.facts.attrs).toEqual(expect.arrayContaining([["value", "abmelden"]]));
    expect(button?.facts.form).toEqual(expect.arrayContaining([["name", "LVDEL_9001"]]));
    const refused = await adapter.clickAndWait({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission);
    expect(refused).toEqual({ ok: false, error: { code: "invalid-state", details: "forbidden-action" } });
    expect(fake.getRequests().some(({ method }) => method === "POST")).toBe(false);
  } finally {
    await browser.close();
    await fake.close();
  }
});
