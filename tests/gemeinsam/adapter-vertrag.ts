import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser, type BrowserContext, type Page } from "../e2e/riegel.js";
import type { NavigationAdmission, PageAdapter } from "../../src/core/ports.js";
import { JumpClock } from "./jump-clock.js";
import { boundGate, course } from "./gate.js";
import { OPEN_LIMIT, OPEN } from "./frist.js";

/**
 * Vertragstest für PageAdapter gegen echtes Chromium (OR-40d §3.4, LB-40e). Parameter ist die Adapterfabrik; derselbe
 * Vertrag gilt für den Electron-Adapter (OR-SHELL H1), sobald es einen Chromium-Rahmen für ihn gibt. Server nur auf
 * 127.0.0.1 (P-001), Seiten mit Demo-Inhalt (P-003).
 */
export interface AdapterUnderTest {
  readonly adapter: PageAdapter;
  /** Budget je Vorgang in ms (bestimmt die Wartezeit der Ablauf-Fälle). */
  readonly budgetMs: number;
}
export type AdapterFactory = (page: Page) => AdapterUnderTest;

const groupsPage = (extraHead = "") => `<!doctype html><html><head><meta charset="utf-8">${extraHead}</head><body>
<table class="b3k-data"><tr><td class="ver_id">9001</td><td class="action"><form name="LVA_9001" method="get" action="DLVO">
<input type="hidden" name="SPP" value="2"><button type="submit">anmelden</button></form></td></tr></table></body></html>`;

/** Seiten je Pfad: `hang` antwortet nie, `loop` blockiert nach DOMContentLoaded, `self` navigiert selbst weiter. */
const pages: Record<string, string> = {
  "DLVO": groupsPage(),
  "dialog": groupsPage(`<script>document.addEventListener("DOMContentLoaded", () => { document.title = String(confirm("Demo-Frage")); alert("Demo"); });</script>`),
  // G1: Schleife nach dem Ladeereignis (Chromium meldet DOMContentLoaded erst nach den Handlern).
  "loop": groupsPage(`<script>document.addEventListener("DOMContentLoaded", () => { setTimeout(() => { for (;;) {} }, 0); });</script>`),
  // Schleife im Handler selbst: Das Ladeereignis kommt nie (Ablauf beim Laden).
  "loop-handler": groupsPage(`<script>document.addEventListener("DOMContentLoaded", () => { for (;;) {} });</script>`),
  // Dokumentwechsel nach dem Ladeereignis, bevor gelesen werden kann (Handler blockiert, bis die neue Seite da ist).
  "self": groupsPage(`<script>document.addEventListener("DOMContentLoaded", () => { location.replace("DLVO?SPP=9"); const t = Date.now(); while (Date.now() - t < 400) {} });</script>`),
};

interface Server {
  readonly base: string;
  readonly requests: string[];
  close(): Promise<void>;
}

