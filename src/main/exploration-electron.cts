import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  app, BrowserWindow, dialog, ipcMain, net, session, WebContentsView,
  type IncomingMessage, type IpcMainInvokeEvent, type Session,
} from "electron";
import { inspectionScript, inspectionWithObservationsScript, type Inspection, type InspectionWithObservations } from "../core/lpis/exploration-dom.js";
import { beginProjectionExport, endProjectionExport } from "../core/lpis/exploration-projection.js";
import { texts } from "../renderer/texte.js";
import type { ExplorationCommand, ExplorationPage, ExplorationReport, ExplorationState, PageObservations, PageResult, Probe, ProbeResult } from "../shared/exploration.js";
import { anonymizeHost, anonymizeLoginUrl, maskHostNumbers, observeAlert, observeProbe } from "./exploration-anonymizer.js";
import { canLoadLoginRequest, canNavigateLogin, chromeUserAgent, getSessionRoot, lpisEntry } from "./exploration-policy.js";
import { probeIdleSession, probeSession, runReadOnlyTour, type ReadResponse, type ReadTransport } from "./exploration-tour.js";

const config = {
  idleWaitMs: 35 * 60_000,
  requestTimeoutMs: 25_000,
  maxHtmlBytes: 2 * 1024 * 1024,
  partition: "persist:wu-erkundung",
  channel: "exploration:run",
  maxReportEntries: 256,
};

const emptyReport: ExplorationReport = { schemaVersion: 2, snapshots: [], pages: [], probes: {}, hosts: [], loginUrls: [], observations: [] };
type GuardEvent = { url: string; preventDefault(): void };
interface Checkpoint {
  readonly report: ExplorationReport;
  readonly loginAtMs?: number;
  readonly lastPathDigest?: string;
}

type StoredCheckpoint = Omit<Checkpoint, "report"> & { readonly report: Record<string, unknown> };
const pageKinds = ["plan", "course", "exam", "number-entry"] as const satisfies readonly ExplorationPage[];
const pageResults = ["captured", "not-found", "blocked", "unavailable"] as const satisfies readonly PageResult[];
const probeKinds = ["restart", "silent", "idle"] as const satisfies readonly Probe[];
const probeResults = ["direct", "silent", "manual-required", "expired", "unavailable"] as const satisfies readonly ProbeResult[];

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const array = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const allowed = <T,>(value: unknown, values: readonly T[]): value is T => values.some((entry) => entry === value);
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

async function loadCheckpoint(filename: string): Promise<StoredCheckpoint> {
  try {
    const stored = object(JSON.parse(await readFile(filename, "utf8")));
    const report = object(stored.report);
    if (report.schemaVersion === 2) {
      return {
        report,
        loginAtMs: nonnegative(stored.loginAtMs) ? stored.loginAtMs : undefined,
        lastPathDigest: typeof stored.lastPathDigest === "string" && /^[a-f\d]{64}$/.test(stored.lastPathDigest)
          ? stored.lastPathDigest : undefined,
      };
    }
    if (stored.schemaVersion === 1) return { report: stored };
    throw new Error("Invalid exploration report");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { report: {} };
    }
    throw error;
  }
}

