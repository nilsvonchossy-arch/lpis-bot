import { chromium as playwrightChromium, type Browser, type BrowserContext, type BrowserContextOptions, type LaunchOptions, type Page } from "@playwright/test";

export { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * Netzriegel für alle Browsertests (LB-CI1, P-001; gilt auch im CI-Runner mit Internet). Jeder Context, den ein Test
 * über dieses Modul erzeugt, bekommt einen Route-Riegel: Jede Anfrage an einen anderen Host als `127.0.0.1` oder
 * `localhost` wird mit `route.abort()` abgebrochen und gezählt; WebSockets ebenso (dort greift `route` nicht).
 * Service Worker werden blockiert, weil ihre Anfragen an `route` vorbeigingen.
 *
 * Seiten-Routen eines Tests (`page.route`) haben in Playwright Vorrang vor Context-Routen: Ein Test, der eine erfundene
 * `.invalid`-Adresse selbst lokal beantwortet, funktioniert weiter; alles, was er nicht selbst erledigt (`fallback`),
 * landet am Riegel. Specs importieren `chromium`, `test` und `expect` aus diesem Modul, nie direkt aus
 * `@playwright/test` (Statik-Prüfung in `netzriegel.spec.ts`). Electron-Tests nutzen den Riegel nicht (siehe dort).
 */
const blocked: string[] = [];

/** Erlaubt: nur Loopback per Name `127.0.0.1` oder `localhost` (alle Ports). */
export function isLoopback(url: URL): boolean {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost";
}

/** Abgebrochene Anfragen seit Prozessstart (Kopie). */
export function riegelBlocked(): readonly string[] {
  return [...blocked];
}

export async function installRiegel(context: BrowserContext): Promise<void> {
  await context.route((url) => !isLoopback(url), async (route) => {
    blocked.push(route.request().url());
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket((url) => !isLoopback(url), async (socket) => {
    blocked.push(socket.url());
    await socket.close({ code: 1008, reason: "Netzriegel (P-001)" });
  });
}

function guarded(browser: Browser): Browser {
  const newContext = async (options: BrowserContextOptions = {}): Promise<BrowserContext> => {
    const context = await browser.newContext({ serviceWorkers: "block", ...options });
    await installRiegel(context);
    return context;
  };
  const newPage = async (options: BrowserContextOptions = {}): Promise<Page> => {
    // Wie `browser.newPage()`: eigener Context, der mit der Seite geschlossen wird.
    const context = await newContext(options);
    const page = await context.newPage();
    // Schließt der Browser zuerst, ist der Context schon weg; das ist kein Fehler.
    page.once("close", () => void context.close().catch(() => undefined));
    return page;
  };
  return new Proxy(browser, {
    get(target, property) {
      if (property === "newContext") {
        return newContext;
      }
      if (property === "newPage") {
        return newPage;
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** `chromium` mit Netzriegel auf jedem Context; sonst wie das Original. */
export const chromium = {
  async launch(options?: LaunchOptions): Promise<Browser> {
    return guarded(await playwrightChromium.launch(options));
  },
};
