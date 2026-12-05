import { chromium, expect, test } from "./riegel.js";
import { loadScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";

/**
 * B2 (PR-02, L1): Navigiert die Seite zwischen Scan und Klick selbst, darf im neuen Dokument nicht geklickt werden,
 * auch wenn dort dieselbe LV mit derselben Aktion steht. Server und Client im selben Prozess (echter Loopback).
 */
test("eigenständige Navigation zwischen Scan und Klick → stale-snapshot, kein POST; nach neuem Scan klickt es", async () => {
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S01"), opensInSec: 1, openingAlignment: "exact" } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
    const course = `${page.url()}DLVO?SPP=900001`;
    await page.waitForTimeout(Math.max(0, fake.opensAtMs - Date.now()) + 300);
    const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
    const first = await adapter.loadAndScan(course, fixtureAdmission);
    expect(first.ok && first.value.kind).toBe("GROUPS");
    if (!first.ok || first.value.kind !== "GROUPS") return;
    expect(first.value.rowsByLv["9001"]?.button?.enabled).toBe(true);

    // Zwischen Scan und Klick lädt die Seite sich selbst neu (wie ein Meta-Refresh), am Adapter vorbei.
    await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded" }), page.evaluate(() => location.reload())]);
    const postsBefore = fake.getRequests().filter(({ method }) => method === "POST").length;
    const refused = await adapter.clickAndWait({ snapshotId: first.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission);
    expect(refused).toEqual({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } });
    expect(fake.getRequests().filter(({ method }) => method === "POST").length).toBe(postsBefore);

    // Ein Scan des neuen Dokuments vergibt eine neue Kennung; derselbe Scan erneut behält sie.
    const second = await adapter.scan();
    const again = await adapter.scan();
    expect(second.ok && second.value.kind === "GROUPS" && second.value.snapshotId).toBeGreaterThan(first.value.snapshotId);
    expect(again.ok && again.value.kind === "GROUPS" && again.value.snapshotId).toBe(second.ok && second.value.kind === "GROUPS" && second.value.snapshotId);
    if (!second.ok || second.value.kind !== "GROUPS") return;
    const clicked = await adapter.clickAndWait({ snapshotId: second.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission);
    expect(clicked.ok && clicked.value.kind === "GROUPS" && clicked.value.rowsByLv["9001"]?.button?.action).toBe("unregister");
    expect(fake.getRequests().filter(({ method }) => method === "POST").length).toBe(postsBefore + 1);
  } finally {
    await browser.close();
    await fake.close();
  }
});
