import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "vite";
import { describe, expect, test, vi } from "vitest";
import { inspectionWithObservationsScript } from "../../src/core/lpis/exploration-dom.js";
import type { InspectElement, InspectNode } from "../../src/core/lpis/exploration-projection.js";
import { canLoadLoginRequest, canNavigateLogin, isLpisReturnPath, isOidcReturn } from "../../src/main/exploration-policy.js";
import type {
  attachExploration as AttachExploration, canReadHost as CanReadHost, commandFrom as CommandFrom,
  createReadTransport as CreateReadTransport, saveJson as SaveJson,
} from "../../src/main/exploration-electron.cjs";
import type { ExplorationCommand, ExplorationState } from "../../src/shared/exploration.js";
import { texts } from "../../src/renderer/texte.js";
import { emptyExport, schemaWords, type ExplorationExportV3 } from "../../src/shared/exploration-schema.js";

/** LB-ERK4 (Schema v6): feine Query-Diagnose und `sameSession` für Einträge ohne `query other` bzw. `kdcs-other`. */
const v6na = { queryKeys: "n-a", queryKeyShape: "n-a", queryValueShape: "n-a", queryForbidden: "n-a", sameSession: "n-a" } as const;

type ExportHandler = (event: unknown, command: ExplorationCommand) => Promise<ExplorationState>;
type RequestHandler = (
  details: { id?: number; url: string; method: string; resourceType: string; webContentsId?: number },
  decide: (result: { cancel: boolean }) => void,
) => void;

/** LB-ERK3-N2 F3: `onBeforeRedirect` der Session (Request-ID bleibt über die Weiterleitung gleich). */
type RedirectHandler = (details: { id: number; url: string; redirectURL: string; resourceType: string; webContentsId?: number }) => void;

type HeadersHandler = (
  details: Parameters<RequestHandler>[0] & { statusCode: number; responseHeaders: Record<string, string[]> },
  decide: (result: { cancel?: boolean }) => void,
) => void;

/** LB-ERK6-N2: Kopfzeilen der gerade gebauten net.request (Einmal-Wert des Transports). */
let currentHeaders: Record<string, string> = {};
/** LB-ERK6-N2: Kopfzeilen, die der Fake-Server tatsächlich erhält (nach `onBeforeSendHeaders`). */
const serverHeaders: Record<string, string>[] = [];
let requestSerial = 0;
/** LB-ERK7: Ressourcentyp, mit dem Chromium den Lese-Transport (`net.request`) im Netzfilter meldet. */
let readResourceType = "other";

type SendHeadersHandler = (
  details: Parameters<RequestHandler>[0] & { requestHeaders: Record<string, string> },
  respond: (result: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
) => void;

const electron = {
  getPath: vi.fn<() => string>(),
  showSaveDialog: vi.fn<() => Promise<{ canceled: boolean; filePath: string }>>(),
  handle: vi.fn<(channel: string, handler: ExportHandler) => void>(),
  onBeforeRequest: vi.fn<(handler: RequestHandler) => void>(),
  onBeforeRedirect: vi.fn<(handler: RedirectHandler) => void>(),
  onHeadersReceived: vi.fn<(handler: HeadersHandler) => void>(),
  onBeforeSendHeaders: vi.fn<(handler: SendHeadersHandler) => void>(),
  request: vi.fn<(options: { url: string }) => EventEmitter>(),
  openLogin: vi.fn<(contents: EventEmitter) => void>(),
  showMessageBox: vi.fn<(window: unknown, options: { message: string; title: string }) => Promise<unknown>>(async () => ({ response: 0 })),
  titles: [] as string[],
  console: vi.fn<(...values: unknown[]) => void>(),
};

class LoginWindow extends EventEmitter {
  static last: LoginWindow | undefined;
  constructor(readonly options: { title?: string } = {}) {
    super();
    LoginWindow.last = this;
  }
  readonly contentView = { addChildView() {} };
  removeMenu() {}
  getContentSize() { return [900, 720]; }
  isDestroyed() { return false; }
  setTitle(title: string) { electron.titles.push(title); }
  /** LB-ERK6: wie Electron kann `closed` nach `close()` später kommen (Unterressourcen der gelandeten Seite dazwischen). */
  static deferClose = false;
  close() { if (!LoginWindow.deferClose) this.emit("closed"); }
  finishClose() { this.emit("closed"); }
}

class LoginContents extends EventEmitter {
  readonly id = 21;
  /** LB-ERK4 G9: der Test kann ein neues Fenster anfragen (Sperre `window-open`). */
  windowOpen?: (details: { url: string }) => { action: string };
  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) { this.windowOpen = handler; }
  isDestroyed() { return false; }
  close() {}
  async loadURL() { electron.openLogin(this); }
}

class LoginView {
  readonly webContents = new LoginContents();
  setBounds() {}
}

const electronModule = {
  BrowserWindow: LoginWindow,
  WebContentsView: LoginView,
  app: { getPath: electron.getPath },
  dialog: { showSaveDialog: electron.showSaveDialog, showMessageBox: electron.showMessageBox },
  ipcMain: { handle: electron.handle },
  net: { request: electron.request },
  session: {
    fromPartition: () => ({
      getUserAgent: () => "",
      setUserAgent() {},
      setPermissionCheckHandler() {},
      setPermissionRequestHandler() {},
      on() {},
      webRequest: {
        onBeforeRequest: electron.onBeforeRequest, onBeforeRedirect: electron.onBeforeRedirect,
        onHeadersReceived: electron.onHeadersReceived, onBeforeSendHeaders: electron.onBeforeSendHeaders,
      },
    }),
  },
};

interface ExplorationModule {
  readonly attachExploration: typeof AttachExploration;
  readonly commandFrom: typeof CommandFrom;
  readonly saveJson: typeof SaveJson;
  readonly canReadHost: typeof CanReadHost;
  readonly createReadTransport: typeof CreateReadTransport;
  readonly readNonceHeader: string;
  readonly maxProvisional: number;
  /** Gebündelter Code des Hauptprozessmoduls (für den Bundle-Test T7). */
  readonly code: string;
}

async function bundle(path: string): Promise<string> {
  // Das Electron-Modul lokal als CommonJS bauen, da Vitest seine .cts-Datei nicht transformiert.
  const entry = fileURLToPath(new URL(path, import.meta.url));
  const bundled = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["cjs"] },
      rolldownOptions: { external: ["electron", /^node:/] },
    },
  });
  const result = Array.isArray(bundled) ? bundled[0] : bundled;
  const chunk = "output" in result ? result.output.find((item) => item.type === "chunk") : undefined;
  if (!chunk) {
    throw new Error("Export-Testmodul fehlt");
  }
  return chunk.code;
}

interface Timers { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout }

async function loadModule(
  clock: Pick<Performance, "now" | "timeOrigin"> = performance, timers: Timers = { setTimeout, clearTimeout }, globals: Record<string, unknown> = {},
): Promise<ExplorationModule> {
  const code = await bundle("../../src/main/exploration-electron.cts");
  const exports: Partial<ExplorationModule> = {};
  const require = createRequire(import.meta.url);
  new Script(code).runInNewContext({
    ...globals,
    URL,
    Error,
    performance: clock,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    // T6: jede Ausgabe des Moduls landet hier und wird auf Markerwerte geprüft.
    console: { log: electron.console, info: electron.console, warn: electron.console, error: electron.console, debug: electron.console },
    Buffer,
    exports,
    require: (name: string) => name === "electron" ? electronModule : require(name),
  });
  if (!exports.attachExploration || !exports.commandFrom || !exports.saveJson || !exports.canReadHost || !exports.createReadTransport) {
    throw new Error("Erkundungs-Einstieg fehlt");
  }
  return { ...exports, code } as ExplorationModule;
}

const loadExploration = async (clock?: Pick<Performance, "now" | "timeOrigin">, timers?: Timers) =>
  (await loadModule(clock, timers)).attachExploration;

function element(localName: string, attributes: Record<string, string>, ...childNodes: InspectNode[]): InspectElement {
  return {
    nodeType: 1, localName, childNodes, textContent: null,
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttributeNames: () => Object.keys(attributes),
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => Object.hasOwn(attributes, name),
  };
}

const text = (value: string): InspectNode => ({ nodeType: 3, textContent: value, childNodes: [] });
const fragment = (...childNodes: InspectNode[]): InspectNode => ({ nodeType: 11, textContent: null, childNodes });

/** T2 auf IPC-Ebene: Schlüssel und Strings nur aus dem Schema, Zahlen nur Ganzzahlen mit höchstens 3 Stellen (D-105). */
const words = schemaWords();
function foreignWords(value: unknown): string[] {
  if (typeof value === "string") return words.has(value) ? [] : [value];
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value <= 999 ? [] : [String(value)];
  if (Array.isArray(value)) return value.flatMap(foreignWords);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => [...(words.has(key) ? [] : [key]), ...foreignWords(item)]);
  }
  return [];
}

/** Isolated World im Test: führt das echte structureScript aus; das Template liefert je HTML die passenden Knoten. */
function isolatedWorld(pages: Record<string, InspectNode>, calls: string[] = []) {
  return async (_world: number, scripts: readonly { code: string }[]) => {
    calls.push(scripts[0].code);
    let content: InspectNode = fragment();
    const template = {
      get content() { return content; },
      set innerHTML(html: string) { content = pages[html] ?? fragment(); },
    };
    return new Script(scripts[0].code).runInNewContext({ document: { createElement: () => template } });
  };
}

const root = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/";
const newRoot = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/NEW-SESSION/";
const planNodes = fragment(
  element("form", { name: "ea_stupl" }),
  element("table", { class: "b3k-data" }, element("tbody", {}, element("tr", {},
    element("td", {}, element("a", { id: "S900001" }), text("PI Mira Fiktiv")),
    element("td", {}, element("a", { title: "Lehrveranstaltungsanmeldung", href: "DLVO?SPP=900001" }, text("LV-Anmeldung"))),
    element("td", {}, element("a", { title: "Lehrveranstaltungsanmeldung", href: "DLVO?SPP=900002#MARKER-HREF" }, text("LV-Anmeldung"))),
  ))),
);
const courseNodes = fragment(
  element("div", { class: "b3k_alert_content" }, text("Sie stehen auf der Warteliste. MARKER-ALERT")),
  element("table", { class: "b3k-data" }, element("tr", {},
    element("td", { class: "ver_id" }, element("a", { href: "#LV763491" }, text("763491"))),
    element("td", { class: "capacity" }, element("div", { class: "capacity_entry" }, text("7 / 9"))),
    element("td", { class: "action" },
      element("form", { name: "WLADD_763491", method: "post", action: "DLVO?SPP=900001" },
        element("input", { type: "hidden", name: "seed", value: "MARKER-SEED" }),
        element("input", { type: "submit", value: "eintragen" })),
      element("span", { class: "timestamp" }, text("ab 03.12.2026 16:30"))),
  )),
);

function emitRedirect(request: EventEmitter, status: number, url: string, location: string): void {
  request.emit("redirect", status, "GET", URL.parse(location, url)?.href ?? location, { Location: [location] });
}

function requests(pages: Record<string, string>, redirect: () => string | undefined, onEnd = () => {}) {
  electron.request.mockImplementation(({ url }) => {
    const request = new EventEmitter();
    currentHeaders = {};
    return Object.assign(request, {
      setHeader(name: string, value: string) { currentHeaders[name] = value; },
      abort() { request.emit("close"); },
      end() {
        onEnd();
        const target = redirect();
        if (url.endsWith("/lpis") && target) {
          emitRedirect(request, 302, url, target);
        } else {
          const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "text/html" } });
          request.emit("response", response);
          response.emit("data", Buffer.from(pages[url] ?? "LEER"));
          response.emit("end");
        }
        request.emit("close");
      },
    });
  });
}