async function sanitizeStoredReport(stored: Record<string, unknown>, inspect: ReadTransport["inspect"]): Promise<ExplorationReport> {
  const snapshots: ExplorationReport["snapshots"][number][] = [];
  const indices = new Map<number, number>();
  for (const [index, raw] of array(stored.snapshots).entries()) {
    const { page, html } = object(raw);
    if (!allowed(page, pageKinds) || typeof html !== "string") continue;
    const projected = await inspect(html);
    if (projected.html === null) continue;
    indices.set(index, snapshots.length);
    snapshots.push({ page, html: projected.html });
  }
  const pages = array(stored.pages).flatMap((raw) => {
    const { page, result } = object(raw);
    return allowed(page, pageKinds) && allowed(result, pageResults) ? [{ page, result }] : [];
  });
  const hosts = array(stored.hosts).flatMap((raw) => {
    const { host, allowed: permit } = object(raw);
    return typeof host === "string" && typeof permit === "boolean" ? [{ host, allowed: permit }] : [];
  });
  const probes: Partial<Record<Probe, ExplorationReport["probes"][Probe]>> = {};
  const observations: PageObservations[] = [];
  if (stored.schemaVersion === 2) {
    const savedProbes = object(stored.probes);
    for (const probe of probeKinds) {
      const { result, minutesSinceLogin, durationMs, sessionPathChanged } = object(savedProbes[probe]);
      if (allowed(result, probeResults) && nonnegative(minutesSinceLogin) && nonnegative(durationMs) && typeof sessionPathChanged === "boolean") {
        probes[probe] = { result, minutesSinceLogin, durationMs, sessionPathChanged };
      }
    }
    for (const raw of array(stored.observations)) {
      const entry = object(raw);
      const snapshotIndex = typeof entry.snapshotIndex === "number" ? indices.get(entry.snapshotIndex) : undefined;
      if (snapshotIndex === undefined) continue;
      const alerts: PageObservations["alerts"][number][] = [];
      for (const alert of array(entry.alerts)) {
        const { category, ruleId } = object(alert);
        if (category === "WAITLISTED" && ruleId === "alert-waitlist") {
          alerts.push({ category, ruleId });
        }
        if (category === "UNCLEAR" && ruleId === "alert-insufficient-evidence") {
          alerts.push({ category, ruleId });
        }
      }
      const actionCells = array(entry.actionCells).filter(Array.isArray).map((cell: readonly unknown[]) => cell.flatMap((rawToken) => {
        const { token, element } = object(rawToken);
        return allowed(token, ["abmeld", "austrag", "wldel"] as const) && allowed(element, ["text", "span"] as const) ? [{ token, element }] : [];
      }));
      observations.push({ snapshotIndex, alerts, actionCells });
    }
  }
  const loginUrls = stored.schemaVersion === 2 ? array(stored.loginUrls).filter((value): value is string => typeof value === "string") : [];
  return { schemaVersion: 2, snapshots, pages, probes, hosts, loginUrls, observations };
}

