import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script } from "node:vm";
import { build } from "vite";
import { expect, test, vi } from "vitest";
import { inspectionWithObservationsScript } from "../../src/core/lpis/exploration-dom.js";
import { beginProjectionExport, endProjectionExport, type InspectElement, type InspectNode } from "../../src/core/lpis/exploration-projection.js";
import type { attachExploration as AttachExploration } from "../../src/main/exploration-electron.cjs";
import type { ExplorationCommand, ExplorationReport, ExplorationState } from "../../src/shared/exploration.js";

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

async function loadExploration(clock: Pick<Performance, "now" | "timeOrigin"> = performance): Promise<typeof AttachExploration> {
  // Das Electron-Modul lokal als CommonJS bauen, da Vitest seine .cts-Datei nicht transformiert.
  const entry = fileURLToPath(new URL("../../src/main/exploration-electron.cts", import.meta.url));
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
  const exports: { attachExploration?: typeof AttachExploration } = {};
  const require = createRequire(import.meta.url);
  new Script(chunk.code).runInNewContext({
    URL,
    Error,
    performance: clock,
    setTimeout,
    clearTimeout,
    Buffer,
    exports,
    require: (name: string) => name === "electron" ? electronModule : require(name),
  });
  if (!exports.attachExploration) {
    throw new Error("Erkundungs-Einstieg fehlt");
  }
  return exports.attachExploration;
}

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