test("Login, Rundgang, drei Proben und Export: nur Schema-Vokabular, Navigation und Namen bleiben flüchtig (A3, F3, F7)", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  try {
    const tenant = "12345678-1234-4000-8000-0123456789ab";
    const login = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?login_hint=PRIVATE-QUERY`;
    const output = join(directory, "export.json");
    const reportPath = join(directory, "erkundung-zwischenstand.json");
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    electron.openLogin.mockImplementation((contents) => {
      electron.onBeforeRequest.mock.lastCall?.[0]({ url: login, method: "GET", webContentsId: 21, resourceType: "mainFrame" }, vi.fn());
      electron.onBeforeRequest.mock.lastCall?.[0]({ url: "https://lv763491.wu.ac.at/x?LV=763491", method: "GET", resourceType: "image" }, vi.fn());
      contents.emit("did-navigate", {}, root, 200);
    });
    let tick = 2_000;
    const timeOrigin = 1_798_000_000_000;
    const mainFrame = {};
    const calls: string[] = [];
    const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({ PLAN: planNodes, COURSE: courseNodes }, calls) };
    const attach = await loadExploration({ timeOrigin, now: () => tick });
    const window = { webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0];
    let target: string | undefined;
    // K1: die erste Anfrage einer Probe kann länger dauern (restart 2,3 s → 2, idle 130 s → gesättigt 120).
    let delay = 0;
    requests({ [root]: "PLAN", [newRoot]: "PLAN", [`${root}DLVO?SPP=900001`]: "COURSE" }, () => target, () => { tick += 12 + delay; delay = 0; });
    attach(window);
    const states: ExplorationState[] = [];
    const run = async (command: unknown) => {
      const state = await electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command as ExplorationCommand);
      states.push(state);
      return state;
    };
    expect(await run({ action: "login", names: ["Mira Fiktiv", "MARKER-NAME"] })).toMatchObject({ canProbeSilent: true });
    expect(calls.every((code) => !code.includes("MARKER-NAME"))).toBe(true);
    const checkpoint = await readFile(reportPath, "utf8");
    attach(window);
    target = newRoot;
    tick = 62_000;
    delay = 2_300;
    await run({ action: "restart" });
    tick = 122_000;
    await run({ action: "silent" });
    tick = 2_222_024;
    delay = 130_000;
    await run({ action: "idle" });
    expect(await run({ action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    // Der Zwischenstand enthält wie bisher loginAtMs (nur lokal, nie im Export); der Zeitstempel zählt dort nicht.
    const stored = [json, checkpoint, await readFile(reportPath, "utf8"), JSON.stringify(states)];
    const markers = [
      tenant, "PRIVATE-QUERY", "PRIVATE-INSTANCE", "PRIVATE-SESSION", "NEW-SESSION", "MARKER-ALERT", "MARKER-HREF", "MARKER-NAME",
      "MARKER-SEED", "Mira", "763491", "900001", "900002", "7 / 9", "03.12.2026", "DLVO?", "lv763491", "wu.ac.at", "microsoftonline",
      String(timeOrigin + 2000),
    ];
    for (const content of stored) {
      for (const marker of markers) {
        if (marker === String(timeOrigin + 2000) && content !== json && !content.startsWith("[")) continue;
        expect(content, marker).not.toContain(marker);
      }
    }
    expect(json).not.toMatch(/loginAtMs|lastPathDigest/);
    const exported: ExplorationExportV3 = JSON.parse(json);
    expect(foreignWords(exported)).toEqual([]);
    expect(exported.structures.map((structure) => [structure.page, structure.detected])).toEqual([["plan", "plan"], ["course", "course"]]);
    const course = exported.structures[1];
    expect(course.alerts).toEqual(["WAITLISTED"]);
    expect(course.rows[0]).toMatchObject({
      forms: [{ prefix: { class: "WLADD" }, seedInput: true }],
      submits: [{ tag: "input", type: "submit", label: "eintragen" }],
      capacity: { counterFormat: true }, timestamp: { format: "ab-exact" },
    });
    expect(exported.pages).toContainEqual({ page: "course", result: "captured" });
    expect(exported.network).toEqual(expect.arrayContaining([
      { hostClass: "microsoft-login", allowed: true, count: 1 }, { hostClass: "wu-other", allowed: false, count: 1 },
    ]));
    expect(exported.login).toMatchObject({ truncated: false });
    expect(exported.login.trail[0]).toEqual({ hostClass: "microsoft-login", allowed: true });
    expect(exported.probes).toEqual({
      restart: { result: "direct", minutesSinceLogin: 1, durationS: 2, sessionPathChanged: true },
      silent: { result: "direct", minutesSinceLogin: 2, durationS: 0, sessionPathChanged: false },
      idle: { result: "direct", minutesSinceLogin: 37, durationS: 120, sessionPathChanged: false },
    });
    expect(JSON.parse(await readFile(reportPath, "utf8"))).toMatchObject({ report: exported });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("F3: die names-Nutzlast wird beim Prüfen des Befehls verworfen", async () => {
  const { commandFrom } = await loadModule();
  expect(commandFrom({ action: "login", names: ["Mira Fiktiv"] })).toEqual({ action: "login" });
  expect(commandFrom({ action: "login" })).toEqual({ action: "login" });
  expect(JSON.stringify(commandFrom({ action: "login", names: ["Mira Fiktiv"], extra: "Mira" }))).not.toContain("Mira");
  expect(commandFrom({ action: "abmelden" })).toBeUndefined();
});

test.each([
  ["v1", { schemaVersion: 1, snapshots: [{ page: "plan", html: "<p>Mira Fiktiv 763491</p>" }], hosts: [{ host: "mira.example.invalid", allowed: false }] }],
  ["v2", { report: { schemaVersion: 2, snapshots: [{ page: "course", html: "<p>Mira Fiktiv</p>" }], loginUrls: ["https://x.invalid/?Mira"] }, loginAtMs: 5 }],
  ["v3 mit Zusatzfeld", { report: { ...emptyExport, extra: "Mira Fiktiv" } }],
  ["beschädigt", "{ Mira Fiktiv"],
])("F6: alter Zwischenstand %s wird verworfen, gelöscht und gemeldet", async (_name, stored) => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const reportPath = join(directory, "erkundung-zwischenstand.json");
  const output = join(directory, "export.json");
  try {
    await writeFile(reportPath, typeof stored === "string" ? stored : JSON.stringify(stored));
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    const mainFrame = {};
    const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({}) };
    const attach = await loadExploration();
    attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
    const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
    const state = await run({ action: "state" });
    expect(state).toMatchObject({ notice: "checkpoint-discarded", hasReport: false, canProbeRestart: false });
    await expect(access(reportPath)).rejects.toThrow();
    expect(await run({ action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    expect(json).not.toMatch(/Mira|763491|snapshots|html/);
    expect(JSON.parse(json)).toEqual(emptyExport);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("A2: saveJson schreibt nur geprüfte Kopien und bei Schemafehler gar nichts", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  try {
    const { saveJson } = await loadModule();
    const bad = join(directory, "bad.json");
    const outcome = (promise: Promise<void>) => promise.then(() => "geschrieben", () => "abgelehnt");
    expect(await outcome(saveJson(bad, { ...emptyExport, extra: "Mira" } as unknown as ExplorationExportV3))).toBe("abgelehnt");
    expect(await outcome(saveJson(bad, { report: { ...emptyExport, rejectedStructures: -1 } }))).toBe("abgelehnt");
    await expect(access(bad)).rejects.toThrow();
    // Auch eine nicht aufzählbare eigene Eigenschaft ist ein fremdes Feld.
    const hidden = { ...emptyExport };
    Object.defineProperty(hidden, "hidden", { value: "Mira", enumerable: false });
    expect(await outcome(saveJson(bad, hidden))).toBe("abgelehnt");
    await expect(access(bad)).rejects.toThrow();
    const good = join(directory, "good.json");
    await saveJson(good, { report: emptyExport, loginAtMs: 5 });
    expect(JSON.parse(await readFile(good, "utf8"))).toEqual({ report: emptyExport, loginAtMs: 5 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("L5: eine Struktur mit fremdem Feld wird verworfen, gezählt und als nicht auswertbar gemeldet", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  try {
    const output = join(directory, "export.json");
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    electron.openLogin.mockImplementation((contents) => contents.emit("did-navigate", {}, root, 200));
    const mainFrame = {};
    const webContents = {
      mainFrame,
      async executeJavaScriptInIsolatedWorld(world: number, scripts: readonly { code: string }[]) {
        const result = await isolatedWorld({ PLAN: planNodes })(world, scripts) as { structure: Record<string, unknown> };
        return { ...result, structure: { ...result.structure, leak: "Mira Fiktiv" } };
      },
    };
    requests({ [root]: "PLAN" }, () => undefined);
    const attach = await loadExploration();
    attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
    const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
    expect((await run({ action: "login" })).pages[0]).toEqual({ page: "plan", result: "unavailable" });
    expect(await run({ action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    expect(json).not.toContain("Mira");
    const exported: ExplorationExportV3 = JSON.parse(json);
    expect(exported.structures).toEqual([]);
    expect(exported.rejectedStructures).toBe(exported.pages.filter(({ result }) => result === "unavailable").length);
    expect(exported.rejectedStructures).toBeGreaterThanOrEqual(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("E1 (PR-08c): Transport fordert fremden Host an → der Filter bricht ab, der Lesezugriff scheitert laut", async () => {
  const { createReadTransport, canReadHost } = await loadModule();
  const seen: [string, boolean][] = [];
  // Wie Chromium: Jede net.request läuft durch den Lese-Zweig des Filters; abgebrochen heißt Fehler, keine Antwort.
  let gate: ReturnType<typeof CreateReadTransport> | undefined;
  electron.request.mockImplementation(({ url }) => {
    const request = new EventEmitter();
    currentHeaders = {};
    return Object.assign(request, {
      setHeader(name: string, value: string) { currentHeaders[name] = value; },
      abort() { request.emit("close"); },
      end() {
        const read = gate!.isRead({ url, method: "GET" }, currentHeaders);
        seen.push([url, read]);
        if (read) {
          const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "text/html" } });
          request.emit("response", response);
          response.emit("data", Buffer.from("PLAN"));
          response.emit("end");
        } else {
          request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
        }
        request.emit("close");
      },
    });
  });
  const refused = vi.fn<Parameters<typeof CreateReadTransport>[2]>();
  const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
  gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], refused);
  const read = (url: string) => gate!.transport.request({ url, method: "GET", redirect: "manual" });

  const foreign = [
    "https://evil.example/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/",
    "https://lpis.wu.ac.at.evil.example/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/",
    "https://lv763491.wu.ac.at/x",
    "http://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/",
    "https://lpis.wu.ac.at:8443/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/",
    "https://user@lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/",
  ];
  for (const url of foreign) {
    await expect(read(url), url).rejects.toThrow("Exploration request failed");
  }
  await expect(read(root)).resolves.toEqual({ status: 200, html: "PLAN" });
  expect(seen).toEqual([...foreign.map((url) => [url, false]), [root, true]]);
  // Auch ein erlaubter Host gilt nur, solange genau er vom Transport angefordert wird.
  expect(gate.isRead({ url: root, method: "GET" })).toBe(false);
  expect(refused).not.toHaveBeenCalled();

  // Schranke selbst: LPIS-Ursprung und Login-Ziele der Policy, sonst nichts.
  for (const url of [root, `${root}DLVO?SPP=900001`, "https://lpis.wu.ac.at/lpis", "https://bach.wu.ac.at/x", "https://login.microsoftonline.com/common"]) {
    expect(canReadHost(url), url).toBe(true);
  }
  for (const url of [...foreign, "https://aadcdn.msauth.net/x.js", "https://www.wu.ac.at/", "not a url"]) {
    expect(canReadHost(url), url).toBe(false);
  }
});

test("T7 zur Laufzeit: das gebündelte Hauptprozessmodul enthält den Masken- und Anonymizer-Code nicht", async () => {
  const { code } = await loadModule();
  const maskCode = /\b(?:anonymizeLoginUrl|anonymizeHost|maskHostNumbers|createInspector|inspectionScript|beginProjectionExport|__lpisProjectionIds)\b|function anonymize\b/;
  expect(code).toContain("createStructureCollector");
  expect(code).not.toMatch(maskCode);
  // Gegenprobe: Der Detektor findet den Masken-Code, sobald er im Bündel steckt.
  expect(await bundle("../../src/main/exploration-anonymizer.ts")).toMatch(maskCode);
});

test("Aktionsbeobachtung unterscheidet passiven Text und spans von interaktiven Elementen", () => {
  const cells = [{}, {}].map((cell) => ({ contains: (node: object) => node !== cell }));
  const node = (content: string, span: boolean, interactive: boolean) => {
    const parent = {
      nodeType: 1,
      closest(selector: string): object | null {
        if (selector === "td.action") return cells[0];
        if (selector === "span") return span ? this : null;
        return interactive ? this : null;
      },
    };
    return { textContent: content, nodeType: 3, parentElement: parent };
  };
  const fragment = { childNodes: [], querySelectorAll: (selector: string) => selector === "td.action" ? cells : [] };
  const document = {
    createElement: () => ({ innerHTML: "", content: fragment }),
    createTreeWalker(cell: object) {
      const inputs = cell === cells[0] ? [node("Abmeldefrist MARKER", false, false), node("Austragen", true, false), node("WLDEL", true, true)] : [];
      return { nextNode: () => inputs.shift() };
    },
  };
  const inspection: unknown = new Script(inspectionWithObservationsScript("")).runInNewContext({ document, NodeFilter: { SHOW_TEXT: 4 } });
  expect(inspection).toMatchObject({ actionCells: [[{ element: "text", token: "abmeld" }, { element: "span", token: "austrag" }], []] });
  expect(JSON.stringify(inspection)).not.toContain("MARKER");
});

/** Fake-Uhr für das Ruhe-Zeitlimit im Login-Fenster (T5): Zeitgeber laufen nur, wenn der Test die Zeit vorstellt. */
function fakeTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers = {
    setTimeout: ((run: () => void, ms: number) => {
      const id = next++;
      pending.set(id, { at: now + ms, run });
      return id;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((id: number | undefined) => { if (id !== undefined) pending.delete(id); }) as unknown as typeof clearTimeout,
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of [...pending]) {
      if (timer.at <= now) {
        pending.delete(id);
        timer.run();
      }
    }
  };
  return { timers, advance, pending };
}

type Send = (url: string, method: string, resourceType: string, webContentsId?: number, id?: number) => boolean;
/** Hauptrahmen: 302 der laufenden Anfrage (`from`, Standard: letzte Hauptrahmen-Anfrage) → onBeforeRedirect + will-redirect. */
type Navigate = (url: string, isMainFrame?: boolean, from?: { id: number; url: string }) => boolean;
interface ChainControl {
  readonly send: Send;
  readonly navigate: Navigate;
  readonly receiveLocation: (location: string) => boolean;
  readonly contents: EventEmitter;
  readonly close: () => void;
  /** LB-ERK3-N1 F3: neue Hauptnavigation des Login-Fensters (`did-start-navigation`). */
  readonly start: (url: string, isMainFrame?: boolean) => void;
}

/**
 * LB-46/OR-ERK1: Fake-Login-Kette wie bei Nils (Keycloak → Microsoft → KMSI → Keycloak → LPIS mit OIDC-Query). `finish`
 * steuert das Ende; `opened` darf nach dem Öffnen weitere Schritte einspielen (z. B. Zeit vorstellen).
 */
async function loginChain(
  finish: (control: ChainControl) => void, timers?: Timers,
  /** LB-ERK6: eigene Uhr und Befehle zwischen Login und Export (z. B. Leerlauf-Probe). */
  extra: { clock?: Pick<Performance, "now" | "timeOrigin">; after?: (run: (command: ExplorationCommand) => Promise<unknown>, reads: readonly [string, boolean][]) => Promise<void> } = {},
) {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const output = join(directory, "export.json");
  const reportPath = join(directory, "erkundung-zwischenstand.json");
  electron.getPath.mockReturnValue(directory);
  electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
  electron.showMessageBox.mockClear();
  electron.console.mockClear();
  electron.titles.length = 0;
  const decisions: [string, boolean][] = [];
  const prevented: string[] = [];
  electron.openLogin.mockImplementation((contents) => {
    const filter = electron.onBeforeRequest.mock.lastCall![0];
    // LB-ERK3-N2 F3: Request-IDs wie in Chromium – eine Weiterleitung behält die ID der Anfrage, die weitergeleitet wurde.
    let nextId = 100;
    let lastMain: { id: number; url: string } | undefined;
    let pending: { id: number; url: string } | undefined;
    const send: Send = (url, method, resourceType, webContentsId = 21, explicitId) => {
      const id = explicitId ?? (pending?.url === url ? pending.id : nextId++);
      if (pending?.url === url) pending = undefined;
      let allowed = false;
      filter({ id, url, method, resourceType, webContentsId }, ({ cancel }) => { allowed = !cancel; });
      decisions.push([`${method} ${resourceType} ${url}`, allowed]);
      if (resourceType === "mainFrame" && webContentsId === 21) lastMain = { id, url };
      return allowed;
    };
    const navigate: Navigate = (url, isMainFrame = true, from = lastMain) => {
      if (isMainFrame && from) {
        electron.onBeforeRedirect.mock.lastCall?.[0]({ id: from.id, url: from.url, redirectURL: url, resourceType: "mainFrame", webContentsId: 21 });
        pending = { id: from.id, url };
      }
      let stopped = false;
      contents.emit("will-redirect", { url, isMainFrame, preventDefault: () => { stopped = true; prevented.push(url); } });
      return !stopped;
    };
    send("https://lpis.wu.ac.at/lpis", "GET", "mainFrame");
    send("https://bach-id.wu.ac.at/realms/PRIVATE-REALM/protocol/openid-connect/auth?client_id=lpis&state=PRIVATE-STATE", "GET", "mainFrame");
    send("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x", "GET", "mainFrame");
    send("https://aadcdn.msauth.net/shared/PRIVATE-ASSET.js", "GET", "script");
    send("https://browser.events.data.microsoft.com/OneCollector/1.0/", "POST", "xhr");
    const start = (url: string, isMainFrame = true) => {
      contents.emit("did-start-navigation", { url, isMainFrame, isSameDocument: false });
    };
    send("https://login.microsoftonline.com/kmsi", "POST", "mainFrame");
    // LB-ERK3-N1 F3: Microsoft schickt das Formular an bach-id (neue Hauptnavigation); Keycloak leitet von dort per 302
    // zu LPIS weiter. Rückleitungen in den Tests sind deshalb `navigate` (will-redirect) dieser Navigation.
    start("https://bach-id.wu.ac.at/realms/PRIVATE-REALM/broker/wu/endpoint");
    send("https://bach-id.wu.ac.at/realms/PRIVATE-REALM/broker/wu/endpoint", "POST", "mainFrame");
    const receiveLocation = (location: string) => {
      let allowed = true;
      electron.onHeadersReceived.mock.lastCall?.[0]({
        url: lastMain?.url ?? "https://lpis.wu.ac.at/lpis", method: "POST", resourceType: "mainFrame", webContentsId: 21,
        statusCode: 302, responseHeaders: { Location: [location] },
      }, ({ cancel }) => { allowed = cancel !== true; });
      return allowed;
    };
    finish({ send, navigate, receiveLocation, contents, close: () => LoginWindow.last?.close(), start });
  });
  const mainFrame = {};
  const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({ PLAN: planNodes, COURSE: courseNodes }) };
  const read: string[] = [];
  const readDecisions: [string, boolean][] = [];
  requests({ [root]: "PLAN", [`${root}DLVO?SPP=900001`]: "COURSE" }, () => undefined);
  const request = electron.request.getMockImplementation()!;
  electron.request.mockImplementation((options) => {
    read.push(options.url);
    // LB-ERK6/N2: wie Chromium läuft der Lese-Transport durch beide Filterschritte (resource other): erst
    // `onBeforeRequest`, beim Senden `onBeforeSendHeaders` mit den gesetzten Kopfzeilen (Einmal-Wert).
    const headers: Record<string, string> = {};
    const shell = new EventEmitter();
    return Object.assign(shell, {
      setHeader(name: string, value: string) { headers[name] = value; },
      abort() { shell.emit("close"); },
      end() {
        const details = { id: ++requestSerial, url: options.url, method: "GET", resourceType: readResourceType, webContentsId: readWebContentsId };
        let allowed = false;
        electron.onBeforeRequest.mock.lastCall![0](details, ({ cancel }) => { allowed = !cancel; });
        let sent: Record<string, string> | undefined;
        if (allowed) {
          electron.onBeforeSendHeaders.mock.lastCall![0]({ ...details, requestHeaders: headers }, (result) => {
            allowed = result.cancel !== true;
            sent = result.requestHeaders ?? headers;
          });
        }
        readDecisions.push([options.url, allowed]);
        if (allowed) {
          serverHeaders.push(sent ?? {});
          const inner = request(options);
          inner.on("response", (response) => shell.emit("response", response));
          inner.on("error", (error) => shell.emit("error", error));
          inner.on("close", () => shell.emit("close"));
          (inner as unknown as { end(): void }).end();
          return;
        }
        shell.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
        shell.emit("close");
      },
    });
  });
  const attach = await loadExploration(extra.clock, timers);
  attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
  const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
  try {
    const states = [await run({ action: "login" })];
    await extra.after?.(run, readDecisions);
    states.push(await run({ action: "export" }));
    expect(states[1]).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    const checkpoint = await readFile(reportPath, "utf8");
    // T6: alles, was die App nach außen gibt oder speichert, als ein Text.
    // Der Fenstertitel zeigt laut OR-ERK1 §1 bewusst den Host; dort zählen nur Werte- und Pfadmarker.
    const titles = JSON.stringify(electron.titles).replaceAll(/🔒 [a-z.]+/g, "🔒 HOST");
    const surfaces = [json, checkpoint, JSON.stringify(states), titles,
      JSON.stringify(electron.showMessageBox.mock.calls.map(([, options]) => options)), JSON.stringify(electron.console.mock.calls)];
    return { states, json, exported: JSON.parse(json) as ExplorationExportV3, decisions, prevented, read, readDecisions, surfaces };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** LB-ERK6: Fensterzuordnung, die Chromium dem Lese-Transport gibt (Standard: keine, wie bisher angenommen). */
let readWebContentsId: number | undefined;

/** T6: Markerwerte von code/state und andere Adressteile dürfen nirgends auftauchen. */
const privateMarkers = [
  "PRIVATE", "MARKER-CODE", "MARKER-STATE", "wu.ac.at", "microsoft.com", "microsoftonline", "msauth", "OneCollector", "kmsi",
  "state=", "code=", "/lpispd", "/kdcs",
];
function expectNoMarkers(surfaces: readonly string[]) {
  for (const [index, surface] of surfaces.entries()) {
    for (const marker of privateMarkers) expect(surface, `${index}: ${marker}`).not.toContain(marker);
  }
}
const oidcQuery = "state=MARKER-STATE&session_state=MARKER-SESSION-STATE&code=MARKER-CODE&iss=https%3A%2F%2Fbach-id.wu.ac.at%2Frealms%2Fx";

describe("LB-ERK8: Microsoft-Unterressourcen im Electron-Filter", () => {
  const requests = [
    ["https://aadcdn.msauth.net/data", "GET", "xhr"],
    ["https://login.microsoftonline.com/data", "OPTIONS", "xhr"],
    ["https://device.login.microsoftonline.com/data", "GET", "fetch"],
    ["https://browser.events.data.microsoft.com/data", "POST", "other"],
  ] as const;
  test.each(["Landung", "blocked-redirect", "Schließen"])("nur im Login-Fenster und bis zur Beendigung durch %s", async (end) => {
    LoginWindow.deferClose = end === "Landung";
    try {
      const results: boolean[][] = [];
      await loginChain(({ send, navigate, contents, close }) => {
        const check = (id: number) => requests.map(([url, method, resource]) => send(url, method, resource, id));
        results.push(check(21), check(99));
        if (end === "Landung") {
          navigate(root);
          send(root, "GET", "mainFrame");
          contents.emit("did-navigate", {}, root, 200);
        } else if (end === "blocked-redirect") navigate("https://evil.example/");
        else close();
        results.push(check(21));
        if (end === "Landung") LoginWindow.last!.finishClose();
        if (end === "blocked-redirect") close();
      });
      expect(results).toEqual([requests.map(() => true), requests.map(() => false), requests.map(() => false)]);
    } finally {
      LoginWindow.deferClose = false;
    }
  });

  test("Sperren werden nach exportiertem Host zusammengefasst, Pfad und Query bleiben privat", async () => {
    const { exported, json } = await loginChain(({ send, close }) => {
      for (const host of ["a.microsoft.com", "b.microsoft.com", "a.microsoft.com", "privat.beispiel.net", "intern.beispiel.net"]) {
        send(`https://${host}/PRIVATE?code=MARKER`, "GET", "script");
      }
      close();
    });
    expect(exported.blocked.map(({ host, count }) => [host, count])).toEqual([
      ["a.microsoft.com", 2], ["b.microsoft.com", 1], ["beispiel.net", 2],
    ]);
    expect(json).not.toMatch(/PRIVATE|MARKER|privat|intern|code=/);
  });
});

