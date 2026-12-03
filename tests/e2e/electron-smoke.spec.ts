import { _electron as electron, expect, test } from "@playwright/test";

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
