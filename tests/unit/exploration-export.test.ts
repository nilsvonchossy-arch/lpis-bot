import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "vite";
import { expect, test, vi } from "vitest";
import type { InspectElement, InspectNode } from "../../src/core/lpis/exploration-projection.js";
import type { attachExploration as AttachExploration } from "../../src/main/exploration-electron.cjs";
import type { ExplorationReport, ExplorationState } from "../../src/shared/exploration.js";

type ExportHandler = (event: unknown, command: { action: "export" }) => Promise<ExplorationState>;
type RequestHandler = (
  details: { url: string; method: string; resourceType: string },
  decide: (result: { cancel: boolean }) => void,
) => void;

const electron = {
  getPath: vi.fn<() => string>(),
  showSaveDialog: vi.fn<() => Promise<{ canceled: boolean; filePath: string }>>(),
  handle: vi.fn<(channel: string, handler: ExportHandler) => void>(),
  onBeforeRequest: vi.fn<(handler: RequestHandler) => void>(),
};

const electronModule = {
  app: { getPath: electron.getPath },
  dialog: { showSaveDialog: electron.showSaveDialog },
  ipcMain: { handle: electron.handle },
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

async function loadExploration(): Promise<typeof AttachExploration> {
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
    const stored: ExplorationReport = {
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
      canProbeRestart: true,
    });
    const exported: ExplorationReport = JSON.parse(await readFile(exportPath, "utf8"));
    expect(exported.snapshots[0].html).toContain('<table class="b3k-data"><tbody><tr>');
    expect(exported.snapshots[0].html.match(/<td>/g)).toHaveLength(3);
    expect(exported.snapshots[0].html).toContain("<td>⟨N:1-2⟩</td>");
    expect(exported.snapshots[0].html).toContain('id="S900001"');
    expect(exported.snapshots[0].html).not.toMatch(/1 \/ 2|>2</);
    expect(exported.hosts).toHaveLength(2);
    expect(exported.hosts).toEqual(expect.arrayContaining([
      { host: "login.microsoftonline.com", allowed: true },
      { host: "HOST-MASKIERT", allowed: false },
    ]));
    expect(JSON.parse(await readFile(reportPath, "utf8"))).toEqual(exported);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
