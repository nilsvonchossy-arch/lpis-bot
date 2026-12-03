import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  app, BrowserWindow, dialog, ipcMain, net, session, WebContentsView,
  type IncomingMessage, type IpcMainInvokeEvent, type Session,
} from "electron";
import { inspectionScript, type Inspection } from "../core/lpis/exploration-dom.js";
import { texts } from "../renderer/texte.js";
import type { ExplorationCommand, ExplorationReport, ExplorationState } from "../shared/exploration.js";
import { anonymizeHost } from "./exploration-anonymizer.js";
import { canLoadLoginRequest, canNavigateLogin, chromeUserAgent, getSessionRoot, lpisEntry } from "./exploration-policy.js";
import { probeIdleSession, probeSession, runReadOnlyTour, type ReadResponse, type ReadTransport } from "./exploration-tour.js";

const config = {
  idleWaitMs: 35 * 60_000,
  requestTimeoutMs: 25_000,
  maxHtmlBytes: 2 * 1024 * 1024,
  partition: "persist:wu-erkundung",
  channel: "exploration:run",
};

const emptyReport: ExplorationReport = { schemaVersion: 1, snapshots: [], pages: [], probes: {}, hosts: [] };
type GuardEvent = { url: string; preventDefault(): void };

async function loadReport(filename: string): Promise<ExplorationReport> {
  try {
    const report: unknown = JSON.parse(await readFile(filename, "utf8"));
    if (typeof report === "object" && report !== null && "schemaVersion" in report && report.schemaVersion === 1 &&
      "snapshots" in report && Array.isArray(report.snapshots) && "pages" in report && Array.isArray(report.pages) &&
      "hosts" in report && Array.isArray(report.hosts) && "probes" in report && typeof report.probes === "object" &&
      report.probes !== null) {
      return report as ExplorationReport;
    }
    throw new Error("Invalid exploration report");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return emptyReport;
    }
    throw error;
  }
}

async function saveReport(filename: string, report: ExplorationReport): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}

function commandFrom(value: unknown): ExplorationCommand | undefined {
  if (typeof value !== "object" || value === null || !("action" in value)) {
    return undefined;
  }
  switch (value.action) {
    case "state":
    case "export":
    case "restart":
    case "silent":
    case "idle":
      return { action: value.action };
    case "login":
      if ("names" in value && Array.isArray(value.names) && value.names.length <= 40 &&
        value.names.every((name: unknown) => typeof name === "string" && name.length <= 160)) {
        return { action: "login", names: value.names };
      }
  }
}

function get(browser: Session, url: string): Promise<ReadResponse> {
  const request = net.request({
    url, session: browser, credentials: "include", method: "GET", redirect: "manual", cache: "no-store",
  });
  request.setHeader("User-Agent", browser.getUserAgent());
  return new Promise<ReadResponse>((resolve, reject) => {
    const fail = () => reject(new Error("Exploration request failed"));
    const timer = setTimeout(() => {
      fail();
      request.abort();
    }, config.requestTimeoutMs);
    request.once("error", fail);
    request.once("close", () => {
      clearTimeout(timer);
      fail();
    });
    request.once("login", (_info: unknown, cancel: () => void) => cancel());
    request.once("redirect", (status: number, _method: string, location: string) => resolve({ status, location }));
    request.once("response", (response: IncomingMessage) => {
      const { statusCode: status, headers } = response;
      response.once("error", fail);
      const type = headers["content-type"];
      const htmlPage = typeof type === "string" && /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(type);
      const sessionPage = url.startsWith("https://lpis.wu.ac.at/kdcs/");
      if (status !== 200 || !htmlPage || !sessionPage) {
        resolve({ status });
        request.abort();
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      response.once("end", () => resolve({ status, html: Buffer.concat(chunks).toString("utf8") }));
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > config.maxHtmlBytes) {
          fail();
          request.abort();
        } else {
          chunks.push(chunk);
        }
      });
    });
    request.end();
  });
}