test("der fertige Export und der Zwischenstand maskieren alte Planwerte und unbekannte Hosts", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const reportPath = join(directory, "erkundung-zwischenstand.json");
  const exportPath = join(directory, "erkundung-export.json");
  try {
    const html = '<form name="ea_stupl"></form><table class="b3k-data"><tbody>' +
      '<tr><td><a id="S900001"></a>PI</td><td>1 / 2</td><td>2</td></tr></tbody></table>';
    const stored = {
      schemaVersion: 1,
      snapshots: [{ page: "plan", html }],
      pages: [{ page: "plan", result: "captured" }],
      probes: {},
      hosts: [
        { host: "login.microsoftonline.com", allowed: true },
        { host: "demo-person.example.invalid", allowed: false },
      ],
    };
    await writeFile(reportPath, JSON.stringify(stored));
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: exportPath });

    // Die Testknoten entsprechen dem oben gespeicherten synthetischen HTML.
    const template = { innerHTML: "", content: {
      nodeType: 11,
      childNodes: [
        element("form", { name: "ea_stupl" }),
        element("table", { class: "b3k-data" }, element("tbody", {}, element("tr", {},
          element("td", {}, element("a", { id: "S900001" }), text("PI")),
          element("td", {}, text("1 / 2")),
          element("td", {}, text("2")),
        ))),
      ],
    } };
    const mainFrame = {};
    const webContents = {
      mainFrame,
      async executeJavaScriptInIsolatedWorld(_world: number, scripts: readonly { code: string }[]) {
        if ([beginProjectionExport, endProjectionExport].includes(scripts[0].code)) return undefined;
        const document = { createElement: (tag: string) => {
          expect(tag).toBe("template");
          return template;
        } };
        const result: unknown = new Script(scripts[0].code).runInNewContext({ document });
        expect(template.innerHTML).toBe(html);
        return result;
      },
    };
    const attachExploration = await loadExploration();
    const window = { webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0];
    attachExploration(window);

    const decide = vi.fn();
    electron.onBeforeRequest.mock.lastCall?.[0]({
      url: "https://weitere-demo-person.example.invalid/", method: "GET", resourceType: "image",
    }, decide);
    expect(decide).toHaveBeenCalledWith({ cancel: true });

    const run = electron.handle.mock.lastCall?.[1];
    expect(await run?.({ sender: webContents, senderFrame: mainFrame }, { action: "export" })).toMatchObject({
      result: "saved",
      canProbeRestart: false,
    });
    const exported: ExplorationReport = JSON.parse(await readFile(exportPath, "utf8"));
    expect(exported.snapshots[0].html).toContain('<table class="b3k-data"><tbody><tr>');
    expect(exported.snapshots[0].html.match(/<td>/g)).toHaveLength(3);
    expect(exported.snapshots[0].html).toContain("<td>⟨N:1-2⟩</td>");
    expect(exported.snapshots[0].html).toContain('id="S&lt;spp1:6d&gt;"');
    expect(exported.snapshots[0].html).not.toMatch(/1 \/ 2|>2<|900001/);
    expect(exported.hosts).toHaveLength(2);
    expect(exported.hosts).toEqual(expect.arrayContaining([
      { host: "login.microsoftonline.com", allowed: true },
      { host: "example.invalid", allowed: false },
    ]));
    expect(JSON.parse(await readFile(reportPath, "utf8"))).toMatchObject({ report: { schemaVersion: 2, snapshots: exported.snapshots } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("der Export hält Login und alle drei Proben ohne Rohwerte fest", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  try {
    const root = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/";
    const newRoot = "https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/NEW-SESSION/";
    const tenant = "12345678-1234-4000-8000-0123456789ab";
    const login = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?login_hint=PRIVATE-QUERY`;
    const alert = "Auf der Warteliste. PRIVATE-ALERT";
    const output = join(directory, "export.json");
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    electron.openLogin.mockImplementation((contents) => {
      electron.onBeforeRequest.mock.lastCall?.[0](
        { url: login, method: "GET", webContentsId: 21, resourceType: "mainFrame" },
        vi.fn(),
      );
      contents.emit("did-navigate", {}, root, 200);
    });
    let tick = 2_000;
    const timeOrigin = 1_798_000_000_000;
    const mainFrame = {};
    const webContents = {
      mainFrame,
      async executeJavaScriptInIsolatedWorld() {
        return { html: "<div>⟨T:10-20,Aa⟩</div>", studyPlan: true, links: [], alerts: [alert], actionCells: [[{ element: "span", token: "abmeld" }], []] };
      },
    };
    const attach = await loadExploration({ timeOrigin, now: () => tick });
    const window = { webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0];
    let target: string | undefined;
    electron.request.mockImplementation(({ url }) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        setHeader() {},
        abort() { request.emit("close"); },
        end() {
          tick += 12;
          if (url.endsWith("/lpis") && target) {
            request.emit("redirect", 302, "GET", target);
          } else {
            const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "text/html" } });
            request.emit("response", response);
            response.emit("data", Buffer.from("<div>d</div>"));
            response.emit("end");
          }
          request.emit("close");
        },
      });
    });
    attach(window);
    const run = (command: ExplorationCommand) => electron.handle.mock.lastCall![1]({ sender: webContents, senderFrame: mainFrame }, command);
    expect(await run({ action: "login", names: [] })).toMatchObject({ canProbeSilent: true });
    attach(window);
    target = newRoot;
    tick = 62_000;
    await run({ action: "restart" });
    tick = 122_000;
    await run({ action: "silent" });
    tick = 2_222_024;
    await run({ action: "idle" });
    expect(await run({ action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    for (const marker of [tenant, "PRIVATE-QUERY", "PRIVATE-INSTANCE", "PRIVATE-SESSION", "NEW-SESSION", alert, "loginAtMs", "lastPathDigest", String(timeOrigin + 2000)]) {
      expect(json).not.toContain(marker);
    }
    const exported: ExplorationReport = JSON.parse(json);
    expect(exported.loginUrls).toContain("https://login.microsoftonline.com/TENANT/oauth2/v2.0/authorize?login_hint=WERT");
    expect(exported.hosts).toContainEqual({ host: "login.microsoftonline.com", allowed: true });
    expect(exported.observations).toEqual([{ snapshotIndex: 0, alerts: [{ category: "WAITLISTED", ruleId: "alert-waitlist" }], actionCells: [[{ element: "span", token: "abmeld" }], []] }]);
    expect(exported.probes).toEqual({
      restart: { result: "direct", minutesSinceLogin: 1, durationMs: 24, sessionPathChanged: true },
      silent: { result: "direct", minutesSinceLogin: 2, durationMs: 24, sessionPathChanged: false },
      idle: { result: "direct", minutesSinceLogin: 37, durationMs: 12, sessionPathChanged: false },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Schema 2 projiziert auch gespeichertes HTML erneut und exportiert nur erlaubte Felder", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const marker = "Mira Fiktiv";
  const html = `<p>${marker}</p>`;
  const output = join(directory, "export.json");
  const reportPath = join(directory, "erkundung-zwischenstand.json");
  try {
    await writeFile(reportPath, JSON.stringify({ report: {
      schemaVersion: 2, extra: marker,
      snapshots: [{ page: marker, html }, { page: "course", html, extra: marker }],
      pages: [{ page: "course", result: "captured", name: marker }, { page: marker, result: marker }],
      probes: {
        restart: { result: "direct", minutesSinceLogin: 2, durationMs: 42, sessionPathChanged: true, extra: marker },
        silent: { result: marker }, [marker]: marker,
      },
      hosts: [{ host: "mira-fiktiv.example.invalid", allowed: false, extra: marker }],
      loginUrls: ["https://login.microsoftonline.com/common?state=Mira%20Fiktiv&Mira.Fiktiv=WERT"],
      observations: [{
        snapshotIndex: 1, extra: marker,
        alerts: [{ category: "UNCLEAR", ruleId: "alert-insufficient-evidence", text: marker }, { category: marker, ruleId: marker }],
        actionCells: [[{ element: "span", token: "abmeld", text: marker }, { element: "text", token: marker }]],
      }],
    } }));
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    const mainFrame = {};
    const webContents = {
      mainFrame,
      async executeJavaScriptInIsolatedWorld(_world: number, scripts: readonly { code: string }[]) {
        if ([beginProjectionExport, endProjectionExport].includes(scripts[0].code)) return undefined;
        const template = { innerHTML: "", content: { childNodes: [element("p", {}, text(marker))] } };
        const document = { createElement: () => template };
        const result: unknown = new Script(scripts[0].code).runInNewContext({ document });
        expect(template.innerHTML).toBe(html);
        return result;
      },
    };
    const attach = await loadExploration();
    attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
    const run = electron.handle.mock.lastCall![1];
    expect(await run({ sender: webContents, senderFrame: mainFrame }, { action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    expect(json).not.toMatch(/Mira|Fiktiv/i);
    const exported: ExplorationReport = JSON.parse(json);
    expect(exported).toEqual({
      schemaVersion: 2,
      snapshots: [{ page: "course", html: expect.stringContaining("<p>⟨T:") }],
      pages: [{ page: "course", result: "captured" }],
      probes: { restart: { result: "direct", minutesSinceLogin: 2, durationMs: 42, sessionPathChanged: true } },
      hosts: [{ host: "example.invalid", allowed: false }],
      loginUrls: ["https://login.microsoftonline.com/common?state=WERT&k1=WERT"],
      observations: [{ snapshotIndex: 0, alerts: [{ category: "UNCLEAR", ruleId: "alert-insufficient-evidence" }], actionCells: [[{ element: "span", token: "abmeld" }]] }],
    });
    expect(JSON.parse(await readFile(reportPath, "utf8"))).toEqual({ report: exported });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Exportdatei verknüpft LV in href, Formularname und Text ohne Rohwert", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const lv = "7549";
  const reportPath = join(directory, "erkundung-zwischenstand.json");
  const output = join(directory, "export.json");
  const html = `<table class="b3k-data"><tr><td class="ver_id"><a href="#LV${lv}">${lv}</a></td><td class="capacity"></td>` +
    `<td class="action"><form name="LVA_${lv}" action="DLVO?SPP=873;ASPP=873"><input type="submit"></form></td></tr></table>`;
  try {
    await writeFile(reportPath, JSON.stringify({ report: { schemaVersion: 2, snapshots: [{ page: "course", html }] } }));
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    const template = { innerHTML: "", content: { childNodes: [
      element("table", { class: "b3k-data" }, element("tr", {},
        element("td", { class: "ver_id" }, element("a", { href: `#LV${lv}` }, text(lv))), element("td", { class: "capacity" }),
        element("td", { class: "action" }, element("form", { name: `LVA_${lv}`, action: "DLVO?SPP=873;ASPP=873" }, element("input", { type: "submit" }))),
      )),
    ] } };
    const isolated = createContext({ document: { createElement: () => template } });
    const mainFrame = {};
    const webContents = {
      mainFrame,
      async executeJavaScriptInIsolatedWorld(_world: number, scripts: readonly { code: string }[]) {
        return new Script(scripts[0].code).runInContext(isolated);
      },
    };
    const attach = await loadExploration();
    attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
    const run = electron.handle.mock.lastCall![1];
    expect(await run({ sender: webContents, senderFrame: mainFrame }, { action: "export" })).toMatchObject({ result: "saved" });
    expect(template.innerHTML).toBe(html);
    expect(new Script("Object.hasOwn(globalThis, '__lpisProjectionIds')").runInContext(isolated)).toBe(false);
    const json = await readFile(output, "utf8");
    expect(json).not.toContain(lv);
    expect(json).not.toContain("873");
    expect(json.match(/&lt;lv1:4d&gt;/g)).toHaveLength(3);
    const exported: ExplorationReport = JSON.parse(json);
    const snapshot = exported.snapshots[0].html;
    expect(snapshot).toContain('action="DLVO?SPP=&lt;spp1:3d&gt;;ASPP=&lt;spp1:3d&gt;"');
    expect(snapshot).toContain('name="LVA_&lt;lv1:4d&gt;"');
    expect(snapshot).toContain('<td class="ver_id"><a href="#LV&lt;lv1:4d&gt;">&lt;lv1:4d&gt;</a></td>');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([1, 2, 2026])("Export %s schützt LV-IDs auch in Hosts und Login-URLs", async (variant) => {
  const directory = await mkdtemp(join(process.cwd(), ".lpis-exploration-test-"));
  const lv = variant === 2026 ? "2026" : "763491";
  const host = `lv${lv}.wu.ac.at`;
  const html = "Synthetische LV";
  const output = join(directory, "export.json");
  try {
    const report = {
      schemaVersion: variant === 1 ? 1 : 2, snapshots: [{ page: "course", html }],
      hosts: [{ host, allowed: true }], loginUrls: [`https://${host}/common?LV=${lv}`],
    };
    await writeFile(join(directory, "erkundung-zwischenstand.json"), JSON.stringify(variant === 1 ? report : { report }));
    electron.getPath.mockReturnValue(directory);
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: output });
    const template = { innerHTML: "", content: { childNodes: [
      element("table", { class: "b3k-data" }, element("tr", {},
        element("td", { class: "ver_id" }, element("a", { href: `#LV${lv}` }, text(lv))),
        element("td", { class: "capacity" }), element("td", { class: "action" },
          element("form", { name: `LVA_${lv}`, action: `DLVO?LV=${lv}` }, element("input", { type: "submit" })),
          { ...element("span", { class: "timestamp" }, text("ab 03.12.2026 16:30")), textContent: "ab 03.12.2026 16:30" },
        ),
      )),
    ] } };
    const isolated = createContext({ document: { createElement: () => template } });
    const mainFrame = {};
    const webContents = {
      mainFrame,
      async executeJavaScriptInIsolatedWorld(_world: number, scripts: readonly { code: string }[]) {
        return new Script(scripts[0].code).runInContext(isolated);
      },
    };
    const attach = await loadExploration();
    attach({ webContents, once() {} } as unknown as Parameters<typeof AttachExploration>[0]);
    const run = electron.handle.mock.lastCall![1];
    expect(await run({ sender: webContents, senderFrame: mainFrame }, { action: "export" })).toMatchObject({ result: "saved" });
    const json = await readFile(output, "utf8");
    const exported: ExplorationReport = JSON.parse(json);
    expect(exported.hosts).toEqual([{ host: "<host-lv1>.wu.ac.at", allowed: true }]);
    expect(exported.loginUrls).toEqual(variant === 1 ? [] : ["https://<host-lv1>.wu.ac.at/common?LV=WERT"]);
    expect(exported.snapshots[0].html).toContain(`href="#LV&lt;lv1:${lv.length}d&gt;"`);
    if (variant === 2026) {
      expect(json.match(/2026/g)).toHaveLength(1);
      expect(exported.snapshots[0].html).toContain("ab 03.12.2026 16:30");
    } else {
      expect(json).not.toContain(lv);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