test("T4/T6 Ende zu Ende: Landung auf dem Session-Pfad mit OIDC-Query (200, ohne 302) schließt, Rundgang mit sauberer Wurzel", async () => {
  const landing = `${root}?${oidcQuery}`;
  const { states, exported, decisions, prevented, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
    if (navigate(landing)) send(landing, "GET", "mainFrame");
    contents.emit("did-navigate", {}, landing, 200);
  });
  expect(prevented).toEqual([]);
  expect(decisions.find(([request]) => request.endsWith(landing))?.[1]).toBe(true);
  expect(decisions).toContainEqual(["POST xhr https://browser.events.data.microsoft.com/OneCollector/1.0/", true]);
  expect(decisions.every(([, allowed]) => allowed)).toBe(true);
  // Der Rundgang liest nur die saubere Wurzel und Ansichtslinks, nie die Adresse mit OIDC-Query.
  expect(read[0]).toBe(root);
  expect(read.every((url) => !url.includes("MARKER"))).toBe(true);
  expect(states[0].result).toBeUndefined();
  expect(exported.schemaVersion).toBe(7);
  expect(exported.login.outcome).toBe("session");
  expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
  expect(exported.blocked).toEqual([]);
  expect(exported.login.trail.at(-1)).toEqual({ hostClass: "lpis", allowed: true });
  expect(electron.showMessageBox).not.toHaveBeenCalled();
  expect(foreignWords(exported)).toEqual([]);
  expectNoMarkers(surfaces);
});

test("T4 zweite Variante: Rückleitung auf /lpis?… mit 302 auf die Session-Wurzel", async () => {
  const back = `https://lpis.wu.ac.at/lpis?${oidcQuery}`;
  const { exported, prevented, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
    if (navigate(back)) send(back, "GET", "mainFrame");
    // Landung auf /lpis mit Query schließt nicht (dort folgt die Weiterleitung von LPIS).
    contents.emit("did-navigate", {}, back, 200);
    if (navigate(root)) send(root, "GET", "mainFrame");
    contents.emit("did-navigate", {}, root, 200);
  });
  expect(prevented).toEqual([]);
  expect(read[0]).toBe(root);
  expect(exported.login.outcome).toBe("session");
  expect(electron.showMessageBox).not.toHaveBeenCalled();
  expectNoMarkers(surfaces);
});

test("T3: OIDC-Fehlerantwort wird geladen, schließt aber nicht als Session", async () => {
  const error = `${root}?error=login_required&error_description=MARKER-STATE&state=MARKER-STATE`;
  const { states, exported, prevented, read, surfaces } = await loginChain(({ send, navigate, contents, close }) => {
    if (navigate(error)) send(error, "GET", "mainFrame");
    contents.emit("did-navigate", {}, error, 200);
    close();
  });
  expect(prevented).toEqual([]);
  expect(read).toEqual([]);
  expect(states[0].result).toBe("login-closed");
  // LB-ERK3 E10 (OR-ERK3 §2 Bedingung 9): eine geladene Fehlerantwort endet laut als oidc-error statt closed-by-user.
  expect(exported.login.outcome).toBe("oidc-error");
  expectNoMarkers(surfaces);
});

test("T5/T6: gesperrte Rückleitung (fremder Schlüssel) → sofort sichtbarer Hinweis, angehalten, blocked-redirect", async () => {
  const blockedReturn = `https://lpis.wu.ac.at/lpispd?state=MARKER-STATE&code=MARKER-CODE&WLDEL=1`;
  let hintBeforeClose = 0;
  const { states, exported, prevented, read, surfaces } = await loginChain(({ navigate, close }) => {
    navigate(blockedReturn);
    // „innerhalb von 1 s“: der Hinweis steht schon synchron nach der Sperre, vor jedem Zeitfortschritt.
    hintBeforeClose = electron.showMessageBox.mock.calls.length;
    close();
  });
  expect(prevented).toEqual([blockedReturn]);
  expect(hintBeforeClose).toBe(1);
  expect(electron.showMessageBox.mock.calls[0][1]).toMatchObject({ message: texts.exploration.loginBlocked });
  expect(electron.titles.at(-1)).toBe(`${texts.exploration.loginTitle} · ${texts.exploration.loginHalted}`);
  expect(read).toEqual([]);
  expect(states[0].result).toBe("login-closed");
  expect(exported.login.outcome).toBe("blocked-redirect");
  expect(exported.login.trail.at(-1)).toEqual({ hostClass: "lpis", allowed: false });
  expect(exported.blocked).toEqual(expect.arrayContaining([
    // LB-ERK3 E13: Guard-Sperre → method unknown, source guard (statt des Messartefakts other).
    { hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "lpispd", kdcsShape: "n-a", query: "oidc-plus-other", ...v6na, host: "n-a", otherKind: "n-a", after: "wu-auth", count: 1 },
  ]));
  expect(exported.network).toContainEqual({ hostClass: "lpis", allowed: false, count: 1 });
  expect(exported.structures).toEqual([]);
  expect(foreignWords(exported)).toEqual([]);
  expectNoMarkers(surfaces);
});

test("T2: subFrame, POST und ein anderes Fenster bekommen die Rückleitung nicht; ein gesperrter subFrame bleibt still", async () => {
  const back = `https://lpis.wu.ac.at/lpispd?${oidcQuery}`;
  let outcomes: boolean[] = [];
  const { surfaces } = await loginChain(({ send, navigate, close }) => {
    outcomes = [
      navigate(back, false), send(back, "GET", "subFrame"), send(back, "POST", "mainFrame"), send(back, "GET", "mainFrame", 99),
    ];
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1); // nur der gesperrte POST-Hauptframe ist laut
    close();
  });
  expect(outcomes).toEqual([false, false, false, false]);
  expectNoMarkers(surfaces);
});

test("T5: Ruhe-Zeitlimit 180 s ohne neuen Hauptschritt → derselbe Hinweis, kein Auto-Schließen, idle-timeout", async () => {
  const clock = fakeTimers();
  let closedEarly = false;
  const { exported, surfaces } = await loginChain(({ send, close }) => {
    LoginWindow.last?.once("closed", () => { closedEarly = true; });
    clock.advance(179_000);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    // Ein neuer erlaubter Hauptschritt (z. B. MFA-Seite) setzt die Frist zurück.
    send("https://login.microsoftonline.com/common/SAS/ProcessAuth", "POST", "mainFrame");
    clock.advance(179_000);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    clock.advance(1_000);
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    expect(electron.showMessageBox.mock.calls[0][1]).toMatchObject({ message: texts.exploration.loginIdle });
    expect(closedEarly).toBe(false);
    clock.advance(600_000);
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    close();
  }, clock.timers);
  expect(exported.login.outcome).toBe("idle-timeout");
  expect(clock.pending.size).toBe(0);
  expectNoMarkers(surfaces);
});

test("T7: die Spur hält die ersten 4 und die letzten 12 Hauptschritte", async () => {
  const { exported } = await loginChain(({ send, close }) => {
    // 7 Hauptschritte aus der Kette + 20 weitere: die ersten 4 bleiben, dann die letzten 12.
    for (let step = 0; step < 20; step++) send(`https://login.microsoftonline.com/common/step${step}`, "GET", "mainFrame");
    send("https://evil.example/", "GET", "mainFrame");
    close();
  });
  expect(exported.login.steps).toBe(5 + 20 + 1);
  expect(exported.login.truncated).toBe(true);
  expect(exported.login.trail).toHaveLength(16);
  expect(exported.login.trail.slice(0, 4).map(({ hostClass }) => hostClass)).toEqual(["lpis", "wu-auth", "microsoft-login", "microsoft-login"]);
  expect(exported.login.trail.at(-1)).toEqual({ hostClass: "other", allowed: false });
  expect(exported.login.outcome).toBe("blocked-redirect");
});

