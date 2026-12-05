import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  app, BrowserWindow, dialog, ipcMain, net, session, WebContentsView,
  type IncomingMessage, type IpcMainInvokeEvent, type Session,
} from "electron";
import { structureScript, type CollectedPage } from "../core/lpis/exploration-structure.js";
import { texts } from "../renderer/texte.js";
import type { ExplorationCommand, ExplorationState, Probe, ProbeResult } from "../shared/exploration.js";
import {
  emptyExport, limits, parseExport, saturate, type BlockedRequest, type ExplorationExportV3, type HostClass,
} from "../shared/exploration-schema.js";
import { blockedDiagnosis, hostClass, observeProbe } from "./exploration-anonymizer.js";
import {
  canLoadLoginRequest, canNavigateLogin, chromeUserAgent, isOidcErrorReturn, isOidcReturn, isReadableLpisUrl, lpisEntry,
  loginLandingRoot,
} from "./exploration-policy.js";
import { probeIdleSession, probeSession, runReadOnlyTour, type ReadResponse, type ReadTransport } from "./exploration-tour.js";

const config = {
  idleWaitMs: 35 * 60_000,
  /** Ruhe-Zeitlimit im Login-Fenster (OR-ERK1 §3, D-135): ohne neuen Hauptschritt danach sichtbarer Hinweis, kein Schließen. */
  loginIdleMs: 180_000,
  requestTimeoutMs: 25_000,
  maxHtmlBytes: 2 * 1024 * 1024,
  partition: "persist:wu-erkundung",
  channel: "exploration:run",
};

type GuardEvent = { url: string; isMainFrame?: boolean; preventDefault(): void };
interface Checkpoint {
  readonly report: ExplorationExportV3;
  readonly loginAtMs?: number;
  readonly lastPathDigest?: string;
}
interface LoadedCheckpoint extends Partial<Checkpoint> {
  /** F6: alter (v1/v2) oder ungültiger Zwischenstand, verworfen und gelöscht. */
  readonly discarded: boolean;
}

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Fehler des Schemas vor dem Schreiben (A2): Es wird nichts geschrieben, der Schritt meldet „fehlgeschlagen“ (L5). */
class ExportRejected extends Error {}

/**
 * Lädt nur einen gültigen Zwischenstand v3. Alles andere (v1/v2 mit HTML, beschädigt, fremde Felder) wird nicht gelesen
 * oder umgerechnet, sondern sofort gelöscht (F6), weil es Seiten-HTML mit Personenbezug enthalten kann.
 */
