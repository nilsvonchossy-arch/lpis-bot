/**
 * PageAdapter-Vertrag im Hauptprozess (OR-SHELL §7.1, UI-3-H1, UI-3-ANSCHLUSS): dieselben Fälle und Erwartungen wie
 * `tests/gemeinsam/adapter-vertrag.ts` (Playwright-Adapter), hier für den Electron-Adapter, weil der Haken in der App
 * läuft und keinen Testcode laden darf (Riegel R1c). Server nur auf 127.0.0.1 (P-001), Demo-Seiten (P-003). Nur unter
 * dem Testschalter (`test-hooks-electron.ts`).
 *
 * Übernommen: Zulassung je Navigation, Ablehnung ohne Navigation, `not-started` vor dem Versand, Abbruch nach dem
 * Versand (ungeklärter Start, danach nutzbar), Dokumentwechsel nach dem Ladeereignis, Dialog nur abgewiesen. Nicht
 * übernommen (brauchen das Test-Gate `boundGate` bzw. `chrome://crash`): Absturz mit Ersatz, Endlosschleifen G1.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { NavigationAdmission, OperationLimit, PageAdapter } from "../core/ports.js";

export interface ContractCase {
  readonly name: string;
  readonly result: unknown;
  readonly expected: unknown;
  readonly requests: number;
  readonly expectedRequests: number;
}

export interface ContractTab {
  readonly adapter: PageAdapter;
  /** Titel der Seite im Tab (Dialog-Fall). */
  title(): Promise<string | null>;
  /** Tab schließen (Testcode, kein Adapterweg). */
  close(): Promise<void>;
}

const open: OperationLimit = { budgetMs: Number.POSITIVE_INFINITY, reason: "caller" };

const groupsPage = (extraHead = "") => `<!doctype html><html><head><meta charset="utf-8">${extraHead}</head><body>
<table class="b3k-data"><tr><td class="ver_id">9001</td><td class="action"><form name="LVA_9001" method="get" action="DLVO">
<input type="hidden" name="SPP" value="2"><button type="submit">anmelden</button></form></td></tr></table></body></html>`;

const pages: Readonly<Record<string, string>> = {
  DLVO: groupsPage(),
  dialog: groupsPage(`<script>document.addEventListener("DOMContentLoaded", () => { document.title = String(confirm("Demo-Frage")); alert("Demo"); });</script>`),
  self: groupsPage(`<script>document.addEventListener("DOMContentLoaded", () => { location.replace("DLVO?SPP=9"); const t = Date.now(); while (Date.now() - t < 400) {} });</script>`),
};

async function startServer() {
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

const kind = (result: Awaited<ReturnType<PageAdapter["loadAndScan"]>>) => (result.ok ? result.value.kind : result.error);

/** Spielt die Fälle der Reihe nach mit je frischem Tab. Budget je Vorgang `budgetMs` (Haken: 5 s). */
export async function runAdapterContract(options: { readonly createTab: () => ContractTab | Promise<ContractTab>; readonly budgetMs?: number }): Promise<ContractCase[]> {
  const budgetMs = options.budgetMs ?? 5_000;
  const server = await startServer();
  const cases: ContractCase[] = [];
  const only = (path: string) => server.requests.filter((entry) => entry === path).length;
  const fresh = () => {
    server.requests.length = 0;
    return options.createTab();
  };
  const close = (tab: ContractTab) => tab.close();
  try {
    {
      const tab = await fresh();
      const { log, admit } = counting();
      const kinds: unknown[] = [];
      for (let round = 0; round < 3; round++) kinds.push(kind(await tab.adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, open)));
      cases.push({
        name: "Zulassung vor jeder Navigation; je Zulassung genau ein Request",
        result: { kinds, log }, expected: { kinds: ["GROUPS", "GROUPS", "GROUPS"], log: { asked: 3, started: 3 } },
        requests: server.requests.length, expectedRequests: 3,
      });
      await close(tab);
    }
    {
      const tab = await fresh();
      const refusal = { code: "timeout" as const, details: "late-start" };
      const result = await tab.adapter.loadAndScan(`${server.base}DLVO?SPP=1`, () => ({ ok: false, error: refusal }), open);
      cases.push({ name: "Ablehnung ohne Navigation", result, expected: { ok: false, error: refusal }, requests: server.requests.length, expectedRequests: 0 });
      await close(tab);
    }
    {
      const tab = await fresh();
      await close(tab);
      const { log, admit } = counting();
      const result = await tab.adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, open);
      cases.push({
        name: "not-started vor dem Versand (Tab geschlossen): nicht gefragt, nichts gebucht",
        result: { result, log }, expected: { result: { ok: false, error: { code: "timeout", details: "not-started" } }, log: { asked: 0, started: 0 } },
        requests: server.requests.length, expectedRequests: 0,
      });
    }
    {
      const tab = await fresh();
      const { log, admit } = counting();
      const started = Date.now();
      const result = await tab.adapter.loadAndScan(`${server.base}hang`, admit, open);
      const withinBudget = Date.now() - started < budgetMs + 2_000;
      const next = kind(await tab.adapter.loadAndScan(`${server.base}DLVO?SPP=1`, admit, open));
      cases.push({
        name: "Abbruch nach dem Versand (Server antwortet nie) → gebucht, ungeklärter Start, danach wieder nutzbar",
        result: { result, withinBudget, log, next },
        expected: { result: { ok: false, error: { code: "invalid-state", details: "unclear-start" } }, withinBudget: true, log: { asked: 2, started: 2 }, next: "GROUPS" },
        requests: only("hang"), expectedRequests: 1,
      });
      await close(tab);
    }
    {
      const tab = await fresh();
      const { log, admit } = counting();
      const result = await tab.adapter.loadAndScan(`${server.base}self?SPP=1`, admit, open);
      cases.push({
        name: "Dokumentwechsel nach dem Ladeereignis → io/document-changed, gebucht",
        result: { result, started: log.started }, expected: { result: { ok: false, error: { code: "io", details: "document-changed" } }, started: 1 },
        requests: only("self"), expectedRequests: 1,
      });
      await close(tab);
    }
    {
      const tab = await fresh();
      const { admit } = counting();
      const result = kind(await tab.adapter.loadAndScan(`${server.base}dialog?SPP=1`, admit, open));
      const title = await tab.title();
      cases.push({
        name: "Dialog wird nur abgewiesen (confirm → false), Seite wird gelesen",
        result: { result, title }, expected: { result: "GROUPS", title: "false" },
        requests: only("dialog"), expectedRequests: 1,
      });
      await close(tab);
    }
  } finally {
    await server.close();
  }
  return cases;
}