test("T6 statisch: das Hauptprozessmodul schreibt nichts ins Log", async () => {
  const { code } = await loadModule();
  expect(code).not.toMatch(/\bconsole\./);
});

test("F5 (LB-45b): aktiver Testnetzriegel steht sichtbar im Titel von Haupt- und Login-Fenster; Gegenprobe ohne Riegel", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  try {
    electron.getPath.mockReturnValue(directory);
    electron.openLogin.mockImplementation(() => LoginWindow.last?.close());
    for (const active of [true, false]) {
      const { attachExploration } = await loadModule(undefined, undefined, active ? { __platzhirschTestnetz: { blocked: [], sessions: 0 } } : {});
      const titles: string[] = [];
      let pageTitleBlocked = false;
      const mainFrame = {};
      const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({}) };
      const window = {
        webContents, once() {}, setTitle: (title: string) => titles.push(title),
        on(event: string, handler: (event: { preventDefault(): void }) => void) {
          if (event === "page-title-updated") handler({ preventDefault: () => { pageTitleBlocked = true; } });
        },
      };
      attachExploration(window as unknown as Parameters<typeof AttachExploration>[0]);
      await electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, { action: "login" });
      const loginTitle = LoginWindow.last?.options.title;
      if (active) {
        expect(titles).toEqual([`${texts.title} · ${texts.exploration.testNetworkActive}`]);
        expect(pageTitleBlocked).toBe(true);
        expect(loginTitle).toBe(`${texts.exploration.loginTitle} · ${texts.exploration.testNetworkActive}`);
      } else {
        expect(titles).toEqual([]);
        expect(pageTitleBlocked).toBe(false);
        expect(loginTitle).toBe(texts.exploration.loginTitle);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("LB-46-N2/OR-ERK2: Lese-Transport und Probe mit Keycloak-Rückleitung", () => {
  const oidc = "code=MARKER-CODE&state=MARKER-STATE&session_state=MARKER-SESSION-STATE&iss=https%3A%2F%2Fbach-id.wu.ac.at%2Frealms%2Fwu";
  const back = `https://lpis.wu.ac.at/lpis?${oidc}`;
  const landing = `${root}?${oidc}`;
  const keycloak = "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?prompt=none&state=MARKER-STATE";

  /** Netz wie Chromium: jede net.request läuft durch isRead; Antworten je URL; protokolliert gelesene Bodys. */
  function network(routes: Record<string, { status: number; location?: string; html?: string }>, gate: () => Pick<ReturnType<typeof CreateReadTransport>, "isRead">) {
    const seen: [string, boolean][] = [];
    const bodies: string[] = [];
    electron.request.mockImplementation(({ url }) => {
      const request = new EventEmitter();
    currentHeaders = {};
      return Object.assign(request, {
        setHeader(name: string, value: string) { currentHeaders[name] = value; },
        abort() { request.emit("close"); },
        end() {
          const read = gate().isRead({ url, method: "GET" }, currentHeaders);
          seen.push([url, read]);
          const route = routes[url];
          if (!read || !route) {
            request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
          } else if (route.location) {
            emitRedirect(request, route.status, url, route.location);
          } else {
            const response = Object.assign(new EventEmitter(), { statusCode: route.status, headers: { "content-type": "text/html" } });
            request.emit("response", response);
            // Gelesen hat nur, wer selbst auf Daten hört (get liest den Inhalt sonst nicht).
            if (response.listenerCount("data") > 0) bodies.push(url);
            response.emit("data", Buffer.from(route.html ?? ""));
            response.emit("end");
          }
          request.emit("close");
        },
      });
    });
    return { seen, bodies };
  }

  test("P5: ohne Kennzeichnung bricht der Filter die Rückleitung ab; mit Kennzeichnung nur genau diese URL, ohne Inhalt", async () => {
    const { createReadTransport } = await loadModule();
    const refused = vi.fn<Parameters<typeof CreateReadTransport>[2]>();
    let gate: ReturnType<typeof CreateReadTransport> | undefined;
    const { seen, bodies } = network({ [landing]: { status: 200, html: "<p>MARKER-HTML</p>" } }, () => gate!);
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], refused);
    const request = (url: string, oidcReturn?: true) => gate!.transport.request({ url, method: "GET", redirect: "manual", ...(oidcReturn ? { oidcReturn } : {}) });

    await expect(request(landing), "Rundgang ohne Kennzeichnung").rejects.toThrow("Exploration request failed");
    const reply = await request(landing, true);
    expect(reply).toEqual({ status: 200 });
    expect(bodies).toEqual([]);
    // Kennzeichnung hilft keiner URL außerhalb der Regel.
    for (const url of [`${landing}&x=1`, `https://lpis.wu.ac.at/lpis?error=x&state=y`, "https://evil.example/?code=a"]) {
      await expect(request(url, true), url).rejects.toThrow("Exploration request failed");
    }
    expect(seen).toEqual([[landing, false], [landing, true], [`${landing}&x=1`, false], ["https://lpis.wu.ac.at/lpis?error=x&state=y", false], ["https://evil.example/?code=a", false]]);
    // Ungekennzeichnet liest der Transport keine LPIS-Adresse mit OIDC-Schlüsseln, auch gemischt oder als Fehlerantwort.
    seen.length = 0;
    for (const url of [`${landing}&x=1`, "https://lpis.wu.ac.at/lpis?error=x&state=y", `${root}DLVO?SPP=1&code=a`]) {
      await expect(request(url), url).rejects.toThrow("Exploration request failed");
    }
    expect(seen.every(([, read]) => !read)).toBe(true);
    // Nach dem Request gilt die Kennzeichnung nicht mehr.
    expect(gate.isRead({ url: landing, method: "GET" })).toBe(false);
    expect(refused).not.toHaveBeenCalled();
  });

  test("LB-ERK5-N1 F2: ein gekennzeichneter Kettenschritt puffert den HTML-Body nicht", async () => {
    const { createReadTransport } = await loadModule();
    let gate: ReturnType<typeof CreateReadTransport> | undefined;
    const step = `${root}DSP?${oidc}`;
    const { seen, bodies } = network({ [step]: { status: 200, html: "<p>MARKER-HTML</p>" } }, () => gate!);
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], vi.fn());
    const reply = await gate.transport.request({ url: step, method: "GET", redirect: "manual", loginChain: true });
    expect(seen.map(([, allowed]) => allowed)).toEqual([true]);
    expect(reply).toEqual({ status: 200 });
    expect(bodies).toHaveLength(0);
  });

  test("LB-ERK5-N1 G1: der Transport verwirft die rohe Location vor der kanonischen Freigabe", async () => {
    const { createReadTransport } = await loadModule();
    let gate: ReturnType<typeof CreateReadTransport> | undefined;
    const refused = vi.fn<Parameters<typeof CreateReadTransport>[2]>();
    const location = root.replace(".ac.at/", ".ac.at:443/");
    network({ [keycloak]: { status: 302, location } }, () => gate!);
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], refused);
    await expect(gate.transport.request({ url: keycloak, method: "GET", redirect: "manual" })).resolves.toEqual({ status: 302 });
    expect(refused).toHaveBeenCalledOnce();
  });

  test.each([
    ["302 auf die Session-Wurzel", { [back]: { status: 302, location: root } }, back],
    ["200 auf dem Session-Pfad mit Query", { [landing]: { status: 200, html: "<p>MARKER-HTML</p>" } }, landing],
  ] as const)("P1/P2/P6 über IPC: stiller Re-Login %s → silent, Markerwerte nirgends", async (_name, extra, oidcTarget) => {
    const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
    try {
      const output = join(directory, "export.json");
      const reportPath = join(directory, "erkundung-zwischenstand.json");
      electron.getPath.mockReturnValue(directory);
      electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
      electron.console.mockClear();
      electron.openLogin.mockImplementation((contents) => contents.emit("did-navigate", {}, root, 200));
      const { attachExploration } = await loadModule();
      const mainFrame = {};
      const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({ PLAN: planNodes }) };
      // Der Filter der App entscheidet wie in Chromium (onBeforeRequest der Session).
      const decisions: [string, boolean][] = [];
      const { seen, bodies } = network({
        [root]: { status: 200, html: "PLAN" },
        "https://lpis.wu.ac.at/lpis": { status: 302, location: keycloak },
        [keycloak]: { status: 302, location: oidcTarget },
        ...extra,
      }, () => ({
        transport: undefined as never,
        isRead: (details) => {
          let allowed = false;
          electron.onBeforeRequest.mock.lastCall![0]({ ...details, resourceType: "other" }, ({ cancel }) => { allowed = !cancel; });
          decisions.push([details.url, allowed]);
          return allowed;
        },
      }));
      attachExploration({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
      const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
      const states = [await run({ action: "login" }), await run({ action: "silent" }), await run({ action: "export" })];
      const json = await readFile(output, "utf8");
      const exported: ExplorationExportV3 = JSON.parse(json);
      expect(exported.probes.silent?.result).toBe("silent");
      expect(seen.filter(([url]) => url === oidcTarget)).toEqual([[oidcTarget, true]]);
      expect(bodies).not.toContain(oidcTarget);
      expect(exported.blocked).toEqual([]);
      const surfaces = [json, await readFile(reportPath, "utf8"), JSON.stringify(states), JSON.stringify(electron.console.mock.calls)];
      for (const surface of surfaces) {
        for (const marker of ["MARKER", "code=", "state=", "wu.ac.at"]) expect(surface, marker).not.toContain(marker);
      }
      expect(foreignWords(exported)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("P4/P6 über IPC: Rückleitung nicht von bach-id → unavailable, gezählt in blocked, ohne Adresse", async () => {
    const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
    try {
      const output = join(directory, "export.json");
      electron.getPath.mockReturnValue(directory);
      electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
      electron.openLogin.mockImplementation((contents) => contents.emit("did-navigate", {}, root, 200));
      const { attachExploration } = await loadModule();
      const mainFrame = {};
      const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({ PLAN: planNodes }) };
      const { seen } = network({
        [root]: { status: 200, html: "PLAN" },
        "https://lpis.wu.ac.at/lpis": { status: 302, location: back },
      }, () => ({
        transport: undefined as never,
        isRead: (details) => {
          let allowed = false;
          electron.onBeforeRequest.mock.lastCall![0]({ ...details, resourceType: "other" }, ({ cancel }) => { allowed = !cancel; });
          return allowed;
        },
      }));
      attachExploration({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
      const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
      await run({ action: "login" });
      await run({ action: "silent" });
      await run({ action: "export" });
      const json = await readFile(output, "utf8");
      const exported: ExplorationExportV3 = JSON.parse(json);
      expect(exported.probes.silent?.result).toBe("unavailable");
      expect(seen.map(([url]) => url)).not.toContain(back);
      expect(exported.blocked).toEqual([
        { hostClass: "lpis", resource: "other", method: "GET", source: "filter", lpisPath: "lpis", kdcsShape: "n-a", query: "oidc-only", ...v6na, host: "n-a", otherKind: "n-a", after: "none", count: 1 },
      ]);
      expect(json).not.toMatch(/MARKER|code=|state=/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("LB-46-N3 (GP7): Login-Endzustand, Lese-Schranke, Diagnose ohne Adresse, Fragmenttrenner", () => {
  const landing = `${root}?${oidcQuery}`;

  test("F2: nach blocked-redirect keine Hauptnavigation, keine Übernahme einer Landung, kein Rundgang, Ergebnis bleibt blocked-redirect", async () => {
    const blockedReturn = `https://lpis.wu.ac.at/lpispd?state=MARKER-STATE&code=MARKER-CODE&WLDEL=1`;
    let later: boolean[] = [];
    let open = true;
    const { states, exported, read, surfaces } = await loginChain(({ send, navigate, contents, close }) => {
      navigate(blockedReturn);
      // Eine an sich erlaubte Hauptnavigation und eine verspätete erfolgreiche Landung nach der Sperre.
      later = [navigate(landing), send(landing, "GET", "mainFrame"), navigate("https://bach-id.wu.ac.at/x"), send("https://bach-id.wu.ac.at/x", "GET", "mainFrame")];
      contents.emit("did-navigate", {}, landing, 200);
      contents.emit("did-navigate", {}, root, 200);
      open = !LoginWindow.last!.isDestroyed();
      close();
    });
    expect(later).toEqual([false, false, false, false]);
    expect(open).toBe(true);
    expect(read).toEqual([]);
    expect(states[0].result).toBe("login-closed");
    expect(exported.login.outcome).toBe("blocked-redirect");
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    expectNoMarkers(surfaces);
  });

  test("F2: idle-timeout bleibt erholbar – ein neuer erlaubter Schritt und die Landung führen zur Session", async () => {
    const { timers, advance } = fakeTimers();
    const { exported, read } = await loginChain(({ send, navigate, contents }) => {
      advance(180_000);
      if (navigate(landing)) send(landing, "GET", "mainFrame");
      contents.emit("did-navigate", {}, landing, 200);
    }, timers);
    expect(exported.login.outcome).toBe("session");
    expect(read[0]).toBe(root);
  });

  test("F6: Rückleitung mit leerem Fragmenttrenner wird im Guard und im Netzfilter gesperrt", async () => {
    const withSeparator = `${landing}#`;
    let outcomes: boolean[] = [];
    const { exported, surfaces } = await loginChain(({ send, navigate, close }) => {
      outcomes = [navigate(withSeparator), send(withSeparator, "GET", "mainFrame")];
      close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(exported.login.outcome).toBe("blocked-redirect");
    expectNoMarkers(surfaces);
  });

  /** Netz wie Chromium für den Lese-Transport: isRead entscheidet, Antworten je URL. */
  function readNetwork(routes: Record<string, { status: number; location?: string }>, isRead: (url: string) => boolean) {
    const seen: [string, boolean][] = [];
    electron.request.mockImplementation(({ url }) => {
      const request = new EventEmitter();
    currentHeaders = {};
      return Object.assign(request, {
        setHeader(name: string, value: string) { currentHeaders[name] = value; },
        abort() { request.emit("close"); },
        end() {
          const read = isRead(url);
          seen.push([url, read]);
          const route = routes[url];
          if (!read || !route) {
            request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
          } else if (route.location !== undefined) {
            emitRedirect(request, route.status, url, route.location);
          } else {
            const response = Object.assign(new EventEmitter(), { statusCode: route.status, headers: { "content-type": "text/html" } });
            request.emit("response", response);
            response.emit("data", Buffer.from("PLAN"));
            response.emit("end");
          }
          request.emit("close");
        },
      });
    });
    return seen;
  }

  test("F3: kodierte OIDC-Schlüssel und jede nicht erlaubte Query auf LPIS liest der Transport ungekennzeichnet nie", async () => {
    const { createReadTransport, canReadHost } = await loadModule();
    let gate: ReturnType<typeof CreateReadTransport> | undefined;
    const seen = readNetwork({}, (url) => gate!.isRead({ url, method: "GET" }, currentHeaders));
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], vi.fn());
    const encoded = [`${root}?%63ode=MARKER-CODE&%73tate=MARKER-STATE`, `${root}?%63ode=MARKER-CODE`, `${root}DLVO?SPP=1&%73tate=x`, `${root}?x=1`];
    for (const url of encoded) {
      expect(canReadHost(url), url).toBe(false);
      await expect(gate.transport.request({ url, method: "GET", redirect: "manual" }), url).rejects.toThrow("Exploration request failed");
    }
    expect(seen.every(([, read]) => !read)).toBe(true);
    for (const url of [root, `${root}DLVO?SPP=900001`, `${root}GP?SPP=900002`, `${root}Nummerneingabe`, "https://lpis.wu.ac.at/lpis"]) {
      expect(canReadHost(url), url).toBe(true);
    }
  });

  test("F5: refused bekommt nur die letzten zwei Hostlabels und Auswahlwerte; ungültige Location → feste Fehlermeldung ohne Rohwert", async () => {
    const { createReadTransport } = await loadModule();
    const refused = vi.fn<Parameters<typeof CreateReadTransport>[2]>();
    const foreign = "https://evil.beispiel.net/?code=MARKER-CODE";
    const invalid = "https://[MARKER-CODE";
    readNetwork({
      "https://lpis.wu.ac.at/lpis": { status: 302, location: foreign },
      [root]: { status: 302, location: invalid },
    }, () => true);
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    const { transport } = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], refused);
    await expect(transport.request({ url: "https://lpis.wu.ac.at/lpis", method: "GET", redirect: "manual" })).resolves.toEqual({ status: 302, location: foreign });
    expect(refused.mock.calls).toEqual([[
      { hostClass: "other", resource: "other", method: "GET", source: "filter", lpisPath: "n-a", kdcsShape: "n-a", query: "n-a", ...v6na, host: "beispiel.net", otherKind: "none", after: "none" },
    ]]);
    const failure = await transport.request({ url: root, method: "GET", redirect: "manual" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("Exploration redirect invalid");
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure as object)) + String(failure)).not.toContain("MARKER");
    expect(JSON.stringify(refused.mock.calls)).not.toMatch(/MARKER|evil/);
  });
});

describe("LB-ERK3 (OR-ERK3 §2–§4): OIDC-Rückleitung auf /kdcs/ und feinere Diagnose", () => {
  const base = root.slice(0, -1); // https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION
  const kdcsBlocked = (entries: readonly BlockedRequest[]) => entries.filter((entry) => entry.lpisPath === "kdcs-other");
  type BlockedRequest = ExplorationExportV3["blocked"][number];

  test("E1: Rückleitung ohne Schrägstrich erlaubt; 302 zur sauberen Session-Wurzel → Landung und Rundgang", async () => {
    const back = `${base}?${oidcQuery}`;
    const outcomes: boolean[] = [];
    const { exported, prevented, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
      outcomes.push(navigate(back), send(back, "GET", "mainFrame"));
      // D-236 F3: Zwei Segmente ohne Abschlussschrägstrich bilden keine sichere Landung.
      contents.emit("did-navigate", {}, back, 302);
      outcomes.push(navigate(root), send(root, "GET", "mainFrame"));
      contents.emit("did-navigate", {}, root, 200);
    });
    expect(outcomes).toEqual([true, true, true, true]);
    expect(prevented).toEqual([]);
    expect(read[0]).toBe(root);
    expect(exported.login.outcome).toBe("session");
    expect(exported.login.returns).toEqual({ count: 1, shapes: ["session-no-slash"] });
    expect(foreignWords(exported)).toEqual([]);
    expectNoMarkers(surfaces);
  });

  test("E2/E12: /kdcs/a/b/start?code&state&session_state&iss → zugelassen; 200-Landung schließt, Wurzel /kdcs/a/b/; keine Marker", async () => {
    const back = `${root}start?${oidcQuery}`;
    const { states, exported, prevented, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
      if (navigate(back)) send(back, "GET", "mainFrame");
      contents.emit("did-navigate", {}, back, 200);
    });
    expect(prevented).toEqual([]);
    expect(read[0]).toBe(root);
    expect(read.every((url) => !url.includes("MARKER") && !url.includes("start"))).toBe(true);
    expect(states[0].result).toBeUndefined();
    expect(exported.login).toMatchObject({ outcome: "session", returns: { count: 1, shapes: ["one-extra"] } });
    expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
    expectNoMarkers(surfaces);
    for (const surface of surfaces) expect(surface).not.toContain("MARKER-SESSION-STATE");
  });

  test("E3/E12: Verbotsmuster WLDEL, LVDEL, abmelden, Logout → gesperrt, kdcsShape forbidden-token, laut, keine Marker", async () => {
    const urls = ["WLDEL", "LVDEL", "abmelden", "Logout"].map((segment) => `${root}${segment}?${oidcQuery}`);
    let outcomes: boolean[] = [];
    const { exported, surfaces } = await loginChain(({ navigate, close }) => {
      outcomes = urls.map((url) => navigate(url));
      close();
    });
    expect(outcomes).toEqual([false, false, false, false]);
    expect(exported.login.outcome).toBe("blocked-redirect");
    const shapes = kdcsBlocked(exported.blocked);
    expect(new Set(shapes.map((entry) => entry.kdcsShape))).toEqual(new Set(["forbidden-token"]));
    expect(shapes.reduce((sum, entry) => sum + entry.count, 0)).toBe(4);
    expect(shapes[0]).toMatchObject({ method: "unknown", source: "guard", query: "oidc-only", after: "wu-auth" });
    expect(exported.login.returns.count).toBe(0);
    expectNoMarkers(surfaces);
  });

  test.each([
    ["E11 Segment ..", `https://lpis.wu.ac.at/kdcs/../PRIVATE-SESSION/x?${oidcQuery}`, null],
    ["E11 Zeichen außerhalb S", `https://lpis.wu.ac.at/kdcs/PRIVATE!I/PRIVATE-SESSION/?${oidcQuery}`, "bad-chars"],
    ["E11 Länge 129", `https://lpis.wu.ac.at/kdcs/${"a".repeat(129)}/PRIVATE-SESSION/?${oidcQuery}`, "bad-chars"],
  ] as const)("%s → gesperrt im Guard, kdcsShape passend", async (_name, url, shape) => {
    let allowed = true;
    const { exported } = await loginChain(({ navigate, close }) => {
      allowed = navigate(url);
      close();
    });
    expect(allowed).toBe(false);
    expect(exported.login.outcome).toBe("blocked-redirect");
    // `..` normalisiert die URL-Auflösung weg (Pfad nicht mehr unter /kdcs/a/b); gesperrt bleibt sie trotzdem.
    if (shape) expect(kdcsBlocked(exported.blocked).map((entry) => entry.kdcsShape)).toEqual([shape]);
  });

  test("E5: gleiche Adresse als POST im Netzfilter → gesperrt, method POST, source filter", async () => {
    const back = `${root}start?${oidcQuery}`;
    let allowed = true;
    const { exported } = await loginChain(({ send, close }) => {
      allowed = send(back, "POST", "mainFrame");
      close();
    });
    expect(allowed).toBe(false);
    expect(kdcsBlocked(exported.blocked)).toEqual([
      { hostClass: "lpis", resource: "mainFrame", method: "POST", source: "filter", lpisPath: "kdcs-other", kdcsShape: "one-extra", query: "oidc-only", ...v6na, host: "n-a", otherKind: "n-a", after: "wu-auth", count: 1 },
    ]);
    expect(exported.login.returns.count).toBe(0);
  });

  test("E8: subFrame, anderes Fenster (Kurs-Tab) → gesperrt; die Rückleitung zählt nicht", async () => {
    const back = `${root}start?${oidcQuery}`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close }) => {
      outcomes = [navigate(back, false), send(back, "GET", "subFrame"), send(back, "GET", "mainFrame", 99)];
      close();
    });
    expect(outcomes).toEqual([false, false, false]);
    expect(exported.login.returns.count).toBe(0);
  });

  test("E10: oidc-error auf zulässigem Rückleitungspfad → geladen, Hinweis, login.outcome oidc-error, keine Marker", async () => {
    const error = `${root}start?error=login_required&error_description=MARKER-STATE&state=MARKER-STATE`;
    let allowed: boolean[] = [];
    const { states, exported, read, surfaces } = await loginChain(({ send, navigate, contents, close }) => {
      allowed = [navigate(error), send(error, "GET", "mainFrame")];
      contents.emit("did-navigate", {}, error, 200);
      close();
    });
    expect(allowed).toEqual([true, true]);
    expect(read).toEqual([]);
    expect(states[0].result).toBe("login-closed");
    expect(electron.showMessageBox.mock.calls.at(-1)?.[1]).toMatchObject({ message: texts.exploration.loginOidcError });
    expect(exported.login.outcome).toBe("oidc-error");
    expectNoMarkers(surfaces);
  });

  test("E13: Guard-Sperre ergibt method unknown, source guard (Regression zum Messartefakt other)", async () => {
    // LB-ERK5 (D-234): `/kdcs/<node>/…` tiefer ist jetzt zugelassen; die Guard-Sperre prüft ein Verbotsmuster.
    const { exported } = await loginChain(({ navigate, close }) => {
      navigate(`${root}c/WLDEL?${oidcQuery}`);
      close();
    });
    expect(kdcsBlocked(exported.blocked)).toEqual([expect.objectContaining({ method: "unknown", source: "guard" })]);
    expect(exported.blocked.some((entry) => entry.method === "other" && entry.source === "guard")).toBe(false);
  });

  test("Landung auf einer Wurzel außerhalb des strengen Session-Musters → session-root-failed, laut, kein Lesen", async () => {
    // LB-ERK5 (D-234): `<node>` ohne Punkt (Regel 4); die Session mit Punkt verfehlt weiter das strenge Muster.
    const back = `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE.SESSION/start?${oidcQuery}`;
    const { states, exported, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
      if (navigate(back)) send(back, "GET", "mainFrame");
      contents.emit("did-navigate", {}, back, 200);
    });
    expect(read).toEqual([]);
    expect(states[0].result).toBe("error");
    expect(exported.login.outcome).toBe("session-root-failed");
    expectNoMarkers(surfaces);
  });
});

describe("LB-ERK3-N1 (GP19 F1–F4, D-211)", () => {
  const kdcsBlocked = (entries: ExplorationExportV3["blocked"]) => entries.filter((entry) => entry.lpisPath === "kdcs-other" || entry.lpisPath === "session");

  test("F1: Verbotsmuster im Session-Segment des exakten Session-Pfads → gesperrt (Guard und Filter)", async () => {
    const back = `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/Austragen/?${oidcQuery}`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close }) => {
      outcomes = [navigate(back), send(back, "GET", "mainFrame")];
      close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(exported.login.returns.count).toBe(0);
    expect(exported.login.outcome).toBe("blocked-redirect");
  });

  test("F2: die Probe folgt keiner Keycloak-Weiterleitung auf eine erweiterte Pfadform", () => {
    expect(isOidcReturn(`${root}start?${oidcQuery}`)).toBe(false);
    expect(isOidcReturn(`${root.slice(0, -1)}?${oidcQuery}`)).toBe(false);
    expect(isOidcReturn(`${root}?${oidcQuery}`)).toBe(true);
  });

  test.each([
    ["%2e%2e", `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/x/%2e%2e/PRIVATE-SESSION/start?${oidcQuery}`],
    ["%2E%2e", `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/x/%2E%2e/PRIVATE-SESSION/?${oidcQuery}`],
    ["%2e", `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/%2e/PRIVATE-SESSION/start?${oidcQuery}`],
    ["Backslash", `https://lpis.wu.ac.at/kdcs\\PRIVATE-INSTANCE\\PRIVATE-SESSION\\start?${oidcQuery}`],
  ] as const)("F4: kodierte Punkt-Segmente bzw. %s in der Rohform → gesperrt, obwohl der kanonische Pfad zulässig wäre", async (_name, raw) => {
    expect(isLpisReturnPath(new URL(raw).href)).toBeDefined();
    expect(isLpisReturnPath(raw)).toBeUndefined();
    let allowed = true;
    await loginChain(({ navigate, close }) => {
      allowed = navigate(raw);
      close();
    });
    expect(allowed).toBe(false);
  });
});