async function loadCheckpoint(filename: string): Promise<LoadedCheckpoint> {
  let raw: string;
  try {
    raw = await readFile(filename, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { discarded: false };
    throw error;
  }
  let stored: Record<string, unknown> = {};
  try {
    stored = object(JSON.parse(raw));
  } catch {
    // Beschädigt: wie ein alter Stand verwerfen.
  }
  const report = parseExport(stored.report);
  if (!report.ok) {
    await rm(filename, { force: true });
    return { discarded: true };
  }
  return {
    discarded: false,
    report: report.value,
    loginAtMs: nonnegative(stored.loginAtMs) ? stored.loginAtMs : undefined,
    lastPathDigest: typeof stored.lastPathDigest === "string" && /^[a-f\d]{64}$/.test(stored.lastPathDigest)
      ? stored.lastPathDigest : undefined,
  };
}

/** Schreibt Export oder Zwischenstand nur nach erfolgreicher Prüfung und nur die geprüfte Kopie (A2). */
export async function saveJson(filename: string, value: ExplorationExportV3 | Checkpoint): Promise<void> {
  const report = parseExport("schemaVersion" in value ? value : value.report);
  if (!report.ok) throw new ExportRejected();
  const content: ExplorationExportV3 | Checkpoint = "schemaVersion" in value
    ? report.value
    : { report: report.value, loginAtMs: value.loginAtMs, lastPathDigest: value.lastPathDigest };
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(content, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Prüft einen IPC-Befehl. Eine `names`-Nutzlast aus älteren Oberflächen wird sofort verworfen (F3), nie kopiert. */
export function commandFrom(value: unknown): ExplorationCommand | undefined {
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
      return { action: "login" };
  }
}

/** `readBody: false` (OR-ERK2 Grenze 6): nur Status und Location, der Inhalt wird nie gelesen. */
function get(browser: Session, url: string, readBody = true): Promise<ReadResponse> {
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
      if (status !== 200 || !htmlPage || !sessionPage || !readBody) {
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

const lpisOrigin = new URL(lpisEntry).origin;

/**
 * E1 (PR-08c): Host-Schranke im Lese-Zweig selbst, nicht nur beim Aufrufer. Gelesen werden darf nur der
 * LPIS-Ursprung oder ein Login-Ziel nach exploration-policy (canNavigateLogin); https, ohne Port und Zugangsdaten.
 */
export function canReadHost(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return false;
  // GP7 F3 (fail closed): auf dem LPIS-Ursprung nur ohne Query oder mit einer Ansichts-Query nach readOnlyUrl.
  return url.origin === lpisOrigin ? isReadableLpisUrl(value) : canNavigateLogin(value);
}

interface RequestDetails {
  readonly url: string;
  readonly method: string;
  readonly webContentsId?: number;
}

/**
 * Lese-Transport und die Entscheidung des Netzfilters für seinen Zweig. Eine Anfrage gilt nur als Lesezugriff, wenn
 * genau sie gerade vom Transport kommt (GET, ohne Fenster) und ihr Host die Schranke besteht. Sonst bricht der
 * Filter sie ab, `get` scheitert und der Aufrufer meldet den Schritt als fehlgeschlagen (L5).
 */
/** OR-ERK2: Rückleitung oder Fehlerantwort als Location einer Keycloak-Antwort (nur dann entscheidet die Probe). */
function isKeycloakReturn(from: string, target: string): boolean {
  return URL.parse(from)?.hostname === "bach-id.wu.ac.at" && (isOidcReturn(target) || isOidcErrorReturn(target));
}

/** Gemeldete verweigerte Weiterleitung: nur Auswahlwerte (GP7 F5), nie die Adresse. */
export type RefusedRedirect = Omit<BlockedRequest, "count">;

export function createReadTransport(
  browser: Session, window: Pick<BrowserWindow, "webContents">, refused: (blocked: RefusedRedirect) => void,
) {
  let pendingRead: string | undefined;
  let pendingOidc = false;
  const transport: ReadTransport = {
    async request({ url, oidcReturn }) {
      pendingRead = url;
      // OR-ERK2 Grenze 7: Kennzeichnung nur für genau diesen Request; sie lässt dann nur die Rückleitung zu.
      pendingOidc = oidcReturn === true;
      try {
        const reply = await get(browser, url, !pendingOidc);
        if (reply.location === undefined) return reply;
        // GP7 F5: Location nicht werfend auflösen; eine ungültige ergibt einen festen Fehler ohne Rohwert.
        const target = URL.parse(reply.location, url)?.href;
        if (!target) throw new Error("Exploration redirect invalid");
        // Eine OIDC-Location von Keycloak entscheidet die Probe (folgen oder manual-required); alles andere zählt hier.
        if (!canNavigateLogin(target) && !isKeycloakReturn(url, target)) {
          const diagnosis = blockedDiagnosis(target, "GET", "other");
          if (diagnosis) refused(diagnosis);
        }
        return { status: reply.status, location: target };
      } finally {
        pendingRead = undefined;
        pendingOidc = false;
      }
    },
    async collect(html) {
      // Fremd-HTML bleibt im inerten Template des lokalen App-Fensters; das Ergebnis prüft der Rundgang (A2).
      const result: CollectedPage = await window.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: structureScript(html) }]);
      return result;
    },
  };
  const isRead = (details: RequestDetails) =>
    pendingRead === details.url && details.method === "GET" && details.webContentsId === undefined &&
    // OR-ERK2 Grenze 7: gekennzeichnet nur genau die Rückleitung; ungekennzeichnet nie eine LPIS-Adresse mit OIDC-Query.
    (pendingOidc ? isOidcReturn(details.url) : canReadHost(details.url));
  return { transport, isRead };
}

export function attachExploration(window: BrowserWindow): void {
  const browser = session.fromPartition(config.partition);
  browser.setUserAgent(chromeUserAgent(browser.getUserAgent()));
  browser.setPermissionCheckHandler(() => false);
  browser.setPermissionRequestHandler((_contents: unknown, _permission: unknown, respond: (allow: boolean) => void) => respond(false));
  browser.on("will-download", (event: { preventDefault(): void }) => event.preventDefault());

  // F5 (LB-45b): Ein aktiver Testnetzriegel sperrt jede Verbindung zu LPIS. Er wird im nativen Fenstertitel von
  // Haupt- und Login-Fenster sichtbar angezeigt, damit ein vererbter Schalter nicht unbemerkt bleibt.
  const testNetwork = globalThis.__platzhirschTestnetz !== undefined;
  const marked = (title: string) => testNetwork ? `${title} · ${texts.exploration.testNetworkActive}` : title;
  if (testNetwork) {
    // Sonst ersetzt Electron den Fenstertitel beim Laden durch den Seitentitel (`document.title` bleibt unverändert).
    window.on("page-title-updated", (event: { preventDefault(): void }) => event.preventDefault());
    window.setTitle(marked(texts.title));
  }

  const reportPath = join(app.getPath("userData"), "erkundung-zwischenstand.json");
  const loaded = loadCheckpoint(reportPath);
  let report: ExplorationExportV3 = emptyExport;
  let discardedCheckpoint = false;
  let loginAtMs: number | undefined;
  let lastPathDigest: string | undefined;
  let loginContentsId: number | undefined;
  /** GP7 F2: nach `blocked-redirect` bis zum Schließen Endzustand: keine Hauptnavigation, keine Übernahme einer Landung. */
  let loginStopped = false;
  let sessionRoot: string | undefined;
  let idleStart: number | null = null;
  let busy = false;
  let canProbeRestart = false;
  let invalidReport = false;
  // Nur Hostklassen und Zähler, nie Hostnamen oder URLs (D-093).
  const network = new Map<string, { hostClass: HostClass; allowed: boolean; count: number }>();
  // OR-ERK1 §4: Login-Spur der Hauptschritte (erste 4, letzte 12), nur Hostklasse und erlaubt/gesperrt.
  type TrailStep = ExplorationExportV3["login"]["trail"][number];
  let loginSteps = 0;
  const trailHead: TrailStep[] = [];
  const trailTail: TrailStep[] = [];
  let loginTruncated = false;
  // Gesperrte Anfragen je Kombination aus Auswahlwerten, und wie der letzte Login endete.
  const blocked = new Map<string, BlockedRequest>();
  let blockedTruncated = false;
  let loginOutcome: ExplorationExportV3["login"]["outcome"];
  // Nur während ein Login-Fenster offen ist: meldet gesperrte bzw. erlaubte Hauptschritte an das Fenster (L5).
  let onMainStep: ((allowed: boolean) => void) | undefined;

  const pathDigest = (root: string) => createHash("sha256").update(new URL(root).pathname).digest("hex");

  /** Hauptschritt (Login-Fenster oder Probe) in die Spur; Hostname und Adresse werden nie gespeichert. */
  function recordMainStep(value: string, allowed: boolean): void {
    const hostname = URL.parse(value)?.hostname;
    if (!hostname) return;
    loginSteps = Math.min(loginSteps + 1, limits.count);
    const step = { hostClass: hostClass(hostname), allowed };
    if (trailHead.length < limits.trailHead) {
      trailHead.push(step);
      return;
    }
    trailTail.push(step);
    if (trailTail.length > limits.trailTail) {
      trailTail.shift();
      loginTruncated = true;
    }
  }

  function rememberHost(kind: HostClass, allowed: boolean, count = 1): void {
    const key = `${kind}:${allowed}`;
    const previous = network.get(key)?.count ?? 0;
    network.set(key, { hostClass: kind, allowed, count: Math.min(previous + count, limits.count) });
  }

  function rememberBlocked(entry: BlockedRequest): void {
    const { count, ...fields } = entry;
    const key = JSON.stringify(fields);
    const previous = blocked.get(key);
    if (!previous && blocked.size >= limits.blocked) {
      blockedTruncated = true;
      return;
    }
    blocked.set(key, { ...entry, count: Math.min((previous?.count ?? 0) + count, limits.count) });
  }

  /** Gesperrte Anfrage: Hostklasse wie bisher zählen, dazu die Diagnose ohne Inhalte (OR-ERK1 §4). */
  function recordBlocked(value: string, method: string, resourceType: string): void {
    recordHost(value, false);
    const diagnosis = blockedDiagnosis(value, method, resourceType);
    if (diagnosis) rememberBlocked({ ...diagnosis, count: 1 });
  }

  function recordHost(value: string, allowed: boolean): void {
    const hostname = URL.parse(value)?.hostname;
    if (hostname) {
      rememberHost(hostClass(hostname), allowed);
    }
  }

  const { transport, isRead } = createReadTransport(browser, window, (diagnosis) => {
    rememberHost(diagnosis.hostClass, false);
    rememberBlocked({ ...diagnosis, count: 1 });
  });

  browser.webRequest.onBeforeRequest((details: {
    url: string;
    method: string;
    webContentsId?: number;
    resourceType: string;
  }, decide: (result: { cancel: boolean }) => void) => {
    const read = isRead(details);
    const loginRequest = loginContentsId !== undefined && details.webContentsId === loginContentsId;
    const stoppedMain = loginStopped && details.resourceType === "mainFrame";
    const login = loginRequest && !stoppedMain && canLoadLoginRequest(details.url, details.method, details.resourceType);
    if (read || login) {
      recordHost(details.url, true);
    } else {
      recordBlocked(details.url, details.method, details.resourceType);
    }
    if (loginRequest && details.resourceType === "mainFrame") {
      recordMainStep(details.url, login);
      onMainStep?.(login);
    }
    decide({ cancel: !read && !login });
  });

  const ready = loaded.then((checkpoint) => {
    discardedCheckpoint = checkpoint.discarded;
    if (checkpoint.report) {
      report = checkpoint.report;
      for (const { hostClass: kind, allowed, count } of checkpoint.report.network) rememberHost(kind, allowed, count);
      const { steps, trail, truncated, outcome } = checkpoint.report.login;
      loginSteps = steps;
      trailHead.push(...trail.slice(0, limits.trailHead));
      trailTail.push(...trail.slice(limits.trailHead));
      loginTruncated = truncated;
      loginOutcome = outcome;
      for (const entry of checkpoint.report.blocked) rememberBlocked(entry);
      blockedTruncated = checkpoint.report.blockedTruncated;
    }
    loginAtMs = checkpoint.loginAtMs;
    lastPathDigest = checkpoint.lastPathDigest;
    canProbeRestart = loginAtMs !== undefined;
  }).catch(() => { invalidReport = true; });

  function reportForExport(): ExplorationExportV3 {
    return {
      schemaVersion: 4, pages: report.pages, structures: report.structures, rejectedStructures: report.rejectedStructures,
      probes: report.probes, network: [...network.values()],
      login: {
        steps: loginSteps, trail: [...trailHead, ...trailTail], truncated: loginTruncated,
        ...(loginOutcome ? { outcome: loginOutcome } : {}),
      },
      blocked: [...blocked.values()], blockedTruncated,
    };
  }

  async function collectTour(root: string): Promise<void> {
    const tour = await runReadOnlyTour(root, transport);
    report = { ...report, ...tour, probes: {} };
  }

  function recordProbe(probe: Probe, result: ProbeResult, start: number, root?: string): void {
    if (loginAtMs === undefined) return;
    const digest = root === undefined ? undefined : pathDigest(root);
    const measured = observeProbe(result, loginAtMs, performance.timeOrigin + start, performance.now() - start, lastPathDigest, digest);
    // F7: ganzzahlig und gesättigt (A1); Werte außerhalb des Bereichs werden nicht verworfen.
    const observation = {
      ...measured,
      minutesSinceLogin: saturate(measured.minutesSinceLogin, 0, limits.probeMinutes),
      durationS: saturate(measured.durationS, 0, limits.probeDurationS),
    };
    lastPathDigest = digest ?? lastPathDigest;
    report = { ...report, probes: { ...report.probes, [probe]: observation } };
  }

  function openLogin(): Promise<string | undefined> {
    return new Promise((resolve) => {
      const login = new BrowserWindow({
        parent: window, modal: true, width: 900, height: 720, title: marked(texts.exploration.loginTitle),
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      login.removeMenu();
      const view = new WebContentsView({
        webPreferences: { session: browser, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const contents = view.webContents;
      loginContentsId = contents.id;
      loginStopped = false;
      login.contentView.addChildView(view);
      function resize(): void {
        const [width, height] = login.getContentSize();
        view.setBounds({ x: 0, y: 0, width, height });
      }
      login.on("resize", resize);
      resize();

      // L5 (OR-ERK1 §3): gesperrte Hauptnavigation → sofort laut und angehalten; Ruhe-Zeitlimit → derselbe Hinweis.
      // Kein automatisches Schließen. Der Hinweis nennt nie eine Adresse (OIDC-Werte sind Geheimnisse).
      let halt: "blocked-redirect" | "idle-timeout" | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const warn = (kind: "blocked-redirect" | "idle-timeout") => {
        if (halt === "blocked-redirect" || halt === kind || login.isDestroyed()) return;
        halt = kind;
        loginStopped ||= kind === "blocked-redirect";
        login.setTitle(marked(`${texts.exploration.loginTitle} · ${texts.exploration.loginHalted}`));
        void dialog.showMessageBox(login, {
          type: "warning", title: texts.exploration.loginHalted,
          message: kind === "blocked-redirect" ? texts.exploration.loginBlocked : texts.exploration.loginIdle,
          buttons: [texts.exploration.loginHintOk],
        }).catch(() => undefined);
      };
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => warn("idle-timeout"), config.loginIdleMs);
      };
      onMainStep = (allowed) => {
        if (!allowed) {
          warn("blocked-redirect");
          return;
        }
        if (halt === "idle-timeout") halt = undefined;
        armIdle();
      };
      armIdle();

      const guard = (event: GuardEvent) => {
        const mainFrame = event.isMainFrame === true;
        if (!canNavigateLogin(event.url, mainFrame) || (mainFrame && loginStopped)) {
          // Methode ist bei Navigationsereignissen nicht bekannt → `other`.
          recordBlocked(event.url, "other", mainFrame ? "mainFrame" : "subFrame");
          event.preventDefault();
          if (mainFrame) {
            recordMainStep(event.url, false);
            onMainStep?.(false);
          }
        }
      };
      contents.setWindowOpenHandler(({ url }: { url: string }) => {
        recordBlocked(url, "other", "other");
        recordMainStep(url, false);
        onMainStep?.(false);
        return { action: "deny" };
      });
      contents.on("will-frame-navigate", guard);
      contents.on("will-redirect", guard);
      let root: string | undefined;
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        const host = URL.parse(url)?.hostname;
        if (host && canNavigateLogin(url, true) && !halt) {
          login.setTitle(marked(`${texts.exploration.loginTitle} · 🔒 ${host}`));
        }
        // OR-ERK1 §2: auch die Landung mit reiner OIDC-Query schließt; der Rundgang startet mit der sauberen Wurzel.
        root = status === 200 && !loginStopped ? loginLandingRoot(url) : undefined;
        if (root) {
          login.close();
        }
      });
      login.on("closed", () => {
        loginContentsId = undefined;
        onMainStep = undefined;
        clearTimeout(idleTimer);
        loginOutcome = loginStopped ? "blocked-redirect" : root ? "session" : halt ?? "closed-by-user";
        if (loginStopped) root = undefined;
        if (!contents.isDestroyed()) {
          contents.close();
        }
        resolve(root);
      });
      void contents.loadURL(lpisEntry).catch(() => {
        if (!login.isDestroyed()) {
          login.setTitle(marked(texts.exploration.loginFailed));
        }
      });
    });
  }

  function state(result?: ExplorationState["result"]): ExplorationState {
    return {
      pages: report.pages, probes: report.probes, hasReport: report.pages.length > 0 || network.size > 0,
      canProbeRestart, canProbeSilent: loginAtMs !== undefined,
      idleRemainingMs: idleStart === null ? null : Math.max(0, config.idleWaitMs - (performance.now() - idleStart)), result,
      ...(discardedCheckpoint ? { notice: "checkpoint-discarded" as const } : {}),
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
              await collectTour(sessionRoot);
              discardedCheckpoint = false;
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
                recordMainStep(request.url, true);
                const response = await transport.request(request);
                if (response.location) {
                  const redirect = URL.parse(response.location, request.url);
                  if (redirect) {
                    recordMainStep(redirect.href, canNavigateLogin(redirect.href) || (isKeycloakReturn(request.url, redirect.href) && isOidcReturn(redirect.href)));
                  }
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
