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

const electron = {
  getPath: vi.fn<() => string>(),
  showSaveDialog: vi.fn<() => Promise<{ canceled: boolean; filePath: string }>>(),
  handle: vi.fn<(channel: string, handler: ExportHandler) => void>(),
  onBeforeRequest: vi.fn<(handler: RequestHandler) => void>(),
  onBeforeRedirect: vi.fn<(handler: RedirectHandler) => void>(),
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
  close() { this.emit("closed"); }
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
      webRequest: { onBeforeRequest: electron.onBeforeRequest, onBeforeRedirect: electron.onBeforeRedirect },
    }),
  },
};

interface ExplorationModule {
  readonly attachExploration: typeof AttachExploration;
  readonly commandFrom: typeof CommandFrom;
  readonly saveJson: typeof SaveJson;
  readonly canReadHost: typeof CanReadHost;
  readonly createReadTransport: typeof CreateReadTransport;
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

function requests(pages: Record<string, string>, redirect: () => string | undefined, onEnd = () => {}) {
  electron.request.mockImplementation(({ url }) => {
    const request = new EventEmitter();
    return Object.assign(request, {
      setHeader() {},
      abort() { request.emit("close"); },
      end() {
        onEnd();
        const target = redirect();
        if (url.endsWith("/lpis") && target) {
          request.emit("redirect", 302, "GET", target);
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
    return Object.assign(request, {
      setHeader() {},
      abort() { request.emit("close"); },
      end() {
        const read = gate!.isRead({ url, method: "GET" });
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
  readonly contents: EventEmitter;
  readonly close: () => void;
  /** LB-ERK3-N1 F3: neue Hauptnavigation des Login-Fensters (`did-start-navigation`). */
  readonly start: (url: string, isMainFrame?: boolean) => void;
}

/**
 * LB-46/OR-ERK1: Fake-Login-Kette wie bei Nils (Keycloak → Microsoft → KMSI → Keycloak → LPIS mit OIDC-Query). `finish`
 * steuert das Ende; `opened` darf nach dem Öffnen weitere Schritte einspielen (z. B. Zeit vorstellen).
 */
async function loginChain(finish: (control: ChainControl) => void, timers?: Timers) {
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
    finish({ send, navigate, contents, close: () => LoginWindow.last?.close(), start });
  });
  const mainFrame = {};
  const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({ PLAN: planNodes, COURSE: courseNodes }) };
  const read: string[] = [];
  requests({ [root]: "PLAN", [`${root}DLVO?SPP=900001`]: "COURSE" }, () => undefined);
  const request = electron.request.getMockImplementation()!;
  electron.request.mockImplementation((options) => {
    read.push(options.url);
    return request(options);
  });
  const attach = await loadExploration(undefined, timers);
  attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
  const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
  try {
    const states = [await run({ action: "login" })];
    states.push(await run({ action: "export" }));
    expect(states[1]).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    const checkpoint = await readFile(reportPath, "utf8");
    // T6: alles, was die App nach außen gibt oder speichert, als ein Text.
    // Der Fenstertitel zeigt laut OR-ERK1 §1 bewusst den Host; dort zählen nur Werte- und Pfadmarker.
    const titles = JSON.stringify(electron.titles).replaceAll(/🔒 [a-z.]+/g, "🔒 HOST");
    const surfaces = [json, checkpoint, JSON.stringify(states), titles,
      JSON.stringify(electron.showMessageBox.mock.calls.map(([, options]) => options)), JSON.stringify(electron.console.mock.calls)];
    return { states, json, exported: JSON.parse(json) as ExplorationExportV3, decisions, prevented, read, surfaces };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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

test("T4/T6 Ende zu Ende: Landung auf dem Session-Pfad mit OIDC-Query (200, ohne 302) schließt, Rundgang mit sauberer Wurzel", async () => {
  const landing = `${root}?${oidcQuery}`;
  const { states, exported, decisions, prevented, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
    if (navigate(landing)) send(landing, "GET", "mainFrame");
    contents.emit("did-navigate", {}, landing, 200);
  });
  expect(prevented).toEqual([]);
  expect(decisions.find(([request]) => request.endsWith(landing))?.[1]).toBe(true);
  expect(decisions.filter(([, allowed]) => !allowed).map(([request]) => request)).toEqual([
    "POST xhr https://browser.events.data.microsoft.com/OneCollector/1.0/",
  ]);
  // Der Rundgang liest nur die saubere Wurzel und Ansichtslinks, nie die Adresse mit OIDC-Query.
  expect(read[0]).toBe(root);
  expect(read.every((url) => !url.includes("MARKER"))).toBe(true);
  expect(states[0].result).toBeUndefined();
  expect(exported.schemaVersion).toBe(6); // LB-ERK4: Schema v6
  expect(exported.login.outcome).toBe("session");
  expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
  expect(exported.blocked).toEqual([
    // LB-ERK3 (v5): Quelle filter, Vorschritt microsoft-login.
    { hostClass: "other", resource: "xhr", method: "POST", source: "filter", lpisPath: "n-a", kdcsShape: "n-a", query: "n-a", ...v6na, otherKind: "ms-family", after: "microsoft-login", count: 1 },
  ]);
  expect(exported.login.trail.at(-1)).toEqual({ hostClass: "lpis", allowed: true });
  // Nebenanfrage gesperrt → still und weiter (kein Hinweis).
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
    { hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "lpispd", kdcsShape: "n-a", query: "oidc-plus-other", ...v6na, otherKind: "n-a", after: "wu-auth", count: 1 },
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
  function network(routes: Record<string, { status: number; location?: string; html?: string }>, gate: () => ReturnType<typeof CreateReadTransport>) {
    const seen: [string, boolean][] = [];
    const bodies: string[] = [];
    electron.request.mockImplementation(({ url }) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        setHeader() {},
        abort() { request.emit("close"); },
        end() {
          const read = gate().isRead({ url, method: "GET" });
          seen.push([url, read]);
          const route = routes[url];
          if (!read || !route) {
            request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
          } else if (route.location) {
            request.emit("redirect", route.status, "GET", route.location);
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
        { hostClass: "lpis", resource: "other", method: "GET", source: "filter", lpisPath: "lpis", kdcsShape: "n-a", query: "oidc-only", ...v6na, otherKind: "n-a", after: "none", count: 1 },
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
      return Object.assign(request, {
        setHeader() {},
        abort() { request.emit("close"); },
        end() {
          const read = isRead(url);
          seen.push([url, read]);
          const route = routes[url];
          if (!read || !route) {
            request.emit("error", new Error("net::ERR_BLOCKED_BY_CLIENT"));
          } else if (route.location !== undefined) {
            request.emit("redirect", route.status, "GET", route.location);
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
    const seen = readNetwork({}, (url) => gate!.isRead({ url, method: "GET" }));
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

  test("F5: refused bekommt nur Auswahlwerte; ungültige Location → feste Fehlermeldung ohne Rohwert", async () => {
    const { createReadTransport } = await loadModule();
    const refused = vi.fn<Parameters<typeof CreateReadTransport>[2]>();
    const foreign = "https://evil.example/?code=MARKER-CODE";
    const invalid = "https://[MARKER-CODE";
    readNetwork({
      "https://lpis.wu.ac.at/lpis": { status: 302, location: foreign },
      [root]: { status: 302, location: invalid },
    }, () => true);
    const browser = { getUserAgent: () => "" } as unknown as Parameters<typeof CreateReadTransport>[0];
    const { transport } = createReadTransport(browser, { webContents: {} } as Parameters<typeof CreateReadTransport>[1], refused);
    await expect(transport.request({ url: "https://lpis.wu.ac.at/lpis", method: "GET", redirect: "manual" })).resolves.toEqual({ status: 302, location: foreign });
    expect(refused.mock.calls).toEqual([[
      { hostClass: "other", resource: "other", method: "GET", source: "filter", lpisPath: "n-a", kdcsShape: "n-a", query: "n-a", ...v6na, otherKind: "none", after: "none" },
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

  test("E1: /kdcs/a/b?code&state (ohne Schrägstrich) direkt nach bach-id → Guard und Filter lassen GET durch, Landung → Rundgang", async () => {
    const back = `${base}?${oidcQuery}`;
    const outcomes: boolean[] = [];
    const { exported, prevented, read, surfaces } = await loginChain(({ send, navigate, contents }) => {
      outcomes.push(navigate(back), send(back, "GET", "mainFrame"));
      contents.emit("did-navigate", {}, back, 200);
    });
    expect(outcomes).toEqual([true, true]);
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
    ["E4 tiefer", `${root}c/d?${oidcQuery}`, "deeper"],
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
      { hostClass: "lpis", resource: "mainFrame", method: "POST", source: "filter", lpisPath: "kdcs-other", kdcsShape: "one-extra", query: "oidc-only", ...v6na, otherKind: "n-a", after: "wu-auth", count: 1 },
    ]);
    expect(exported.login.returns.count).toBe(0);
  });

  test.each([
    ["lpis", "https://lpis.wu.ac.at/lpis"],
    ["wu-entry", "https://short.wu.ac.at/lpis"],
  ] as const)("E6: Rückleitung nach einem %s-Schritt → gesperrt, after korrekt", async (after, step) => {
    const back = `${root}start?${oidcQuery}`;
    let allowed = true;
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      // LB-ERK3-N1 F3: der vorige Schritt ist eine eigene Hauptnavigation (lpis bzw. wu-entry), nicht bach-id.
      start(step);
      send(step, "GET", "mainFrame");
      allowed = navigate(back);
      close();
    });
    expect(allowed).toBe(false);
    expect(kdcsBlocked(exported.blocked)).toEqual([expect.objectContaining({ source: "guard", method: "unknown", after })]);
    expect(exported.login.outcome).toBe("blocked-redirect");
  });

  test("E7: dritte Rückleitung im selben Login → gesperrt, blocked-redirect; die ersten zwei gezählt", async () => {
    const back = `${root}start?${oidcQuery}`;
    const keycloak = "https://bach-id.wu.ac.at/realms/PRIVATE-REALM/protocol/openid-connect/auth?client_id=lpis";
    const outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      outcomes.push(navigate(back) && send(back, "GET", "mainFrame"));
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back) && send(back, "GET", "mainFrame"));
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back));
      close();
    });
    expect(outcomes).toEqual([true, true, false]);
    expect(exported.login).toMatchObject({ outcome: "blocked-redirect", returns: { count: 2, shapes: ["one-extra", "one-extra"] } });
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

  test.each([
    ["oidc-plus-other", `${base}?${oidcQuery}&SPP=1`],
    ["keine Query", base],
  ] as const)("E9: %s auf /kdcs/a/b → gesperrt", async (_name, url) => {
    let allowed = true;
    await loginChain(({ navigate, close }) => {
      allowed = navigate(url);
      close();
    });
    expect(allowed).toBe(false);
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
    const { exported } = await loginChain(({ navigate, close }) => {
      navigate(`${root}c/d?${oidcQuery}`);
      close();
    });
    expect(kdcsBlocked(exported.blocked)).toEqual([expect.objectContaining({ method: "unknown", source: "guard" })]);
    expect(exported.blocked.some((entry) => entry.method === "other" && entry.source === "guard")).toBe(false);
  });

  test("Landung auf einer Wurzel außerhalb des strengen Session-Musters → session-root-failed, laut, kein Lesen", async () => {
    const back = `https://lpis.wu.ac.at/kdcs/PRIVATE.INSTANCE/PRIVATE-SESSION/start?${oidcQuery}`;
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

  test("F1: exakter Session-Pfad mit OIDC-Query zählt zu den zwei Rückleitungen und verlangt wu-auth", async () => {
    const back = `${root}?${oidcQuery}`;
    const keycloak = "https://bach-id.wu.ac.at/realms/PRIVATE-REALM/protocol/openid-connect/auth?client_id=lpis";
    const outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      // LB-ERK3-N2: jede Navigation hat ihre eigene Anfrage (start + send); die Rückleitung ist deren 302.
      outcomes.push(navigate(back) && send(back, "GET", "mainFrame"));
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back) && send(back, "GET", "mainFrame"));
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back));
      start("https://lpis.wu.ac.at/lpis");
      send("https://lpis.wu.ac.at/lpis", "GET", "mainFrame");
      outcomes.push(navigate(back));
      close();
    });
    expect(outcomes).toEqual([true, true, false, false]);
    expect(exported.login).toMatchObject({ outcome: "blocked-redirect", returns: { count: 2, shapes: ["session", "session"] } });
  });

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

  test("F3: Rückleitung ohne bestätigte Weiterleitung (nur Reihenfolge im Netzfilter) → gesperrt", async () => {
    const back = `${root}start?${oidcQuery}`;
    let allowed = true;
    const { exported } = await loginChain(({ send, close }) => {
      allowed = send(back, "GET", "mainFrame");
      close();
    });
    expect(allowed).toBe(false);
    expect(kdcsBlocked(exported.blocked)).toEqual([expect.objectContaining({ source: "filter", method: "GET" })]);
    expect(exported.login.returns.count).toBe(0);
  });

  test("F3: überlappende neue Hauptnavigation erbt die bach-id-Herkunft nicht", async () => {
    const back = `${root}start?${oidcQuery}`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      start("https://short.wu.ac.at/lpis");
      send("https://short.wu.ac.at/lpis", "GET", "mainFrame");
      outcomes = [navigate(back), send(back, "GET", "mainFrame")];
      close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(kdcsBlocked(exported.blocked)[0]).toMatchObject({ source: "guard", after: "wu-entry" });
  });

  test("F3: bestätigte Rückleitung gilt nur für genau diese Adresse und nur einmal", async () => {
    const back = `${root}start?${oidcQuery}`;
    const other = `${root}weiter?${oidcQuery}`;
    let outcomes: boolean[] = [];
    await loginChain(({ send, navigate, close }) => {
      outcomes = [navigate(back), send(other, "GET", "mainFrame"), send(back, "GET", "mainFrame")];
      close();
    });
    // Der erste Hauptrahmen-Request verbraucht die Bestätigung; `back` danach ist nicht mehr bestätigt.
    expect(outcomes).toEqual([true, false, false]);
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

  test.each([
    ["/KDCS/", `https://lpis.wu.ac.at/KDCS/PRIVATE-INSTANCE/PRIVATE-SESSION/?${oidcQuery}`],
    ["/Kdcs/", `https://lpis.wu.ac.at/Kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/?${oidcQuery}`],
  ] as const)("F1: %s mit OIDC-Query braucht Herkunft, zählt und wird beim dritten Mal gesperrt", async (_name, back) => {
    const outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back) && send(back, "GET", "mainFrame"));
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back) && send(back, "GET", "mainFrame"));
      start(keycloak);
      send(keycloak, "GET", "mainFrame");
      outcomes.push(navigate(back));
      close();
    });
    expect(outcomes).toEqual([true, true, false]);
    expect(exported.login.returns).toEqual({ count: 2, shapes: ["session", "session"] });
  });

  test("F1: /KDCS/ mit OIDC-Query ohne bach-id-Weiterleitung (nur Netzfilter) → gesperrt", async () => {
    const back = `https://lpis.wu.ac.at/KDCS/PRIVATE-INSTANCE/PRIVATE-SESSION/?${oidcQuery}`;
    let allowed = true;
    const { exported } = await loginChain(({ send, close }) => {
      allowed = send(back, "GET", "mainFrame");
      close();
    });
    expect(allowed).toBe(false);
    expect(exported.login.returns.count).toBe(0);
  });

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

  test("F3: jüngere wu-auth-Navigation bestätigt nicht die Weiterleitung einer älteren, anderen Anfrage", async () => {
    const back = `${root}start?${oidcQuery}`;
    const older = { id: 7001, url: "https://lpis.wu.ac.at/lpis" };
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      start(older.url);
      send(older.url, "GET", "mainFrame", 21, older.id);
      // jüngere Navigation zu bach-id beginnt, bevor die ältere weiterleitet
      start(keycloak);
      send(keycloak, "GET", "mainFrame", 21, 7002);
      outcomes = [navigate(back, true, older), send(back, "GET", "mainFrame", 21, older.id)];
      close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(exported.login.returns.count).toBe(0);
  });

  // Ein gesperrter Hauptschritt hält den Login an (blocked-redirect); deshalb je Fall ein eigener Login.
  test.each([
    ["andere Request-ID, gleiches Ziel", 7199, ""],
    ["gleiche Request-ID, anderes Ziel", 7101, "weiter"],
  ] as const)("F3: belegte Weiterleitung, %s → gesperrt", async (_name, id, path) => {
    const back = `${root}start?${oidcQuery}`;
    const auth = { id: 7101, url: keycloak };
    let outcomes: boolean[] = [];
    await loginChain(({ send, navigate, close, start }) => {
      start(keycloak);
      send(keycloak, "GET", "mainFrame", 21, auth.id);
      outcomes = [navigate(back, true, auth), send(path ? `${root}${path}?${oidcQuery}` : back, "GET", "mainFrame", 21, id)];
      close();
    });
    expect(outcomes).toEqual([true, false]);
  });

  test("F3: belegte Weiterleitung wird einmal verbraucht", async () => {
    const back = `${root}start?${oidcQuery}`;
    const auth = { id: 7101, url: keycloak };
    let outcomes: boolean[] = [];
    const { exported } = await loginChain(({ send, navigate, close, start }) => {
      start(keycloak);
      send(keycloak, "GET", "mainFrame", 21, auth.id);
      outcomes = [navigate(back, true, auth), send(back, "GET", "mainFrame", 21, auth.id), send(back, "GET", "mainFrame", 21, auth.id)];
      close();
    });
    expect(outcomes).toEqual([true, true, false]);
    expect(exported.login.returns.count).toBe(1);
  });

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

  test("G1: Rückleitung /kdcs/a/b?code&state, dann 302 derselben Anfrage auf /kdcs/a/b/start?x=1 → zugelassen, 200-Landung, Wurzel /kdcs/a/b/", async () => {
    const target = `${root}start?x=1`;
    let steps: boolean[] = [];
    const { exported, prevented, read, surfaces } = await loginChain((control) => {
      steps = afterReturn(control, target);
      control.contents.emit("did-navigate", {}, target, 200);
    });
    expect(steps).toEqual([true, true, true, true]);
    expect(prevented).toEqual([]);
    expect(read[0]).toBe(root);
    expect(read.every((url) => !url.includes("start") && !url.includes("x=1"))).toBe(true);
    expect(exported.login).toMatchObject({
      outcome: "session", landing: "post-return",
      returns: { count: 1, shapes: ["session-no-slash"] }, followups: { count: 1, shapes: ["one-extra"] },
    });
    expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
    expect(lpisBlocked(exported.blocked)).toEqual([]);
    expect(gaps(exported)).toEqual({});
    expectNoMarkers(surfaces);
  });

  test("G1b: Ziel mit Schrägstrich am Ende → Form one-extra-slash; Weiterleitung auf das strenge Session-Muster → bisherige Landung", async () => {
    const target = `${root}start/`;
    const { exported } = await loginChain((control) => {
      afterReturn(control, target);
      control.navigate(root);
      control.send(root, "GET", "mainFrame");
      control.contents.emit("did-navigate", {}, root, 200);
    });
    expect(exported.login).toMatchObject({ outcome: "session", landing: "session", followups: { count: 1, shapes: ["one-extra-slash"] } });
  });

  test("G2: gleiche Weiterleitung auf eine andere Session /kdcs/a/c/start → gesperrt, sameSession no, laut", async () => {
    const target = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-OTHER/start";
    let steps: boolean[] = [];
    const { exported, surfaces } = await loginChain((control) => {
      steps = afterReturn(control, target);
      control.close();
    });
    expect(steps).toEqual([true, true, false, false]);
    expect(exported.login).toMatchObject({ outcome: "blocked-redirect", landing: "none", followups: { count: 0, shapes: [] } });
    expect(lpisBlocked(exported.blocked)).toEqual([expect.objectContaining({
      method: "unknown", source: "guard", lpisPath: "kdcs-other", kdcsShape: "one-extra", query: "none", sameSession: "no", after: "lpis",
    })]);
    expect(electron.showMessageBox.mock.calls[0]?.[1]).toMatchObject({ message: texts.exploration.loginBlocked });
    expect(gaps(exported)).toEqual({});
    expectNoMarkers(surfaces);
  });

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
    expect(lpisBlocked(exported.blocked)).toEqual([expect.objectContaining({ source: "guard", sameSession: "yes", ...fields })]);
    expect(exported.login.followups.count).toBe(0);
  });

  test("G4: zwei Segmente mehr → gesperrt, kdcsShape deeper", async () => {
    const { exported } = await loginChain((control) => {
      expect(afterReturn(control, `${root}start/more`)).toEqual([true, true, false, false]);
      control.close();
    });
    expect(lpisBlocked(exported.blocked)).toEqual([expect.objectContaining({ kdcsShape: "deeper", sameSession: "yes" })]);
  });

  test.each([
    ["nur OIDC", `${root}start?code=MARKER-CODE&state=MARKER-STATE`],
    ["OIDC plus anderer Schlüssel", `${root}start?x=1&state=MARKER-STATE`],
    ["Fehlerschlüssel", `${root}start?error=login_required`],
  ])("G5: OIDC-Schlüssel auf dem Weiterleitungsziel (%s) → gesperrt", async (_name, target) => {
    const { exported, surfaces } = await loginChain((control) => {
      expect(afterReturn(control, target)).toEqual([true, true, false, false]);
      control.close();
    });
    expect(exported.login).toMatchObject({ outcome: "blocked-redirect", returns: { count: 1 }, followups: { count: 0 } });
    expectNoMarkers(surfaces);
  });

  test("G6: dasselbe Ziel als Navigation der Seite (nicht aus der Weiterleitungskette) → gesperrt", async () => {
    const target = `${root}start?x=1`;
    let outcomes: boolean[] = [];
    const { exported, prevented } = await loginChain((control) => {
      control.navigate(back);
      control.send(back, "GET", "mainFrame");
      // Skript oder Klick: neue Hauptnavigation (will-frame-navigate), eigene Anfrage mit neuer ID.
      control.start(target);
      let stopped = false;
      control.contents.emit("will-frame-navigate", { url: target, isMainFrame: true, preventDefault: () => { stopped = true; } });
      outcomes = [!stopped, control.send(target, "GET", "mainFrame")];
      control.close();
    });
    expect(outcomes).toEqual([false, false]);
    expect(prevented).toEqual([]);
    expect(exported.login.followups.count).toBe(0);
    expect(lpisBlocked(exported.blocked).map(({ source }) => source)).toEqual(expect.arrayContaining(["guard"]));
  });

  test("G6b: Weiterleitung einer anderen Anfrage (nicht der gezählten Rückleitung) → gesperrt", async () => {
    const target = `${root}start?x=1`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain((control) => {
      control.navigate(back);
      control.send(back, "GET", "mainFrame");
      outcomes = [control.navigate(target, true, { id: 9_999, url: back })];
      control.close();
    });
    expect(outcomes).toEqual([false]);
    expect(exported.login.followups.count).toBe(0);
  });

  test("G7: zweite solche Weiterleitung im selben Login → gesperrt", async () => {
    const auth = "https://bach-id.wu.ac.at/realms/PRIVATE-REALM/broker/wu/endpoint";
    const second = `${root}?${oidcQuery}`;
    let outcomes: boolean[] = [];
    const { exported } = await loginChain((control) => {
      const first = afterReturn(control, `${root}start?x=1`);
      // Erneut über bach-id (zweite gezählte Rückleitung), dann wieder eine Server-Weiterleitung.
      control.start(auth);
      control.send(auth, "GET", "mainFrame");
      const again = [control.navigate(second), control.send(second, "GET", "mainFrame"), control.navigate(`${root}other?y=2`)];
      outcomes = [...first, ...again];
      control.close();
    });
    expect(outcomes).toEqual([true, true, true, true, true, true, false]);
    expect(exported.login).toMatchObject({ returns: { count: 2 }, followups: { count: 1, shapes: ["one-extra"] }, outcome: "blocked-redirect" });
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
      queryValueShape: "digits", queryForbidden: "no", sameSession: "yes", after: "lpis",
    })]);
    expect(exported.login.followups.count).toBe(0);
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
      expect(exported.schemaVersion).toBe(6);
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
    const blocked = `https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-OTHER/PRIVATEX?PRIVATEKEY=PRIVATE%2DVALUE`;
    const second = await loginChain((control) => {
      expect(afterReturn(control, blocked)).toEqual([true, true, false, false]);
      control.close();
    });
    expect(second.exported.login.outcome).toBe("blocked-redirect");
    expectNoMarkers(second.surfaces);
    for (const surface of [...first.surfaces, ...second.surfaces]) expect(surface).not.toMatch(/PRIVATEKEY|PRIVATEVALUE|PRIVATEX/);
  });
});