describe("LB-ERK3-N2 (GP20 F1, F3, F4-Rest)", () => {
  const keycloak = "https://bach-id.wu.ac.at/realms/PRIVATE-REALM/protocol/openid-connect/auth?client_id=lpis";

  test("F1: Großschreibung mit Verbotsmuster → gesperrt wie klein, Diagnose kdcs-other/forbidden-token", async () => {
    const back = `https://lpis.wu.ac.at/KDCS/PRIVATE-INSTANCE/PRIVATE-SESSION/WLDEL?${oidcQuery}`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close }) => {
      outcomes = [navigate(back), send(back, "GET", "mainFrame")];
      close();
    });
    expect(outcomes).toEqual([false, false]);
    const kdcs = exported.blocked.filter((entry) => entry.lpisPath === "kdcs-other");
    expect(kdcs.length).toBeGreaterThan(0);
    expect(new Set(kdcs.map((entry) => entry.kdcsShape))).toEqual(new Set(["forbidden-token"]));
  });

  // Ein gesperrter Hauptschritt hält den Login an (blocked-redirect); deshalb je Fall ein eigener Login.
  test.each([
    ["/KDCS/ Session", `https://lpis.wu.ac.at/KDCS/PRIVATE-INSTANCE/PRIVATE-SESSION/?${oidcQuery}`, "session"],
    ["/Kdcs/…/logout/", `https://lpis.wu.ac.at/Kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/logout/?${oidcQuery}`, undefined],
  ] as const)("ERG F1: %s an Guard und Filter, mit und ohne Bestätigung", (_name, url, shape) => {
    expect(isLpisReturnPath(url)).toBe(shape);
    const confirmed = shape !== undefined;
    expect(canNavigateLogin(url, true, true)).toBe(confirmed);
    expect(canLoadLoginRequest(url, "GET", "mainFrame", true)).toBe(confirmed);
    // ohne Bestätigung (Basiszweig): nie, in keiner Schreibweise
    expect(canNavigateLogin(url, true)).toBe(false);
    expect(canLoadLoginRequest(url, "GET", "mainFrame")).toBe(false);
  });

  test("ERG F1: /Kdcs/…/logout/ als belegte bach-id-Weiterleitung → Guard und Filter sperren, nichts gezählt", async () => {
    const back = `https://lpis.wu.ac.at/Kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/logout/?${oidcQuery}`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close }) => {
      outcomes = [navigate(back), send(back, "GET", "mainFrame")];
      close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(exported.login.returns.count).toBe(0);
    expect(exported.blocked.filter((entry) => entry.lpisPath === "kdcs-other").map((entry) => entry.kdcsShape))
      .toEqual(expect.arrayContaining(["forbidden-token"]));
  });

  test.each([
    ["Wagenrücklauf", `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/st\rart?${oidcQuery}`],
    ["Tabulator", `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/st\tart?${oidcQuery}`],
    ["Zeilenumbruch", `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/\nstart?${oidcQuery}`],
  ] as const)("F4-Rest: %s in der Rohform → gesperrt, obwohl der Parser ihn entfernt", (_name, raw) => {
    expect(isLpisReturnPath(new URL(raw).href)).toBeDefined();
    expect(isLpisReturnPath(raw)).toBeUndefined();
  });
});

