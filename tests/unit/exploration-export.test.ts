import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "vite";
import { expect, test, vi } from "vitest";
import { inspectionWithObservationsScript } from "../../src/core/lpis/exploration-dom.js";
import type { InspectElement, InspectNode } from "../../src/core/lpis/exploration-projection.js";
import type {
  attachExploration as AttachExploration, canReadHost as CanReadHost, commandFrom as CommandFrom,
  createReadTransport as CreateReadTransport, saveJson as SaveJson,
} from "../../src/main/exploration-electron.cjs";
import type { ExplorationCommand, ExplorationState } from "../../src/shared/exploration.js";
import { emptyExport, schemaWords, type ExplorationExportV3 } from "../../src/shared/exploration-schema.js";

type ExportHandler = (event: unknown, command: ExplorationCommand) => Promise<ExplorationState>;
type RequestHandler = (
  details: { url: string; method: string; resourceType: string; webContentsId?: number },
  decide: (result: { cancel: boolean }) => void,
) => void;

const electron = {
  getPath: vi.fn<() => string>(),
  showSaveDialog: vi.fn<() => Promise<{ canceled: boolean; filePath: string }>>(),
  handle: vi.fn<(channel: string, handler: ExportHandler) => void>(),
  onBeforeRequest: vi.fn<(handler: RequestHandler) => void>(),
  request: vi.fn<(options: { url: string }) => EventEmitter>(),
  openLogin: vi.fn<(contents: EventEmitter) => void>(),
};

class LoginWindow extends EventEmitter {
  static last: LoginWindow | undefined;
  constructor() {
    super();
    LoginWindow.last = this;
  }
  readonly contentView = { addChildView() {} };
  removeMenu() {}
  getContentSize() { return [900, 720]; }
  setTitle() {}
  close() { this.emit("closed"); }
}