async function startServer(): Promise<Server> {
  const requests: string[] = [];
  const held: ServerResponse[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname.split("/").at(-1) ?? "";
    requests.push(path);
    if (path === "hang") {
      held.push(response);
      return;
    }
    const body = pages[path];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    response.end(body ?? "nicht gefunden");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/kdcs/demo/s/`,
    requests,
    close: async () => {
      for (const response of held) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function counting() {
  const log = { asked: 0, started: 0 };
  const admit: NavigationAdmission = () => {
    log.asked += 1;
    return { ok: true, value: { start: () => { log.started += 1; } } };
  };
  return { log, admit };
}

/** `launch` kommt aus der Spec (`chromium` aus `./riegel.js`, Statikprüfung in netzriegel.spec.ts). */
export function adapterVertrag(name: string, factory: AdapterFactory, launch: () => Promise<Browser>): void {
  test.describe(`PageAdapter-Vertrag: ${name}`, () => {
    test.describe.configure({ mode: "serial", timeout: 180_000 });
    let browser: Browser;
    let context: BrowserContext;
    let page: Page;
    let server: Server;

    test.beforeAll(async () => {
      browser = await launch();
      server = await startServer();
    });
    test.afterAll(async () => {
      await browser.close();
      await server.close();
    });
    test.beforeEach(async () => {
      context = await browser.newContext();
      page = await context.newPage();
      server.requests.length = 0;
    });
    test.afterEach(async () => {
      await context.close();
    });

    test("Zulassung vor jeder Navigation; je Zulassung genau ein Request", async () => {
      const { adapter } = factory(page);
      const { log, admit } = counting();
      for (let round = 0; round < 3; round++) {
        const result = await adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, OPEN_LIMIT);
        expect(result.ok && result.value.kind).toBe("GROUPS");
      }
      expect(log).toEqual({ asked: 3, started: 3 });
      expect(server.requests).toEqual(["DLVO", "DLVO", "DLVO"]);
    });

    test("Ablehnung ohne Navigation", async () => {
      const { adapter } = factory(page);
      const refusal = { code: "timeout" as const, details: "late-start" };
      expect(await adapter.loadAndScan(`${server.base}DLVO?SPP=1`, () => ({ ok: false, error: refusal }), OPEN_LIMIT)).toEqual({ ok: false, error: refusal });
      expect(server.requests).toEqual([]);
    });

    test("not-started vor dem Versand (Tab nicht nutzbar): nicht gefragt, nichts gebucht", async () => {
      const { adapter } = factory(page);
      await page.close();
      const { log, admit } = counting();
      const result = await adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, OPEN_LIMIT);
      expect(result).toEqual({ ok: false, error: { code: "timeout", details: "not-started" } });
      expect(log).toEqual({ asked: 0, started: 0 });
      expect(server.requests).toEqual([]);
    });

    test("Abbruch nach dem Versand (Server antwortet nie) → gebucht, ungeklärter Start, danach wieder nutzbar", async () => {
      const { adapter, budgetMs } = factory(page);
      const { log, admit } = counting();
      const started = Date.now();
      const result = await adapter.loadAndScan(`${server.base}hang`, admit, OPEN_LIMIT);
      expect(Date.now() - started).toBeLessThan(budgetMs + 2_000);
      expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "unclear-start" } });
      expect(log).toEqual({ asked: 1, started: 1 });
      const next = await adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, OPEN_LIMIT);
      expect(next.ok && next.value.kind).toBe("GROUPS");
    });

    test("Dokumentwechsel nach dem Ladeereignis → io/document-changed, gebucht, nie Snapshot des fremden Dokuments", async () => {
      const { adapter } = factory(page);
      const { log, admit } = counting();
      const result = await adapter.loadAndScan(`${server.base}self?SPP=1`, admit, OPEN_LIMIT);
      expect(result).toEqual({ ok: false, error: { code: "io", details: "document-changed" } });
      expect(log.started).toBe(1);
    });

    test("Dialog wird nur abgewiesen (confirm → false), Seite wird gelesen", async () => {
      const { adapter } = factory(page);
      const { admit } = counting();
      const result = await adapter.loadAndScan(`${server.base}dialog?SPP=1`, admit, OPEN_LIMIT);
      expect(result.ok && result.value.kind).toBe("GROUPS");
      expect(await page.title()).toBe("false");
    });

    test("Absturz → crashed; Ersatz über das Gate lädt im neuen Tab", async () => {
      const first = factory(page);
      const fresh = await context.newPage();
      const { admit } = counting();
      expect((await first.adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, OPEN_LIMIT)).ok).toBe(true);
      // Absturz wie in lb27/lb28 (Testcode, kein Adapterweg).
      void page.goto("chrome://crash").catch(() => undefined);
      await expect.poll(() => first.adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, OPEN_LIMIT))
        .toEqual({ ok: false, error: { code: "crashed" } });
      let replaced = 0;
      const gate = boundGate(first.adapter, new JumpClock(1000.5), {
        fireAt: 1000,
        onCrash: () => { replaced += 1; return factory(fresh).adapter; },
      }).gate;
      const loaded = await gate.load(course(`${server.base}DLVO?SPP=1`), "fire", OPEN);
      expect(replaced).toBe(1);
      expect(loaded.ok && loaded.value.kind).toBe("GROUPS");
    });

    for (const [path, details] of [["loop", "scan"], ["loop-handler", "domcontentloaded"]] as const) {
      test(`G1: Endlosschleife (${path}) → Ablauf im Budget (${details}), gebucht, Tab ersetzt, Gate wieder frei`, async () => {
        const { adapter, budgetMs } = factory(page);
        const clock = new JumpClock(1000.5);
        const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
        const started = Date.now();
        const result = await gate.load(course(`${server.base}${path}?SPP=1`), "fire", OPEN);
        expect(Date.now() - started).toBeLessThan(budgetMs + 2_000);
        expect(result).toEqual({ ok: false, error: { code: "timeout", details } });
        expect(gate.stats.loads).toBe(1);
        clock.time = 1001;
        const next = await gate.load(course(`${server.base}DLVO?SPP=1`), "fire", OPEN);
        expect(next.ok && next.value.kind).toBe("GROUPS");
        expect(gate.stats.loads).toBe(2);
      });
    }
  });
}