describe("LB-ERK4 (OR-ERK4 §1–§3): LPIS-Weiterleitung nach der Rückleitung, Diagnose v6", () => {
  const base = root.slice(0, -1); // https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION (wie Nils: session-no-slash)
  const back = `${base}?${oidcQuery}`;
  type BlockedRequest = ExplorationExportV3["blocked"][number];
  /** Leerer v5-Bericht lokal (die Gegenprobe gegen aaf1872 kennt `emptyExportV5` nicht). */
  const emptyV5 = {
    schemaVersion: 5, pages: [], structures: [], rejectedStructures: 0, probes: {}, network: [],
    login: { steps: 0, trail: [], truncated: false, returns: { count: 0, shapes: [] } }, blocked: [], blockedTruncated: false,
  };
  const lpisBlocked = (entries: readonly BlockedRequest[]) => entries.filter((entry) => entry.hostClass === "lpis");
  /** OR-ERK4 §2 Invariante, lokal gerechnet (läuft auch gegen aaf1872 ohne `blockedDropped`). */
  const gaps = (report: ExplorationExportV3) => {
    const sum = new Map<string, number>();
    const add = (hostClass: string, delta: number) => sum.set(hostClass, (sum.get(hostClass) ?? 0) + delta);
    for (const { hostClass, allowed, count } of report.network) if (!allowed) add(hostClass, count);
    for (const { hostClass, count } of report.blocked) add(hostClass, -count);
    for (const { hostClass, count } of report.blockedDropped ?? []) add(hostClass, -count);
    return Object.fromEntries([...sum].filter(([, value]) => value !== 0));
  };
  /** Rückleitung nach OR-ERK3 (gezählt), danach Server-Weiterleitung derselben Anfrage auf `target`. */
  const afterReturn = (control: ChainControl, target: string, method = "GET") => {
    const steps = [control.navigate(back), control.send(back, "GET", "mainFrame")];
    const guard = control.navigate(target);
    steps.push(guard, guard ? control.send(target, method, "mainFrame") : false);
    return steps;
  };

  test.each([
    ["X mit WLDEL", `${root}WLDEL`, { kdcsShape: "forbidden-token", query: "none", queryForbidden: "n-a" }],
    ["Query ?aktion=abmelden", `${root}start?aktion=abmelden`, { kdcsShape: "one-extra", query: "other", queryForbidden: "yes" }],
    ["Query prozentkodiert", `${root}start?aktion=%61bmelden`, { kdcsShape: "one-extra", query: "other", queryForbidden: "yes", queryValueShape: "encoded" }],
    ["Verbotsmuster im Schlüssel", `${root}start?LVDEL=1`, { kdcsShape: "one-extra", query: "other", queryForbidden: "yes" }],
  ] as const)("G3: Verbotsmuster (%s) → gesperrt", async (_name, target, fields) => {
    let steps: boolean[] = [];
    const { exported } = await loginChain((control) => {
      steps = afterReturn(control, target);
      control.close();
    });
    expect(steps).toEqual([true, true, false, false]);
    // LB-ERK5 (D-234): `sameSession` entfällt (Diagnose `n-a`).
    expect(lpisBlocked(exported.blocked)).toEqual([expect.objectContaining({ source: "guard", sameSession: "n-a", ...fields })]);
    // LB-ERK5 (D-234): `followups` zählt jeden zugelassenen Kettenschritt; hier nur die Rückleitung.
    expect(exported.login.followups.count).toBe(1);
  });

  test("G8: 307 mit POST → Guard lässt durch, Netzfilter sperrt, method POST, source filter", async () => {
    const target = `${root}start?x=1`;
    let steps: boolean[] = [];
    const { exported } = await loginChain((control) => {
      steps = afterReturn(control, target, "POST");
      control.close();
    });
    expect(steps).toEqual([true, true, true, false]);
    expect(lpisBlocked(exported.blocked)).toEqual([expect.objectContaining({
      method: "POST", source: "filter", kdcsShape: "one-extra", query: "other", queryKeys: "1", queryKeyShape: "short-alpha",
      queryValueShape: "digits", queryForbidden: "no", sameSession: "n-a", after: "lpis",
    })]);
    // LB-ERK5 (D-234): `followups` zählt jeden zugelassenen Kettenschritt; hier nur die Rückleitung.
    expect(exported.login.followups.count).toBe(1);
    expect(gaps(exported)).toEqual({});
  });

  test("G9: Invariante nach Guard-, Filter- und Fenster-Sperren (Lese-Sperren: P4/F5)", async () => {
    const { exported } = await loginChain((control) => {
      control.navigate(back);
      control.send(back, "GET", "mainFrame");
      (control.contents as LoginContents).windowOpen?.({ url: "https://evil.example/PRIVATE" });
      control.send("https://lpis.wu.ac.at/static/x.css", "GET", "stylesheet");
      control.navigate("https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-OTHER/start");
      control.close();
    });
    const sources = new Set(exported.blocked.map(({ source }) => source));
    expect([...sources].sort()).toEqual(["filter", "guard", "window-open"]);
    expect(gaps(exported)).toEqual({});
  });

  test.each([
    ["v4 (Runde 2, Sperrliste wird nicht übernommen)", {
      ...emptyV5, schemaVersion: 4, login: { steps: 1, trail: [], truncated: false },
      network: [{ hostClass: "lpis", allowed: false, count: 4 }, { hostClass: "other", allowed: false, count: 2 }],
      blocked: [
        { hostClass: "lpis", resource: "mainFrame", method: "other", lpisPath: "kdcs-other", query: "oidc-only", otherKind: "n-a", count: 4 },
        { hostClass: "other", resource: "script", method: "GET", lpisPath: "n-a", query: "n-a", otherKind: "none", count: 2 },
      ],
    }, { lpis: 4, other: 2 }],
    ["v5 mit Lücke 5 gegen 1 (Runde 3)", {
      ...emptyV5,
      network: [{ hostClass: "lpis", allowed: false, count: 5 }],
      blocked: [{ hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "kdcs-other", kdcsShape: "one-extra", query: "other", otherKind: "n-a", after: "lpis", count: 1 }],
    }, { lpis: 5 }],
  ])("G9: Invariante nach Laden eines Zwischenstands %s → Lücke in blockedDropped (checkpoint-old)", async (_name, stored, dropped) => {
    const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
    const reportPath = join(directory, "erkundung-zwischenstand.json");
    const output = join(directory, "export.json");
    try {
      await writeFile(reportPath, JSON.stringify({ report: stored, loginAtMs: 5 }));
      electron.getPath.mockReturnValue(directory);
      electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
      const mainFrame = {};
      const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({}) };
      const attach = await loadExploration();
      attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
      const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
      expect(await run({ action: "export" })).toMatchObject({ result: "saved" });
      const exported: ExplorationExportV3 = JSON.parse(await readFile(output, "utf8"));
      expect(gaps(exported)).toEqual({});
      expect(exported.schemaVersion).toBe(7);
      expect(Object.fromEntries((exported.blockedDropped ?? []).map(({ hostClass, reason, count }) => [hostClass, `${reason}:${count}`])))
        .toEqual(Object.fromEntries(Object.entries(dropped).map(([hostClass, count]) => [hostClass, `checkpoint-old:${count}`])));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("G10: Marker in S1, S2, X, Query-Schlüssel und -Wert → in keinem Protokoll, Export, Titel, Dialog (zugelassen und gesperrt)", async () => {
    const allowed = `${root}PRIVATEX?PRIVATEKEY=PRIVATEVALUE&b=PRIVATEVALUE2`;
    const first = await loginChain((control) => {
      expect(afterReturn(control, allowed)).toEqual([true, true, true, true]);
      control.contents.emit("did-navigate", {}, allowed, 200);
    });
    expect(first.exported.login.landing).toBe("post-return");
    expectNoMarkers(first.surfaces);
    // LB-ERK5 (D-234): eine andere Session ist kein Sperrgrund mehr; gesperrt bleibt das Verbotsmuster (L2).
    const blocked = `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-OTHER/PRIVATEX?PRIVATEKEY=PRIVATE%2DVALUE&a=abmelden`;
    const second = await loginChain((control) => {
      expect(afterReturn(control, blocked)).toEqual([true, true, false, false]);
      control.close();
    });
    expect(second.exported.login.outcome).toBe("blocked-redirect");
    expectNoMarkers(second.surfaces);
    for (const surface of [...first.surfaces, ...second.surfaces]) expect(surface).not.toMatch(/PRIVATEKEY|PRIVATEVALUE|PRIVATEX/);
  });
});

describe("LB-ERK5 (OR-ERK5, D-234 – Entscheidung Nils): Login-Kette im Login-Fenster", () => {
  const node = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/";
  const step1 = `${node}2346?state=MARKER-STATE&session_state=MARKER-SESSION-STATE&code=MARKER-CODE`;
  const step2 = `${root}LP?R=MARKERVALUE`;
  const step3 = `${root}DSP?ABCD_12=MARKERVALUE;R=MARKERVALUE`;
  /** Ein Kettenschritt: 302 der laufenden Hauptnavigation (Guard) und dessen Anfrage (Netzfilter). */
  const walk = (control: ChainControl, url: string, method = "GET") => {
    const guard = control.navigate(url);
    return [guard, guard ? control.send(url, method, "mainFrame") : false];
  };

  test("K1/K8/K9: ganze Kette zugelassen, Landung auf DSP (200), Wurzel /kdcs/<node>/<sid>/, Rundgang; keine Marker", async () => {
    let steps: boolean[] = [];
    const { states, exported, prevented, read, surfaces } = await loginChain((control) => {
      steps = [...walk(control, step1), ...walk(control, step2), ...walk(control, step3)];
      control.contents.emit("did-navigate", {}, step1, 302);
      control.contents.emit("did-navigate", {}, step3, 200);
    });
    expect(steps).toEqual([true, true, true, true, true, true]);
    expect(prevented).toEqual([]);
    expect(read[0]).toBe(root);
    expect(read.every((url) => !url.includes("MARKER") && !url.includes("DSP") && !url.includes("2346"))).toBe(true);
    expect(states[0].result).toBeUndefined();
    expect(exported.login).toMatchObject({ outcome: "session", landing: "post-return", followups: { count: 3, shapes: [] } });
    expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
    expectNoMarkers(surfaces);
    for (const surface of surfaces) expect(surface).not.toMatch(/MARKER|2346|ABCD_12/);
  });

  test("K3: fremder Host, Unterrahmen und window.open bleiben gesperrt", async () => {
    let outcomes: boolean[] = [];
    const { exported } = await loginChain((control) => {
      outcomes = [control.navigate("https://lpis.example.org/kdcs/PRIVATE-INSTANCE/1/LP?R=1"), control.navigate(step2, false)];
      control.close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(exported.login.outcome).toBe("blocked-redirect");
  });

  test("K4: POST auf /kdcs/<node>/… → Guard lässt durch, Netzfilter sperrt mit method POST, source filter", async () => {
    let steps: boolean[] = [];
    const { exported } = await loginChain((control) => {
      steps = [...walk(control, step1), ...walk(control, step2, "POST")];
      control.close();
    });
    expect(steps).toEqual([true, true, true, false]);
    expect(exported.blocked.filter((entry) => entry.hostClass === "lpis"))
      .toEqual([expect.objectContaining({ method: "POST", source: "filter" })]);
  });

  test("K5: nach blocked-redirect ist die Kette gesperrt", async () => {
    let outcomes: boolean[] = [];
    await loginChain((control) => {
      outcomes = [control.navigate("https://evil.example.org/"), ...walk(control, step1)];
      control.close();
    });
    expect(outcomes).toEqual([false, false, false]);
  });

  test("K5: nach der Landung ist die Kette gesperrt (Fenster zu, kein weiterer Schritt)", async () => {
    let after: boolean[] = [];
    await loginChain((control) => {
      walk(control, step1);
      walk(control, step3);
      control.contents.emit("did-navigate", {}, step3, 200);
      after = [control.send(step2, "GET", "mainFrame")];
    });
    expect(after).toEqual([false]);
  });

  test("K6: Verbotsmuster in Pfad oder Query → gesperrt, laut", async () => {
    let outcomes: boolean[] = [];
    const { exported } = await loginChain((control) => {
      outcomes = [control.navigate(`${root}LP?aktion=abmelden`)];
      control.close();
    });
    expect(outcomes).toEqual([false]);
    expect(exported.login.outcome).toBe("blocked-redirect");
  });
});

describe("LB-ERK5-N1: K3/K5/K6 am kombinierten Guard und Netzfilter", () => {
  const clean = new URL(root);
  const [node, session] = clean.pathname.slice("/kdcs/".length).split("/");
  const target = (path: string) => new URL(`/kdcs/${path}`, clean).href;

  test.each([
    ["Unterrahmen an exakter Wurzel", root, false],
    ["Node länger als 64 Zeichen", target(`${"x".repeat(65)}/${session}/`), true],
    ["gesperrtes Wort im Session-Segment", target(`${node}/logout/`), true],
    ["leeres Session-Segment", target(`${node}//${session}/DSP`), true],
  ] as const)("LB-ERK5-N1: %s passiert weder Guard noch Filter", async (_label, url, mainFrame) => {
    let allowed: boolean[] = [];
    const { exported } = await loginChain((control) => {
      const byGuard = control.navigate(url, mainFrame);
      const byFilter = control.send(url, "GET", mainFrame ? "mainFrame" : "subFrame");
      allowed = [byGuard, byFilter];
      control.close();
    });
    expect(allowed).toEqual([false, false]);
    if (mainFrame) expect(exported.login.outcome).toBe("blocked-redirect");
  });

  test("LB-ERK5-N1 G1: das sichtbare Login sperrt den rohen Redirect und meldet den Halt", async () => {
    let allowed = true;
    const { exported } = await loginChain((control) => {
      expect(control.receiveLocation(root)).toBe(true);
      allowed = control.receiveLocation(root.replace(clean.host, `${clean.host}:443`));
      control.close();
    });
    expect(allowed).toBe(false);
    expect(exported.login.outcome).toBe("blocked-redirect");
  });

  test("LB-ERK5-N1 K5: nach Landung sperrt auch der Guard die vorher erlaubte saubere Wurzel", async () => {
    let allowed: boolean[] = [];
    await loginChain((control) => {
      expect(control.navigate(root)).toBe(true);
      expect(control.send(root, "GET", "mainFrame")).toBe(true);
      control.contents.emit("did-navigate", {}, root, 200);
      allowed = [control.navigate(root), control.send(root, "GET", "mainFrame")];
    });
    expect(allowed).toEqual([false, false]);
  });

  test("LB-ERK5-N2 (GP26 F3-Rest): 200 tiefer unter dem festen Endpunkt (/<node>/2346/<x>) bildet keine Wurzel, Fenster bleibt offen", async () => {
    const first = target(`${node}/2346?code=MARKER`);
    const deeper = target(`${node}/2346/DSP`);
    let remainedOpen = false;
    const { read, exported } = await loginChain((control) => {
      expect(control.navigate(first)).toBe(true);
      expect(control.send(first, "GET", "mainFrame")).toBe(true);
      control.contents.emit("did-navigate", {}, first, 302);
      const deeperAllowed = control.navigate(deeper) && control.send(deeper, "GET", "mainFrame");
      let closed = false;
      LoginWindow.last?.once("closed", () => { closed = true; });
      if (deeperAllowed) control.contents.emit("did-navigate", {}, deeper, 200);
      remainedOpen = !closed;
      if (remainedOpen) {
        const last = target(`${node}/${session}/DSP`);
        expect(control.navigate(last)).toBe(true);
        expect(control.send(last, "GET", "mainFrame")).toBe(true);
        control.contents.emit("did-navigate", {}, last, 200);
      }
    });
    expect(remainedOpen).toBe(true);
    expect(read[0]).toBe(root);
    expect(read.every((url) => !url.includes("2346"))).toBe(true);
    expect(exported.login.landing).toBe("post-return");
  });

  test("LB-ERK5-N1 F3: 200 am festen Rückleitungsendpunkt lässt das Login-Fenster offen", async () => {
    const first = target(`${node}/2346?code=MARKER`);
    let remainedOpen = false;
    const { read, exported } = await loginChain((control) => {
      expect(control.navigate(first)).toBe(true);
      expect(control.send(first, "GET", "mainFrame")).toBe(true);
      let closed = false;
      LoginWindow.last?.once("closed", () => { closed = true; });
      control.contents.emit("did-navigate", {}, first, 200);
      remainedOpen = !closed;
      if (remainedOpen) {
        const last = target(`${node}/${session}/DSP`);
        expect(control.navigate(last)).toBe(true);
        expect(control.send(last, "GET", "mainFrame")).toBe(true);
        control.contents.emit("did-navigate", {}, last, 200);
      }
    });
    expect(remainedOpen).toBe(true);
    expect(exported.login.landing).toBe("post-return");
    expect(read[0]).toBe(root);
    expect(read.every((url) => !url.includes("2346") && !url.includes("MARKER"))).toBe(true);
  });
});

describe("LB-ERK6 (D-241, Entscheidung Nils): Lese-GETs innerhalb der bestätigten Sitzung für den Rundgang", () => {
  const node = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/";
  const step1 = `${node}2346?state=MARKER-STATE&session_state=MARKER-SESSION-STATE&code=MARKER-CODE`;
  const step2 = `${root}LP?R=MARKERVALUE`;
  const step3 = `${root}DSP?ABCD_12=MARKERVALUE;R=MARKERVALUE`;
  const css = "https://lpis.wu.ac.at/css/PRIVATE-STYLE.css";
  const image = "https://lpis.wu.ac.at/img/PRIVATE-LOGO.gif";
  const font = "https://lpis.wu.ac.at/fonts/PRIVATE.woff2";
  /** Kette bis vor die Landung (Guard + Filter je Schritt). */
  function chain(control: ChainControl): void {
    for (const url of [step1, step2, step3]) {
      expect(control.navigate(url)).toBe(true);
      expect(control.send(url, "GET", "mainFrame")).toBe(true);
    }
  }

  test("Rundgang mit bestätigter Wurzel lädt; Unterressourcen des gelandeten Fensters zugelassen und gezählt (reads); keine Marker", async () => {
    LoginWindow.deferClose = true;
    let windowReads: boolean[] = [];
    try {
      const { exported, readDecisions, surfaces } = await loginChain((control) => {
        chain(control);
        control.contents.emit("did-navigate", {}, step3, 200);
        windowReads = [
          control.send(css, "GET", "stylesheet"), control.send(image, "GET", "image"), control.send(font, "GET", "font"),
          // bleibt gesperrt: Skript, XHR/Fetch, Rahmen, Hauptrahmen außerhalb, POST
          control.send(`https://lpis.wu.ac.at/js/PRIVATE.js`, "GET", "script"),
          control.send(`${root}DLVO?SPP=1`, "GET", "xhr"), control.send(`${root}DLVO?SPP=1`, "GET", "fetch"),
          control.send(`${root}x`, "GET", "subFrame"), control.send(css, "POST", "stylesheet"),
        ];
        LoginWindow.last!.finishClose();
      });
      expect(windowReads).toEqual([true, true, true, false, false, false, false, false]);
      expect(readDecisions.length).toBeGreaterThan(0);
      expect(readDecisions.every(([, allowed]) => allowed)).toBe(true);
      expect(exported.login).toMatchObject({ outcome: "session", landing: "post-return" });
      expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
      // LB-ERK6-N1 F4: getrennt: drei Fenster-Unterressourcen, jeder Lese-GET des Rundgangs unter der Wurzel
      expect(exported.login.reads).toEqual({ transport: readDecisions.length, transportContents: 0, transportNotOther: 0, window: 3, refused: { contents: 0, noContents: 0, unseen: 0, window: 0, overflow: 0 } });
      expectNoMarkers(surfaces);
      for (const surface of surfaces) expect(surface).not.toMatch(/MARKER|PRIVATE|\.css|\.gif|woff/);
    } finally {
      LoginWindow.deferClose = false;
    }
  });

  test("vor der Landung: Unterressourcen des Login-Fensters gesperrt (auch nach 200 am festen Endpunkt)", async () => {
    let early: boolean[] = [];
    const { exported } = await loginChain((control) => {
      expect(control.navigate(step1)).toBe(true);
      expect(control.send(step1, "GET", "mainFrame")).toBe(true);
      control.contents.emit("did-navigate", {}, step1, 200);
      early = [control.send(css, "GET", "stylesheet"), control.send(image, "GET", "image")];
      control.close();
    });
    expect(early).toEqual([false, false]);
    expect(exported.blocked).toContainEqual(expect.objectContaining({ resource: "stylesheet", source: "filter", lpisPath: "other" }));
    expect(exported.login.reads).toEqual({ transport: 0, transportContents: 0, transportNotOther: 0, window: 0, refused: { contents: 0, noContents: 0, unseen: 0, window: 0, overflow: 0 } });
  });

  test("Kurs-Tab bzw. anderes Fenster und Verbotsmuster bleiben gesperrt, auch nach der Landung; nach Fensterschluss vorbei", async () => {
    LoginWindow.deferClose = true;
    let results: boolean[] = [];
    try {
      await loginChain((control) => {
        chain(control);
        control.contents.emit("did-navigate", {}, step3, 200);
        results = [
          control.send(css, "GET", "stylesheet", 99),
          control.send("https://lpis.wu.ac.at/css/abmelden.css", "GET", "stylesheet"),
          control.send(`${image}?x=%57LDEL`, "GET", "image"),
          control.send("https://lpis.wu.ac.at:8443/css/a.css", "GET", "stylesheet"),
          control.send("https://evil.example/css/a.css", "GET", "stylesheet"),
          control.send(`${css}#x`, "GET", "stylesheet"),
        ];
        LoginWindow.last!.finishClose();
        results.push(control.send(css, "GET", "stylesheet"));
      });
    } finally {
      LoginWindow.deferClose = false;
    }
    expect(results).toEqual([false, false, false, false, false, false, false]);
  });

  test("nach Rundgang-Ende keine Lese-GETs mehr unter der Wurzel: die Leerlauf-Probe liest nur über die strenge Schranke", async () => {
    let now = 1_000;
    const clock = { now: () => now, timeOrigin: 1_798_000_000_000 };
    let readsAfterTour = -1;
    const { exported, readDecisions } = await loginChain((control) => {
      chain(control);
      control.contents.emit("did-navigate", {}, step3, 200);
    }, undefined, {
      clock,
      after: async (run, reads) => {
        readsAfterTour = reads.length;
        now += 60 * 60_000;
        await run({ action: "idle" });
      },
    });
    expect(readDecisions.length).toBeGreaterThan(readsAfterTour);
    expect(readDecisions.at(-1)).toEqual([root, true]);
    expect(exported.probes.idle).toBeDefined();
    // `reads` zählt nur die Lese-GETs des Rundgangs, nicht den späteren Probe-Lesezugriff.
    expect(exported.login.reads?.transport).toBe(readsAfterTour);
  });

  test("LB-ERK6-N1 Ursache 1: ordnet Chromium den eigenen Lesezugriff einem Fenster zu, gilt er trotzdem als Transport; Rundgang lädt", async () => {
    readWebContentsId = 5;
    try {
      const { exported, readDecisions } = await loginChain((control) => {
        chain(control);
        control.contents.emit("did-navigate", {}, step3, 200);
      });
      expect(readDecisions[0]).toEqual([root, true]);
      expect(readDecisions.every(([, allowed]) => allowed)).toBe(true);
      expect(exported.login.outcome).toBe("session");
      expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
      expect(exported.login.reads).toEqual({ transport: readDecisions.length, transportContents: readDecisions.length, transportNotOther: 0, window: 0, refused: { contents: 0, noContents: 0, unseen: 0, window: 0, overflow: 0 } });
    } finally {
      readWebContentsId = undefined;
    }
  });

  test("Transport: unter genau der bestätigten Wurzel lesbar, sonst nicht; ohne Wurzel nur die strenge Schranke", async () => {
    const { createReadTransport } = await loadModule();
    let gate: ReturnType<typeof CreateReadTransport> | undefined;
    let confirmed: string | undefined = root;
    electron.request.mockImplementation(({ url }) => {
      const request = new EventEmitter();
    currentHeaders = {};
      return Object.assign(request, {
        setHeader(name: string, value: string) { currentHeaders[name] = value; },
        abort() { request.emit("close"); },
        end() {
          if (gate!.isRead({ url, method: "GET" }, currentHeaders)) {
            const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "text/html" } });
            request.emit("response", response);
            response.emit("data", Buffer.from("SEITE"));
            response.emit("end");
          } else {
            request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
          }
          request.emit("close");
        },
      });
    });
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], vi.fn(), () => confirmed);
    const read = (url: string) => gate!.transport.request({ url, method: "GET", redirect: "manual" }).then(() => true, () => false);
    const inside = `${root}DSP?ABCD_12=1;R=2`;
    expect(await read(inside)).toBe(true);
    expect(await read(`${root}LP?R=1`)).toBe(true);
    expect(await read("https://lpis.wu.ac.at/KDCS/PRIVATE-INSTANCE/PRIVATE-SESSION/DSP?R=1")).toBe(true);
    for (const url of [
      "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/OTHER-SESSION/DSP?R=1",
      "https://lpis.wu.ac.at/kdcs/OTHER-INSTANCE/PRIVATE-SESSION/DSP?R=1",
      "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION-X/DSP?R=1",
      `${root}DSP?x=WLDEL`, `${root}abmelden?R=1`, `${root}a%2fb?R=1`, `${root}DSP?R=1#x`,
      "https://lpis.wu.ac.at:8443/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/DSP?R=1",
      "https://evil.example/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/DSP?R=1",
    ]) expect(await read(url), url).toBe(false);
    confirmed = undefined;
    expect(await read(inside)).toBe(false);
    // Die strenge Schranke (Wurzel ohne Query) gilt unverändert auch ohne bestätigte Wurzel.
    expect(await read(root)).toBe(true);
  });

  /** Transport mit steuerbarem Netz: `onEnd` bekommt den Gate und die Adresse und entscheidet, was der Filter sieht. */
  async function transportWith(onEnd: (gate: ReturnType<typeof CreateReadTransport>, url: string) => boolean, root0: () => string | undefined) {
    const { createReadTransport } = await loadModule();
    let gate: ReturnType<typeof CreateReadTransport> | undefined;
    electron.request.mockImplementation(({ url }) => {
      const request = new EventEmitter();
    currentHeaders = {};
      return Object.assign(request, {
        setHeader(name: string, value: string) { currentHeaders[name] = value; },
        abort() { request.emit("close"); },
        end() {
          if (onEnd(gate!, url)) {
            const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "text/html" } });
            request.emit("response", response);
            response.emit("data", Buffer.from("SEITE"));
            response.emit("end");
          } else {
            request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
          }
          request.emit("close");
        },
      });
    });
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    gate = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], vi.fn(), root0);
    return gate;
  }

  test("LB-ERK6-N1 F1: mit aktiver Wurzel überstimmt der alte Zweig keine Ablehnung (fremde Session ohne Query, Verbotsmuster)", async () => {
    let confirmed: string | undefined = root;
    const gate = await transportWith((g, url) => g.isRead({ url, method: "GET" }, currentHeaders), () => confirmed);
    const read = (url: string) => gate.transport.request({ url, method: "GET", redirect: "manual" }).then(() => true, () => false);
    const foreignSession = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/OTHER-SESSION/";
    const forbidden = `${root}abmelden`;
    expect(await read(foreignSession)).toBe(false);
    expect(await read(forbidden)).toBe(false);
    expect(await read(root)).toBe(true);
    expect(gate.readStats()).toEqual({ transport: 1, transportContents: 0, transportNotOther: 0, window: 0, refusedContents: 0, refusedNoContents: 2, unseen: 0, overflow: 0 });
    // Ohne Wurzel (Proben) gilt wieder die strenge Schranke; die fremde Session ohne Query besteht sie wie bisher.
    confirmed = undefined;
    expect(await read(foreignSession)).toBe(true);
  });

  test("LB-ERK6-N1 F2: eine Adresse mit OIDC-Query wird nie mit Body gelesen und ist nie ein Lese-GET der Sitzung", async () => {
    const gate = await transportWith(() => true, () => root);
    for (const url of [`${root}DSP?code=MARKER`, `${root}?state=MARKER`, `${root}DSP?R=1;session_state=MARKER`, `${root}DSP?%63ode=MARKER`, `${root}DSP?ERROR=x`]) {
      const reply = await gate.transport.request({ url, method: "GET", redirect: "manual" });
      expect(reply.html, url).toBeUndefined();
    }
    expect((await gate.transport.request({ url: `${root}DSP?R=1`, method: "GET", redirect: "manual" })).html).toBe("SEITE");
  });

  test("LB-ERK6-N2 F4: Fensteranfrage gleicher Adresse/GET/other zuerst bekommt keine Transportfreigabe; Transport läuft danach; Einmal-Wert einmal gültig", async () => {
    const { readNonceHeader } = await loadModule();
    const steps: string[] = [];
    let sentToServer: Record<string, string> | undefined;
    let script: (g: ReturnType<typeof CreateReadTransport>, url: string) => boolean = () => false;
    const gate = await transportWith((g, url) => script(g, url), () => root);
    const read = (url: string) => gate.transport.request({ url, method: "GET", redirect: "manual" }).then(() => true, () => false);
    script = (g, url) => {
      // 1. gleichlautende Fensteranfrage (ohne Einmal-Wert) trifft zuerst ein: nur vorläufig, beim Senden abgebrochen.
      const windowDetails = { id: 101, url, method: "GET", resourceType: "other", webContentsId: 21 };
      steps.push(g.classify(windowDetails));
      steps.push(g.confirm({ ...windowDetails, requestHeaders: { Accept: "*/*" } }).verdict);
      // 2. gefälschter Wert: ebenfalls kein Transport.
      const forged = { id: 102, url, method: "GET", resourceType: "other", webContentsId: 21 };
      steps.push(g.classify(forged));
      steps.push(g.confirm({ ...forged, requestHeaders: { [readNonceHeader]: "geraten" } }).verdict);
      // 3. die eigene Anfrage (Chromium gibt ihr eine Fenster-ID, Ursache 1): Wert passt → eigene, Wert entfernt.
      const own = { id: 103, url, method: "GET", resourceType: "other", webContentsId: 7 };
      steps.push(g.classify(own));
      const confirmed = g.confirm({ ...own, requestHeaders: currentHeaders });
      steps.push(confirmed.verdict);
      sentToServer = confirmed.requestHeaders;
      // 4. Wiederholung mit demselben Einmal-Wert: nie mehr die eigene.
      const replay = { id: 104, url, method: "GET", resourceType: "other", webContentsId: 21 };
      steps.push(g.classify(replay));
      steps.push(g.confirm({ ...replay, requestHeaders: currentHeaders }).verdict);
      return confirmed.verdict === "own";
    };
    expect(await read(`${root}DSP?R=1`)).toBe(true);
    expect(steps).toEqual(["provisional", "window", "provisional", "window", "provisional", "own", "foreign", "window"]);
    expect(Object.keys(currentHeaders).map((name) => name.toLowerCase())).toContain(readNonceHeader);
    expect(Object.keys(sentToServer!).map((name) => name.toLowerCase())).not.toContain(readNonceHeader);
    expect(gate.readStats()).toMatchObject({ transport: 1, transportContents: 1, transportNotOther: 0, window: 3 });
    // Jede Anfrage bekommt einen neuen Wert; der alte gilt nicht mehr.
    const previous = currentHeaders[readNonceHeader];
    script = (g, url) => {
      const details = { id: 105, url, method: "GET", resourceType: "other" };
      return g.classify(details) === "provisional" && g.confirm({ ...details, requestHeaders: { [readNonceHeader]: previous! } }).verdict === "own";
    };
    expect(await read(`${root}DSP?R=2`)).toBe(false);
    expect(currentHeaders[readNonceHeader]).not.toBe(previous);
    // Eine vorläufige Fensteranfrage, die erst nach dem Ende des Abrufs sendet, wird abgebrochen (nicht durchgelassen).
    const late = { id: 106, url: `${root}DSP?R=3`, method: "GET", resourceType: "other", webContentsId: 21 };
    script = (g) => {
      steps.push(g.classify(late));
      return false;
    };
    expect(await read(late.url)).toBe(false);
    expect(steps.at(-1)).toBe("provisional");
    expect(gate.confirm({ ...late, requestHeaders: {} }).verdict).toBe("window");
  });

  test("LB-ERK6-N2 F4: Abweisungen mit/ohne Fensterzuordnung, unseen, Kopfzeilen ohne Transportbezug unverändert", async () => {
    let script: (g: ReturnType<typeof CreateReadTransport>, url: string) => boolean = () => false;
    const gate = await transportWith((g, url) => script(g, url), () => root);
    const read = (url: string) => gate.transport.request({ url, method: "GET", redirect: "manual" }).then(() => true, () => false);
    script = (g, url) => g.isRead({ id: 1, url, method: "GET", resourceType: "other", webContentsId: 7 }, currentHeaders);
    expect(await read("https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/OTHER-SESSION/")).toBe(false);
    script = (g, url) => g.isRead({ id: 2, url, method: "GET", resourceType: "other" }, currentHeaders);
    expect(await read(`${root}WLDEL`)).toBe(false);
    // Der Filter sieht die eigene Anfrage nicht (andere Adresse) → `unseen`.
    script = (g, url) => g.isRead({ id: 3, url: `${url}x`, method: "GET", resourceType: "other" }, currentHeaders);
    expect(await read(root)).toBe(false);
    expect(gate.readStats()).toEqual({ transport: 0, transportContents: 0, transportNotOther: 0, window: 0, refusedContents: 1, refusedNoContents: 1, unseen: 1, overflow: 0 });
    // Fremde Anfragen ohne Einmal-Wert: Kopfzeilen bleiben, nichts wird abgebrochen.
    expect(gate.confirm({ id: 9, url: `${root}x.css`, method: "GET", resourceType: "stylesheet", requestHeaders: { Accept: "text/css" } }))
      .toEqual({ verdict: "pass", requestHeaders: { Accept: "text/css" } });
    gate.resetStats();
    expect(Object.values(gate.readStats()).every((value) => value === 0)).toBe(true);
  });

  test("LB-ERK6-N2 F4 im Ablauf: der Einmal-Wert erreicht den Fake-Server nie; jede Lese-Anfrage hat einen neuen", async () => {
    serverHeaders.length = 0;
    const { readNonceHeader } = await loadModule();
    const { exported, readDecisions } = await loginChain((control) => {
      chain(control);
      control.contents.emit("did-navigate", {}, step3, 200);
    });
    expect(exported.login.outcome).toBe("session");
    expect(readDecisions.every(([, allowed]) => allowed)).toBe(true);
    expect(serverHeaders.length).toBe(readDecisions.length);
    for (const headers of serverHeaders) {
      expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain(readNonceHeader);
    }
    expect(exported.login.reads).toMatchObject({ transport: readDecisions.length, refused: { window: 0 } });
  });

  test("LB-ERK6-N2 F4 im Ablauf: Fensteranfrage mit gefälschtem Einmal-Wert wird vor dem Senden abgebrochen (source window, refused.window)", async () => {
    const { readNonceHeader } = await loadModule();
    let cancelled: boolean | undefined;
    let forwarded: Record<string, string> | undefined;
    const { exported } = await loginChain((control) => {
      chain(control);
      control.contents.emit("did-navigate", {}, step3, 200);
      electron.onBeforeSendHeaders.mock.lastCall![0](
        { id: 9001, url: root, method: "GET", resourceType: "other", webContentsId: 21, requestHeaders: { [readNonceHeader]: "geraten", Accept: "*/*" } },
        (result) => { cancelled = result.cancel === true; forwarded = result.requestHeaders; },
      );
    });
    expect(cancelled).toBe(true);
    expect(forwarded).toBeUndefined();
    expect(exported.blocked).toContainEqual(expect.objectContaining({ resource: "other", source: "window" }));
    expect(exported.login.reads?.refused.window).toBe(1);
  });

  test("LB-ERK6-N1 F4: abgewiesener eigener Lesezugriff im Ablauf → source read und refused.contents; Fensteranfrage gleicher Adresse bleibt source filter", async () => {
    LoginWindow.deferClose = true;
    let windowDecision: boolean | undefined;
    try {
      const { exported } = await loginChain((control) => {
        chain(control);
        control.contents.emit("did-navigate", {}, step3, 200);
        // Fensteranfrage (Typ other) auf die Wurzel: nicht die eigene → gesperrt, `source filter`.
        windowDecision = control.send(root, "GET", "other");
        LoginWindow.last!.finishClose();
      });
      expect(windowDecision).toBe(false);
      expect(exported.blocked).toContainEqual(expect.objectContaining({ resource: "other", source: "filter", lpisPath: "session" }));
      expect(exported.blocked.filter((entry) => entry.source === "read")).toEqual([]);
    } finally {
      LoginWindow.deferClose = false;
    }
  });

  test("GP27 F3: nach einer gesperrten Navigation im gelandeten Fenster (loginStopped) sofort keine Unterressourcen mehr", async () => {
    LoginWindow.deferClose = true;
    let before: boolean | undefined;
    let after: boolean | undefined;
    try {
      await loginChain((control) => {
        chain(control);
        control.contents.emit("did-navigate", {}, step3, 200);
        before = control.send(css, "GET", "stylesheet");
        expect(control.navigate("https://evil.example/")).toBe(false);
        after = control.send(css, "GET", "stylesheet");
        LoginWindow.last!.finishClose();
      });
    } finally {
      LoginWindow.deferClose = false;
    }
    expect([before, after]).toEqual([true, false]);
  });

  test("LB-ERK6-N3 GP29 F4-Rest: Überlauf mit offener Fensteranfrage → sie bleibt gesperrt; die neue wird sofort abgebrochen (overflow)", async () => {
    const { maxProvisional } = await loadModule();
    const verdicts: string[] = [];
    let oldest: { id: number; url: string; method: string; resourceType: string; webContentsId: number } | undefined;
    const gate = await transportWith((g, url) => {
      // `maxProvisional` gleichlautende Fensteranfragen bleiben offen (noch kein onBeforeSendHeaders).
      for (let id = 1; id <= maxProvisional; id++) {
        const details = { id, url, method: "GET", resourceType: "other", webContentsId: 21 };
        oldest ??= details;
        verdicts.push(g.classify(details));
      }
      // Bestand voll: die nächste wird sofort abgebrochen, statt den ältesten Eintrag zu verdrängen.
      verdicts.push(g.classify({ id: maxProvisional + 1, url, method: "GET", resourceType: "other", webContentsId: 21 }));
      return false;
    }, () => root);
    await gate.transport.request({ url: `${root}DSP?R=1`, method: "GET", redirect: "manual" }).catch(() => undefined);
    expect(verdicts.filter((verdict) => verdict === "provisional")).toHaveLength(maxProvisional);
    expect(verdicts.at(-1)).toBe("overflow");
    // Die älteste offene Fensteranfrage sendet erst jetzt: weiterhin gesperrt (nicht `pass`).
    expect(gate.confirm({ ...oldest!, requestHeaders: {} }).verdict).toBe("window");
    expect(gate.readStats().overflow).toBe(1);
  });

  /**
   * LB-ERK7 (D-247): Runde 6 nachgestellt. Login-Kette bis `landing post-return` (DSP 200), dann lädt der Rundgang die
   * Wurzel frisch über den Transport; Chromium-Reihenfolge onBeforeRequest → onBeforeSendHeaders. Chromium meldet die
   * `net.request` dabei mit einem Ressourcentyp, den der Bericht als `other` zeigt, der aber nicht wörtlich `other` ist.
   */
  describe("LB-ERK7 Runde 6: frischer Load der Wurzel durch den Transport", () => {
    const reported = ["ping", "object", "media", "cspReport", ""] as const;
    test.each(reported.flatMap((type) => [[type, undefined], [type, 5]] as const))(
      "Typ %j, webContentsId %s → Wurzel geladen, Rundgang, transport gezählt, nichts gesperrt",
      async (type, id) => {
        readResourceType = type;
        readWebContentsId = id;
        try {
          const { exported, readDecisions } = await loginChain((control) => {
            chain(control);
            control.contents.emit("did-navigate", {}, step3, 200);
          });
          expect(exported.login.landing).toBe("post-return");
          expect(readDecisions[0]).toEqual([root, true]);
          expect(exported.login.outcome).toBe("session");
          expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
          expect(exported.blocked.filter((entry) => entry.lpisPath === "session")).toEqual([]);
          expect(exported.login.reads).toMatchObject({
            transport: readDecisions.length, transportNotOther: readDecisions.length, refused: { unseen: 0 },
          });
        } finally {
          readResourceType = "other";
          readWebContentsId = undefined;
        }
      },
    );
  });

  test("LB-ERK7: der Transport gilt nie unter Fenster-, Navigations-, Skript- oder WebSocket-Typen (auch mit Einmal-Wert)", async () => {
    const seen: string[] = [];
    const gate = await transportWith((g, url) => {
      for (const resourceType of ["mainFrame", "subFrame", "stylesheet", "image", "font", "script", "webSocket"]) {
        seen.push(g.classify({ id: seen.length + 1, url, method: "GET", resourceType }));
      }
      return false;
    }, () => root);
    await gate.transport.request({ url: `${root}DSP?R=1`, method: "GET", redirect: "manual" }).catch(() => undefined);
    expect(seen).toEqual(Array(7).fill("foreign"));
    expect(gate.readStats()).toMatchObject({ transport: 0, unseen: 1 });
  });

  test("LB-ERK7 Runde 6: Unterressourcen des Login-Fensters in echter Reihenfolge (vor did-navigate gesperrt, im gelandeten Fenster zugelassen, nach closed gesperrt)", async () => {
    LoginWindow.deferClose = true;
    const decisions: [string, boolean][] = [];
    const image = "https://lpis.wu.ac.at/img/logo.gif";
    try {
      const { exported } = await loginChain((control) => {
        chain(control);
        // Der Renderer fordert Stylesheets der DSP-Seite an, bevor `did-navigate` im Hauptprozess verarbeitet ist.
        decisions.push(["vorher stylesheet", control.send(css, "GET", "stylesheet")]);
        control.contents.emit("did-navigate", {}, step3, 200);
        decisions.push(["gelandet stylesheet", control.send(css, "GET", "stylesheet")]);
        decisions.push(["gelandet image", control.send(image, "GET", "image")]);
        LoginWindow.last!.finishClose();
        // Nach `closed` (loginContentsId weg): Restanfragen der Seite sind kein Login-Fenster mehr.
        decisions.push(["nach closed image", control.send(image, "GET", "image")]);
      });
      expect(decisions).toEqual([
        ["vorher stylesheet", false], ["gelandet stylesheet", true], ["gelandet image", true], ["nach closed image", false],
      ]);
      expect(exported.login.reads).toMatchObject({ window: 2 });
      expect(exported.blocked).toContainEqual(expect.objectContaining({ resource: "stylesheet", source: "filter", after: "lpis" }));
      expect(exported.blocked).toContainEqual(expect.objectContaining({ resource: "image", source: "filter", after: "none" }));
      // Der Rundgang hängt davon nicht ab: Er liest über den Transport.
      expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
    } finally {
      LoginWindow.deferClose = false;
    }
  });
});