class LoginContents extends EventEmitter {
  readonly id = 21;
  setWindowOpenHandler() {}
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
  dialog: { showSaveDialog: electron.showSaveDialog },
  ipcMain: { handle: electron.handle },
  net: { request: electron.request },
  session: {
    fromPartition: () => ({
      getUserAgent: () => "",
      setUserAgent() {},
      setPermissionCheckHandler() {},
      setPermissionRequestHandler() {},
      on() {},
      webRequest: { onBeforeRequest: electron.onBeforeRequest },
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

async function loadModule(clock: Pick<Performance, "now" | "timeOrigin"> = performance): Promise<ExplorationModule> {
  const code = await bundle("../../src/main/exploration-electron.cts");
  const exports: Partial<ExplorationModule> = {};
  const require = createRequire(import.meta.url);
  new Script(code).runInNewContext({
    URL,
    Error,
    performance: clock,
    setTimeout,
    clearTimeout,
    Buffer,
    exports,
    require: (name: string) => name === "electron" ? electronModule : require(name),
  });
  if (!exports.attachExploration || !exports.commandFrom || !exports.saveJson || !exports.canReadHost || !exports.createReadTransport) {
    throw new Error("Erkundungs-Einstieg fehlt");
  }
  return { ...exports, code } as ExplorationModule;
}

const loadExploration = async (clock?: Pick<Performance, "now" | "timeOrigin">) => (await loadModule(clock)).attachExploration;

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
    expect(exported.login.hostClasses[0]).toBe("microsoft-login");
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
  const refused = vi.fn<(url: string) => void>();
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

/** LB-46: Fake-Login-Kette wie bei Nils (Keycloak → Microsoft → KMSI → Keycloak → LPIS mit OIDC-Query). */
async function loginChain(oidcReturn: string, reachSession: boolean) {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const output = join(directory, "export.json");
  electron.getPath.mockReturnValue(directory);
  electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
  const decisions: [string, boolean][] = [];
  const prevented: string[] = [];
  electron.openLogin.mockImplementation((contents) => {
    const filter = electron.onBeforeRequest.mock.lastCall![0];
    const send = (url: string, method: string, resourceType: string) =>
      filter({ url, method, resourceType, webContentsId: 21 }, ({ cancel }) => decisions.push([`${method} ${resourceType} ${url}`, !cancel]));
    const navigate = (url: string, isMainFrame = true) => {
      let stopped = false;
      contents.emit("will-redirect", { url, isMainFrame, preventDefault: () => { stopped = true; prevented.push(url); } });
      return !stopped;
    };
    send("https://lpis.wu.ac.at/lpis", "GET", "mainFrame");
    send("https://bach-id.wu.ac.at/realms/PRIVATE-REALM/protocol/openid-connect/auth?client_id=lpis&state=PRIVATE-STATE", "GET", "mainFrame");
    send("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x", "GET", "mainFrame");
    send("https://aadcdn.msauth.net/shared/PRIVATE-ASSET.js", "GET", "script");
    send("https://browser.events.data.microsoft.com/OneCollector/1.0/", "POST", "xhr");
    send("https://login.microsoftonline.com/kmsi", "POST", "mainFrame");
    send("https://bach-id.wu.ac.at/realms/PRIVATE-REALM/broker/wu/endpoint", "POST", "mainFrame");
    if (navigate(oidcReturn)) send(oidcReturn, "GET", "mainFrame");
    if (reachSession) contents.emit("did-navigate", {}, root, 200);
    else LoginWindow.last?.close();
  });
  const mainFrame = {};
  const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({ PLAN: planNodes, COURSE: courseNodes }) };
  requests({ [root]: "PLAN", [`${root}DLVO?SPP=900001`]: "COURSE" }, () => undefined);
  const attach = await loadExploration();
  attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
  const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
  try {
    const state = await run({ action: "login" });
    expect(await run({ action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    return { state, json, exported: JSON.parse(json) as ExplorationExportV3, decisions, prevented };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const privateMarkers = ["PRIVATE", "wu.ac.at", "microsoft.com", "microsoftonline", "msauth", "OneCollector", "kmsi", "state=", "code=", "/lpispd", "/kdcs"];

test("LB-46 Ende zu Ende: OIDC-Rückleitung zu /lpispd wird durchgelassen, die Session erreicht und gelesen", async () => {
  const oidcReturn = "https://lpis.wu.ac.at/lpispd?state=PRIVATE-STATE&session_state=PRIVATE-SESSION-STATE&code=PRIVATE-CODE";
  const { state, json, exported, decisions, prevented } = await loginChain(oidcReturn, true);
  expect(prevented).toEqual([]);
  expect(decisions.find(([request]) => request === `GET mainFrame ${oidcReturn}`)).toEqual([`GET mainFrame ${oidcReturn}`, true]);
  expect(decisions.filter(([, allowed]) => !allowed).map(([request]) => request)).toEqual([
    "POST xhr https://browser.events.data.microsoft.com/OneCollector/1.0/",
  ]);
  expect(state.result).toBeUndefined();
  expect(exported.schemaVersion).toBe(4);
  expect(exported.loginOutcome).toBe("session-reached");
  expect(exported.pages).toContainEqual({ page: "plan", result: "captured" });
  expect(exported.blocked).toEqual([{ hostClass: "other", resource: "xhr", method: "POST", microsoftDomain: true, count: 1 }]);
  expect(exported.network).toContainEqual({ hostClass: "lpis", allowed: true, count: 2 });
  expect(foreignWords(exported)).toEqual([]);
  for (const marker of privateMarkers) expect(json, marker).not.toContain(marker);
});

test("LB-46 Gegenfall: Rückleitung mit fremdem Query-Schlüssel bleibt gesperrt → stuck-lpis-blocked mit Diagnose ohne Inhalte", async () => {
  const oidcReturn = "https://lpis.wu.ac.at/lpispd?state=PRIVATE-STATE&code=PRIVATE-CODE&redirect=PRIVATE-TARGET";
  const { state, json, exported, prevented } = await loginChain(oidcReturn, false);
  expect(prevented).toEqual([oidcReturn]);
  expect(state.result).toBe("login-closed");
  expect(exported.loginOutcome).toBe("stuck-lpis-blocked");
  expect(exported.blocked).toEqual(expect.arrayContaining([
    { hostClass: "lpis", resource: "mainFrame", method: "other", lpisPath: "lpispd", query: "other", count: 1 },
    { hostClass: "other", resource: "xhr", method: "POST", microsoftDomain: true, count: 1 },
  ]));
  expect(exported.network).toContainEqual({ hostClass: "lpis", allowed: false, count: 1 });
  expect(exported.structures).toEqual([]);
  expect(foreignWords(exported)).toEqual([]);
  for (const marker of privateMarkers) expect(json, marker).not.toContain(marker);
});

test("LB-46: Login endet beim Microsoft-Schritt → stuck-auth", async () => {
  electron.openLogin.mockImplementation(() => {
    const filter = electron.onBeforeRequest.mock.lastCall![0];
    filter({ url: "https://login.microsoftonline.com/kmsi", method: "POST", resourceType: "mainFrame", webContentsId: 21 }, () => {});
    LoginWindow.last?.close();
  });
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  try {
    const output = join(directory, "export.json");
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    const mainFrame = {};
    const webContents = { mainFrame, executeJavaScriptInIsolatedWorld: isolatedWorld({}) };
    const attach = await loadExploration();
    attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
    const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
    expect(await run({ action: "login" })).toMatchObject({ result: "login-closed" });
    await run({ action: "export" });
    expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({ loginOutcome: "stuck-auth", blocked: [] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
