import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, expect, riegelBlocked, test } from "./riegel.js";

/**
 * Netzriegel (LB-CI1, P-001): Belegt, dass der Riegel aus `riegel.ts` fremde Hosts abbricht und zählt, Loopback
 * durchlässt, und dass alle Browser-Specs ihn verwenden. Negativfälle nur mit erfundenen `.invalid`-Domains – nie mit
 * einer echten Adresse, insbesondere keiner unter wu.ac.at.
 */
const probe = "http://riegel-probe.invalid/";

async function withLocalServer(run: (base: string) => Promise<void>) {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(request.url === "/ok" ? "ok" : "<!doctype html><title>lokal</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  console.log(`Riegel-Probe: lokaler Server 127.0.0.1:${port}, PID ${process.pid}`);
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    console.log(`Riegel-Probe: lokaler Server 127.0.0.1:${port} beendet`);
  }
}

test("Navigation, fetch und WebSocket zu einer fremden Domain werden abgebrochen und gezählt; Loopback geht durch", async () => {
  const browser = await chromium.launch();
  try {
    await withLocalServer(async (base) => {
      const before = riegelBlocked().length;
      const page = await browser.newPage();
      // Navigation an eine fremde Domain: abgebrochen.
      await expect(page.goto(probe)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      await page.close();
      // Loopback: erlaubt (neue Seite; die alte zeigt nach dem Abbruch die Chromium-Fehlerseite).
      const local = await browser.newPage();
      expect((await local.goto(`${base}/`))?.status()).toBe(200);
      const results = await local.evaluate(async ({ probe, base }) => {
        const outcome = async (run: () => Promise<unknown>) => run().then(() => "ok", () => "blocked");
        const socket = await new Promise<string>((resolve) => {
          const ws = new WebSocket("ws://riegel-probe.invalid/socket");
          ws.onopen = () => resolve("open");
          ws.onclose = () => resolve("closed");
          ws.onerror = () => resolve("closed");
        });
        return {
          foreign: await outcome(() => fetch(`${probe}api`)),
          local: await outcome(async () => { if ((await fetch(`${base}/ok`)).status !== 200) throw new Error("status"); }),
          socket,
        };
      }, { probe, base });
      expect(results).toEqual({ foreign: "blocked", local: "ok", socket: "closed" });
      const blocked = riegelBlocked().slice(before);
      expect(blocked).toEqual(expect.arrayContaining([probe, `${probe}api`, "ws://riegel-probe.invalid/socket"]));
      expect(blocked.every((url) => new URL(url).hostname === "riegel-probe.invalid")).toBe(true);

      // Auch ein ausdrücklich erzeugter Context trägt den Riegel.
      const context = await browser.newContext({ extraHTTPHeaders: { "x-probe": "1" } });
      const second = await context.newPage();
      await expect(second.goto("https://riegel-probe.invalid/zweiter-context")).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      expect(riegelBlocked()).toContain("https://riegel-probe.invalid/zweiter-context");
      await context.close();
    });
  } finally {
    await browser.close();
  }
});

test("Statik: jede Browser-Spec nutzt den Riegel (kein chromium/firefox/webkit direkt aus @playwright/test)", () => {
  const dir = new URL("./", import.meta.url);
  const specs = readdirSync(dir).filter((name) => name.endsWith(".spec.ts"));
  // Electron-Rauchtest: eigener Startweg ohne Browser-Context-Riegel (siehe Rückgabe LB-CI1).
  const browserSpecs = specs.filter((name) => name !== "electron-smoke.spec.ts");
  expect(browserSpecs.length).toBeGreaterThanOrEqual(9);
  const offenders = browserSpecs.filter((name) => {
    const text = readFileSync(new URL(name, dir), "utf8");
    const direct = /import\s*\{[^}]*\b(?:chromium|firefox|webkit)\b[^}]*\}\s*from\s*["']@playwright\/test["']/.test(text);
    const usesRiegel = /from\s*["']\.\/riegel\.js["']/.test(text);
    return direct || !usesRiegel;
  });
  expect(offenders).toEqual([]);
});
