/**
 * Fotos der Oberfläche mit Demo-Daten (UI-1 Entwurf, UI-4 Bau) für Nils' Sichtabnahme: je Screen hell und dunkel,
 * 1280×800 und 1024×700, ganze Seite.
 * Startet einen Vite-Dev-Server nur auf 127.0.0.1 und Chromium aus Playwright im selben Prozess. Jede Anfrage außer
 * Loopback wird abgebrochen (P-001, wie tests/e2e/riegel.ts). Aufruf aus dem Repo-Wurzelordner:
 *   node src/renderer/app/entwurf-fotos.mjs [Zielordner]   (Standard: docs/entwurf/ui-4)
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const target = resolve(process.argv[2] ?? "docs/entwurf/ui-4");
mkdirSync(target, { recursive: true });

/** Screen-Kennung → Adressparameter und optionale Bedienschritte. */
export const shots = [
  { id: "01-uebersicht", query: "screen=overview" },
  // Der Alarm liegt fest über dem Fenster; daher nur Fensterausschnitt statt ganzer Seite.
  { id: "02-alarm-unklar", query: "screen=alarm&job=demo-unclear", viewportOnly: true },
  { id: "03-neuer-auftrag", query: "screen=new" },
  {
    id: "04-neuer-auftrag-fehler", query: "screen=new",
    steps: async (page) => {
      for (const lv of ["9101", "9102", "9103"]) {
        await page.getByRole("button", { name: `Gruppe ${lv} entfernen` }).click();
      }
      await page.getByRole("button", { name: "Speichern", exact: true }).click();
      await page.getByText("Bitte mindestens eine Gruppe wählen").first().waitFor();
    },
  },
  { id: "05-ergebnis-fixplatz", query: "screen=result&job=demo-registered" },
  { id: "06-ergebnis-warteliste", query: "screen=result&job=demo-waitlisted" },
  { id: "07-ergebnis-unklar", query: "screen=result&job=demo-unclear" },
  { id: "08-erster-start", query: "scenario=leer" },
  { id: "09-break-ui-lange-namen", query: "stress=1" },
  {
    id: "10-studienplan-laden", query: "noplan=1&screen=new",
  },
  {
    id: "11-verlauf", query: "screen=overview",
    steps: async (page) => {
      // Zwei Meldungen erzeugen, damit das Protokoll etwas zeigt: Login öffnen und einen Auftrag entschärfen.
      await page.getByRole("button", { name: "Entschärfen" }).first().click();
      await page.getByRole("button", { name: "Verlauf" }).click();
      await page.getByRole("heading", { name: "Protokoll dieser Sitzung" }).waitFor();
    },
  },
  {
    id: "12-einstellungen-trockenlauf", query: "screen=settings",
    steps: async (page) => {
      await page.getByRole("button", { name: "Trockenlauf starten" }).click();
      await page.getByText(/Bestanden:/).waitFor({ timeout: 10000 });
    },
  },
];
const sizes = [{ width: 1280, height: 800 }, { width: 1024, height: 700 }];
const themes = ["light", "dark"];

const server = await createServer({
  configFile: false,
  root: resolve("src/renderer"),
  plugins: [react()],
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/app/entwurf.html`;

const browser = await chromium.launch();
const problems = [];
try {
  for (const size of sizes) {
    for (const theme of themes) {
      const context = await browser.newContext({ viewport: size, colorScheme: theme, locale: "de-AT", timezoneId: "Europe/Vienna" });
      await context.route("**/*", (route) => {
        const host = new URL(route.request().url()).hostname;
        return host === "127.0.0.1" || host === "localhost" ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.on("console", (message) => { if (message.type() === "error") problems.push(`${message.text()}`); });
      page.on("pageerror", (error) => problems.push(String(error)));
      for (const shot of shots) {
        await page.goto(`${base}?frozen=1&theme=${theme}&${shot.query}`);
        await page.locator(".app").waitFor();
        await shot.steps?.(page);
        await page.evaluate(() => document.fonts.ready);
        // Überlauf prüfen: Kein Element darf breiter als das Fenster sein (break-ui).
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 0) problems.push(`${shot.id} ${size.width} ${theme}: ${overflow}px waagrechter Überlauf`);
        const file = `${shot.id}_${size.width}x${size.height}_${theme === "light" ? "hell" : "dunkel"}.png`;
        await page.screenshot({ path: resolve(target, file), fullPage: !shot.viewportOnly, animations: "disabled" });
        console.log(file);
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
