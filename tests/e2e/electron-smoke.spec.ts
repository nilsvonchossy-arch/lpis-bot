import { _electron as electron, expect, test } from "@playwright/test";
import { inspectionScript } from "../../src/core/lpis/exploration-dom.js";

test("Platzhirsch öffnet das Startfenster", async ({}, testInfo) => {
  const application = await electron.launch({ args: ["."] });
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "Hallo, Platzhirsch!" })).toBeVisible();
    await expect(window).toHaveTitle("Platzhirsch");
    expect(await window.evaluate(() => typeof Reflect.get(globalThis, "require"))).toBe("undefined");
    for (const colorScheme of ["light", "dark"] as const) {
      await window.emulateMedia({ colorScheme });
      await window.screenshot({ path: testInfo.outputPath(`startfenster-${colorScheme}.png`) });
    }
  } finally {
    await application.close();
  }
});

test("Erkundungsmodus zeigt den Rundgang und verarbeitet nur inertes HTML", async ({}, testInfo) => {
  const application = await electron.launch({ args: [".", "--erkundung"] });
  try {
    const window = await application.firstWindow();
    await expect(window.getByRole("heading", { name: "LPIS-Erkundung" })).toBeVisible();
    await expect(window.getByRole("button", { name: "Neustart prüfen" })).toBeDisabled();

    const html = `
      <form name="ea_stupl" onsubmit="document.title='invalid'">
        <input type="hidden" name="seed" value="TEST-SECRET">
      </form>
      <table class="b3k-data"><tbody><tr><td>Beispiel Person</td></tr></tbody></table>
      <script>document.title = 'invalid'</script>`;
    const snapshot = await application.evaluate(({ BrowserWindow }, script) => {
      return BrowserWindow.getAllWindows()[0].webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: script }]);
    }, inspectionScript(html));
    expect(snapshot.studyPlan).toBe(true);
    expect(snapshot.html).toContain('class="b3k-data"');
    expect(snapshot.html).not.toMatch(/TEST-SECRET|Beispiel Person|onsubmit|<script/);
    await expect(window).toHaveTitle("Platzhirsch");

    for (const colorScheme of ["light", "dark"] as const) {
      await window.emulateMedia({ colorScheme });
      await window.screenshot({ path: testInfo.outputPath(`erkundung-${colorScheme}.png`) });
    }
  } finally {
    await application.close();
  }
});