async function saveJson(filename: string, value: ExplorationReport | Checkpoint): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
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
  const loaded = loadCheckpoint(reportPath);
  let report = emptyReport;
  let loginAtMs: number | undefined;
  let lastPathDigest: string | undefined;
  let pendingRead: string | undefined;
  let loginContentsId: number | undefined;
  let sessionRoot: string | undefined;
  let idleStart: number | null = null;
  let busy = false;
  let canProbeRestart = false;
  let invalidReport = false;
  const hosts = new Map<string, ExplorationReport["hosts"][number]>();
  const loginUrls = new Set<string>();
  const unmappedHostLabels = new Map<string, number>();
  let projectedIds = new Map<string, string>();

  const pathDigest = (root: string) => createHash("sha256").update(new URL(root).pathname).digest("hex");

  function recordLoginUrl(value: string): void {
    const sanitized = anonymizeLoginUrl(value);
    if (sanitized && loginUrls.size < config.maxReportEntries) loginUrls.add(sanitized);
  }

  function rememberHost(hostname: string, allowed: boolean): void {
    const host = anonymizeHost(hostname);
    if (hosts.size < config.maxReportEntries) {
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
    const loginRequest = loginContentsId !== undefined && details.webContentsId === loginContentsId;
    const login = loginRequest && canLoadLoginRequest(details.url, details.method, details.resourceType);
    recordHost(details.url, read || login);
    if (loginRequest && (details.resourceType === "mainFrame" || details.resourceType === "subFrame")) {
      recordLoginUrl(details.url);
    }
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

  async function withProjectionExport<T>(work: () => Promise<T>): Promise<T> {
    await window.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: beginProjectionExport }]);
    try {
      return await work();
    } finally {
      const entries: readonly (readonly [string, string])[] | undefined =
        await window.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: endProjectionExport }]);
      projectedIds = new Map(Array.isArray(entries) ? entries : []);
    }
  }

  const ready = loaded.then(async (checkpoint) => {
    const sanitize = () => sanitizeStoredReport(checkpoint.report, transport.inspect);
    const stored = array(checkpoint.report.snapshots).length ? await withProjectionExport(sanitize) : await sanitize();
    for (const { host, allowed } of stored.hosts) {
      rememberHost(host, allowed);
    }
    for (const url of stored.loginUrls) recordLoginUrl(url);
    loginAtMs = checkpoint.loginAtMs;
    lastPathDigest = checkpoint.lastPathDigest;
    report = stored;
    report = reportForExport();
    canProbeRestart = loginAtMs !== undefined;
    if (Object.hasOwn(checkpoint.report, "schemaVersion") && JSON.stringify(checkpoint.report) !== JSON.stringify(report)) {
      await saveJson(reportPath, { report, loginAtMs, lastPathDigest });
    }
  }).catch(() => { invalidReport = true; });

  function reportForExport(): ExplorationReport {
    const mask = maskHostNumbers(projectedIds, unmappedHostLabels);
    const safeHosts = [...hosts.values()].map(({ host, allowed }) => ({ host: anonymizeHost(host, mask), allowed }));
    const safeUrls = [...loginUrls].flatMap((url) => anonymizeLoginUrl(url, mask) ?? []);
    return {
      schemaVersion: 2, snapshots: report.snapshots, pages: report.pages, probes: report.probes,
      observations: report.observations, hosts: safeHosts, loginUrls: safeUrls,
    };
  }

  async function collectTour(root: string, names: readonly string[]): Promise<void> {
    const observations: PageObservations[] = [];
    const tour = await withProjectionExport(() => runReadOnlyTour(root, names, {
      ...transport,
      async inspect(html) {
        const inspection: InspectionWithObservations = await window.webContents.executeJavaScriptInIsolatedWorld(
          1001, [{ code: inspectionWithObservationsScript(html) }],
        );
        if (inspection.html) {
          observations.push({
            snapshotIndex: observations.length,
            alerts: inspection.alerts.map(observeAlert),
            actionCells: inspection.actionCells,
          });
        }
        return inspection;
      },
    }));
    report = { ...report, ...tour, probes: {}, observations: tour.snapshots.length ? observations : [] };
  }

  function recordProbe(probe: Probe, result: ProbeResult, start: number, root?: string): void {
    if (loginAtMs === undefined) return;
    const digest = root === undefined ? undefined : pathDigest(root);
    const observation = observeProbe(result, loginAtMs, performance.timeOrigin + start, performance.now() - start, lastPathDigest, digest);
    lastPathDigest = digest ?? lastPathDigest;
    report = { ...report, probes: { ...report.probes, [probe]: observation } };
  }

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
          recordLoginUrl(event.url);
          event.preventDefault();
        }
      };
      contents.setWindowOpenHandler(({ url }: { url: string }) => {
        recordHost(url, false);
        recordLoginUrl(url);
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
      canProbeRestart, canProbeSilent: loginAtMs !== undefined,
      idleRemainingMs: idleStart === null ? null : Math.max(0, config.idleWaitMs - (performance.now() - idleStart)), result,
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
              loginAtMs = performance.timeOrigin + performance.now();
              lastPathDigest = pathDigest(sessionRoot);
              await collectTour(sessionRoot, command.names);
              canProbeRestart = false;
              idleStart = performance.now();
            } else {
              idleStart = null;
              result = "login-closed";
            }
            break;
          }
          case "restart":
          case "silent": {
            if (loginAtMs === undefined || (command.action === "restart" && !canProbeRestart)) {
              return state("not-ready");
            }
            const start = performance.now();
            const probe = await probeSession({
              ...transport,
              async request(request) {
                recordLoginUrl(request.url);
                const response = await transport.request(request);
                if (response.location) {
                  const redirect = URL.parse(response.location, request.url);
                  if (redirect) recordLoginUrl(redirect.href);
                }
                return response;
              },
            }).catch(() => ({ result: "unavailable" as const, root: undefined }));
            sessionRoot = probe.root;
            idleStart = sessionRoot ? performance.now() : null;
            recordProbe(command.action, probe.result, start, sessionRoot);
            break;
          }
          case "idle": {
            const start = performance.now();
            if (!sessionRoot || idleStart === null || start - idleStart < config.idleWaitMs) {
              return state("not-ready");
            }
            const idleResult = await probeIdleSession(sessionRoot, transport).catch(() => "unavailable" as const);
            recordProbe("idle", idleResult, start, idleResult === "direct" ? sessionRoot : undefined);
            idleStart = idleResult === "direct" ? performance.now() : null;
            break;
          }
          case "export": {
            const day = new Date().toISOString().slice(0, 10);
            const destination = await dialog.showSaveDialog(window, {
              defaultPath: `platzhirsch-erkundung-${day}.json`,
              filters: [{ name: texts.exploration.fileType, extensions: ["json"] }],
            });
            if (!destination.canceled && destination.filePath) {
              await saveJson(destination.filePath, reportForExport());
              return state("saved");
            }
            return state();
          }
        }
        report = reportForExport();
        await saveJson(reportPath, { report, loginAtMs, lastPathDigest });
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