export function attachExploration(window: BrowserWindow): void {
  const browser = session.fromPartition(config.partition);
  browser.setUserAgent(chromeUserAgent(browser.getUserAgent()));
  browser.setPermissionCheckHandler(() => false);
  browser.setPermissionRequestHandler((_contents: unknown, _permission: unknown, respond: (allow: boolean) => void) => respond(false));
  browser.on("will-download", (event: { preventDefault(): void }) => event.preventDefault());

  const reportPath = join(app.getPath("userData"), "erkundung-zwischenstand.json");
  const loaded = loadReport(reportPath);
  let report = emptyReport;
  let pendingRead: string | undefined;
  let loginContentsId: number | undefined;
  let sessionRoot: string | undefined;
  let idleStart: { wall: number; monotonic: number } | null = null;
  let busy = false;
  let canProbeRestart = false;
  let invalidReport = false;
  const hosts = new Map<string, ExplorationReport["hosts"][number]>();

  function rememberHost(hostname: string, allowed: boolean): void {
    const host = anonymizeHost(hostname);
    if (hosts.size < 256) {
      hosts.set(`${host}:${allowed}`, { host, allowed });
    }
  }

  function recordHost(value: string, allowed: boolean): void {
    const hostname = URL.parse(value)?.hostname;
    if (hostname) {
      rememberHost(hostname, allowed);
    }
  }

  browser.webRequest.onBeforeRequest((details: {
    url: string;
    method: string;
    webContentsId?: number;
    resourceType: string;
  }, decide: (result: { cancel: boolean }) => void) => {
    const read = pendingRead === details.url && details.method === "GET" && details.webContentsId === undefined;
    const login = loginContentsId !== undefined && details.webContentsId === loginContentsId &&
      canLoadLoginRequest(details.url, details.method, details.resourceType);
    recordHost(details.url, read || login);
    decide({ cancel: !read && !login });
  });

  const transport: ReadTransport = {
    async request({ url }) {
      pendingRead = url;
      try {
        const reply = await get(browser, url);
        if (reply.location && !canNavigateLogin(reply.location)) {
          recordHost(reply.location, false);
        }
        return reply;
      } finally {
        pendingRead = undefined;
      }
    },
    async inspect(html) {
      // Fremd-HTML bleibt im inerten Template des lokalen App-Fensters.
      const result: Inspection = await window.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: inspectionScript(html) }]);
      return result;
    },
  };

  const ready = loaded.then(async (stored) => {
    // Ältere Zwischenstände können Planwerte und unmaskierte Hosts enthalten.
    const snapshots = await Promise.all(stored.snapshots.map(async (snapshot) => {
      if (snapshot.page !== "plan") {
        return snapshot;
      }
      const projection = await transport.inspect(snapshot.html);
      if (!projection.studyPlan || projection.html === null) {
        throw new Error("Invalid stored study plan");
      }
      return { ...snapshot, html: projection.html };
    }));
    for (const { host, allowed } of stored.hosts) {
      rememberHost(host, allowed);
    }
    report = { ...stored, snapshots, hosts: [...hosts.values()] };
    canProbeRestart = snapshots.some(({ page }) => page === "plan");
    if (JSON.stringify(report) !== JSON.stringify(stored)) {
      await saveReport(reportPath, report);
    }
  }).catch(() => { invalidReport = true; });

  function openLogin(): Promise<string | undefined> {
    return new Promise((resolve) => {
      const login = new BrowserWindow({
        parent: window, modal: true, width: 900, height: 720, title: texts.exploration.loginTitle,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      login.removeMenu();
      const view = new WebContentsView({
        webPreferences: { session: browser, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const contents = view.webContents;
      loginContentsId = contents.id;
      login.contentView.addChildView(view);
      function resize(): void {
        const [width, height] = login.getContentSize();
        view.setBounds({ x: 0, y: 0, width, height });
      }
      login.on("resize", resize);
      resize();

      const guard = (event: GuardEvent) => {
        if (!canNavigateLogin(event.url)) {
          recordHost(event.url, false);
          event.preventDefault();
        }
      };
      contents.setWindowOpenHandler(({ url }: { url: string }) => {
        recordHost(url, false);
        return { action: "deny" };
      });
      contents.on("will-frame-navigate", guard);
      contents.on("will-redirect", guard);
      let root: string | undefined;
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        const host = URL.parse(url)?.hostname;
        if (host && canNavigateLogin(url)) {
          login.setTitle(`${texts.exploration.loginTitle} · 🔒 ${host}`);
        }
        root = status === 200 ? getSessionRoot(url) : undefined;
        if (root) {
          login.close();
        }
      });
      login.on("closed", () => {
        loginContentsId = undefined;
        if (!contents.isDestroyed()) {
          contents.close();
        }
        resolve(root);
      });
      void contents.loadURL(lpisEntry).catch(() => {
        if (!login.isDestroyed()) {
          login.setTitle(texts.exploration.loginFailed);
        }
      });
    });
  }

  function state(result?: ExplorationState["result"]): ExplorationState {
    return {
      pages: report.pages, probes: report.probes, hasReport: report.pages.length > 0 || hosts.size > 0,
      canProbeRestart, idleSince: idleStart?.wall ?? null, idleWaitMs: config.idleWaitMs, result,
    };
  }

  ipcMain.handle(config.channel, async (event: IpcMainInvokeEvent, value: unknown): Promise<ExplorationState> => {
    const command = commandFrom(value);
    if (!command || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      return state("error");
    }
    try {
      await ready;
      if (invalidReport) {
        return state("error");
      }
      if (command.action === "state") {
        return state();
      }
      if (busy) {
        return state("not-ready");
      }
      busy = true;
      try {
        let result: ExplorationState["result"];
        switch (command.action) {
          case "login": {
            sessionRoot = await openLogin();
            if (sessionRoot) {
              const tour = await runReadOnlyTour(sessionRoot, command.names, transport);
              report = { ...report, ...tour, probes: {} };
              canProbeRestart = false;
              idleStart = { wall: Date.now(), monotonic: performance.now() };
            } else {
              idleStart = null;
              result = "login-closed";
            }
            break;
          }
          case "restart":
          case "silent": {
            if (command.action === "restart" && !canProbeRestart) {
              return state("not-ready");
            }
            const probe = await probeSession(transport).catch(() => ({ result: "unavailable" as const, root: undefined }));
            sessionRoot = probe.root;
            idleStart = sessionRoot ? { wall: Date.now(), monotonic: performance.now() } : null;
            report = { ...report, probes: { ...report.probes, [command.action]: probe.result } };
            break;
          }
          case "idle": {
            if (!sessionRoot || !idleStart || performance.now() - idleStart.monotonic < config.idleWaitMs) {
              return state("not-ready");
            }
            const result = await probeIdleSession(sessionRoot, transport).catch(() => "unavailable" as const);
            report = { ...report, probes: { ...report.probes, idle: result } };
            idleStart = result === "direct" ? { wall: Date.now(), monotonic: performance.now() } : null;
            break;
          }
          case "export": {
            const day = new Date().toISOString().slice(0, 10);
            const destination = await dialog.showSaveDialog(window, {
              defaultPath: `platzhirsch-erkundung-${day}.json`,
              filters: [{ name: texts.exploration.fileType, extensions: ["json"] }],
            });
            if (!destination.canceled && destination.filePath) {
              await saveReport(destination.filePath, { ...report, hosts: [...hosts.values()] });
              return state("saved");
            }
            return state();
          }
        }
        report = { ...report, hosts: [...hosts.values()] };
        await saveReport(reportPath, report);
        return state(result);
      } finally {
        busy = false;
      }
    } catch {
      return state("error");
    }
  });
  window.once("closed", () => ipcMain.removeHandler(config.channel));
}
