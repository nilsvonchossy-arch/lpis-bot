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
  emptyExport, limits, parseExport, parseExportV6, saturate, upgradeV4, upgradeV5, type BlockedRequest, type DroppedReason,
  type ExplorationExportV3, type FollowupShapeClass, type HostClass, type ReturnShapeClass,
} from "../shared/exploration-schema.js";
import { blockedDiagnosisV6, hostClass, observeProbe, type BlockedContext } from "./exploration-anonymizer.js";
import {
  canLoadLoginRequest, canNavigateLogin, chromeUserAgent, getSessionRoot, isLoginOidcError, isLpisReturnPath, isReturnRedirectSource, isOidcErrorReturn, isOidcReturn,
  isReadableLpisUrl, lpisEntry, loginLandingRoot, canLoadPostReturn, canNavigatePostReturn, isLpisPostReturnRedirect,
  postReturnRoot, returnSession,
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
type DidStartEvent = { url?: unknown; isMainFrame?: unknown; isSameDocument?: unknown } | undefined;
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
    // LB-ERK3: ein v4-Zwischenstand (Runde 2) bleibt lesbar und wird in v5 überführt.
    // LB-ERK4: v4 (über v5) und v5 werden in v6 überführt; nicht übernommene Sperren landen in `blockedDropped`.
    report: report.value.schemaVersion === 4 ? upgradeV5(upgradeV4(report.value))
      : report.value.schemaVersion === 5 ? upgradeV5(report.value) : report.value,
    loginAtMs: nonnegative(stored.loginAtMs) ? stored.loginAtMs : undefined,
    lastPathDigest: typeof stored.lastPathDigest === "string" && /^[a-f\d]{64}$/.test(stored.lastPathDigest)
      ? stored.lastPathDigest : undefined,
  };
}

/** Schreibt Export oder Zwischenstand nur nach erfolgreicher Prüfung und nur die geprüfte Kopie (A2). */
export async function saveJson(filename: string, value: ExplorationExportV3 | Checkpoint): Promise<void> {
  const report = parseExportV6("schemaVersion" in value ? value : value.report);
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
          const diagnosis = blockedDiagnosisV6(target, "GET", "other", { source: "filter", after: "none" });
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
  /** OR-ERK4 §2: Sperren ohne Diagnose-Eintrag je Hostklasse und Grund (Invariante mit `network`). */
  const blockedDropped = new Map<string, { hostClass: HostClass; reason: DroppedReason; count: number }>();
  let loginOutcome: ExplorationExportV3["login"]["outcome"];
  // OR-ERK3 §2/§3: Hostklasse des vorigen Hauptschritts im Login-Fenster und die zugelassenen Rückleitungen je Login.
  let previousMain: BlockedContext["after"] = "none";
  let loginReturns: { count: number; shapes: ReturnShapeClass[] } = { count: 0, shapes: [] };
  /** OR-ERK4 §1/§2: zugelassene LPIS-Weiterleitung nach der Rückleitung (höchstens eine je Login) und Art der Landung. */
  let loginFollowups: { count: number; shapes: FollowupShapeClass[] } = { count: 0, shapes: [] };
  let loginLanding: ExplorationExportV3["login"]["landing"] = "none";
  /**
   * OR-ERK4 §1 Bedingung 1: Request-ID der gezählten Rückleitung → deren Adresse. Nur eine Server-Weiterleitung genau
   * dieser Anfrage kann eine Weiterleitung nach der Rückleitung belegen; der Eintrag wird beim ersten Redirect verbraucht.
   */
  const countedReturns = new Map<number, string>();
  /** Belegte Weiterleitung nach der Rückleitung je Request-ID (Ziel und Rückleitung), vom Netzfilter einmal verbraucht. */
  const armedFollowups = new Map<number, { target: string; returnUrl: string }>();
  /** Segmente S1/S2 der letzten zugelassenen Rückleitung, nur für `sameSession` und nie im Export. */
  let lastReturnSession: readonly [string, string] | undefined;
  /** Ziel der zugelassenen Weiterleitung nach der Rückleitung (Landung mit Status 200). */
  let followedTarget: string | undefined;
  /**
   * Diagnose `after` des Guards (LB-ERK3-N1): Hostklasse der letzten Adresse der laufenden Hauptnavigation (Start über
   * `did-start-navigation`, jede zugelassene Weiterleitung über `will-redirect`). Keine Freigabewirkung (LB-ERK3-N2 F3).
   */
  let navChain: BlockedContext["after"] | undefined;
  /**
   * LB-ERK3-N2 F3: Herkunft an die Request-Identität gebunden. Chromium behält `details.id` über Weiterleitungen;
   * `onBeforeRedirect` belegt Ursprung (bach-id) und Ziel derselben Anfrage. Je Request-ID genau ein bestätigtes Ziel,
   * vom Netzfilter einmal verbraucht. `navChain` dient nur noch der Diagnose (`after`).
   */
  const armedReturns = new Map<number, string>();
  const armedTarget = (url: string) => [...armedReturns.values()].includes(url);
  /** Bedingungen 6 und 7: belegte Weiterleitung aus einem bach-id-Schritt auf genau dieses Ziel, höchstens zweimal. */
  const returnAllowed = (redirect: boolean, url: string) => redirect && armedTarget(url) && loginReturns.count < limits.loginReturns;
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

  function rememberDropped(kind: HostClass, reason: DroppedReason, count = 1): void {
    const key = `${kind}:${reason}`;
    const previous = blockedDropped.get(key)?.count ?? 0;
    blockedDropped.set(key, { hostClass: kind, reason, count: Math.min(previous + count, limits.count) });
  }

  function rememberBlocked(entry: BlockedRequest): void {
    const { count, ...fields } = entry;
    const key = JSON.stringify(fields);
    const previous = blocked.get(key);
    if (!previous && blocked.size >= limits.blocked) {
      blockedTruncated = true;
      // OR-ERK4 §2: die Sperre bleibt sichtbar (Invariante mit `network`).
      rememberDropped(entry.hostClass, "limit", count);
      return;
    }
    blocked.set(key, { ...entry, count: Math.min((previous?.count ?? 0) + count, limits.count) });
  }

  /** Gesperrte Anfrage: Hostklasse wie bisher zählen, dazu die Diagnose ohne Inhalte (OR-ERK1 §4, OR-ERK3 §3). */
  function recordBlocked(value: string, method: string, resourceType: string, context: BlockedContext): void {
    recordHost(value, false);
    const diagnosis = blockedDiagnosisV6(value, method, resourceType, { ...context, session: lastReturnSession });
    if (diagnosis) {
      rememberBlocked({ ...diagnosis, count: 1 });
      return;
    }
    // OR-ERK4 §2: gezählt, aber ohne Diagnose → als Lücke mit Grund `invalid` (heute gleiche Hostnamen-Regel wie oben).
    const hostname = URL.parse(value)?.hostname;
    if (hostname) rememberDropped(hostClass(hostname), "invalid");
  }

  /** Hauptschritt des Login-Fensters: Spur und Hostklasse für `after` bzw. Bedingung 6 (OR-ERK3 §2). */
  function recordLoginStep(value: string, allowed: boolean): void {
    recordMainStep(value, allowed);
    const hostname = URL.parse(value)?.hostname;
    previousMain = hostname ? hostClass(hostname) : "none";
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

  // LB-ERK3-N2 F3: belegte Hauptrahmen-Weiterleitung im Login-Fenster – Ursprung bach-id, Ziel nach §2 Bedingungen 1–4.
  browser.webRequest.onBeforeRedirect((details: {
    id: number; url: string; redirectURL: string; resourceType: string; webContentsId?: number;
  }) => {
    if (loginContentsId === undefined || details.webContentsId !== loginContentsId || details.resourceType !== "mainFrame") return;
    if (isReturnRedirectSource(details.url) && isLpisReturnPath(details.redirectURL) !== undefined) {
      armedReturns.set(details.id, details.redirectURL);
    } else {
      armedReturns.delete(details.id);
    }
    // OR-ERK4 §1 Bedingung 1: Server-Weiterleitung genau der Anfrage, die als Rückleitung zugelassen und gezählt wurde,
    // von genau deren Adresse; nur Bedingungen 2–5 erfüllende Ziele werden belegt. Je Rückleitung höchstens ein Redirect.
    const returnUrl = countedReturns.get(details.id);
    countedReturns.delete(details.id);
    if (returnUrl !== undefined && details.url === returnUrl && isLpisPostReturnRedirect(returnUrl, details.redirectURL) !== undefined) {
      armedFollowups.set(details.id, { target: details.redirectURL, returnUrl });
    } else {
      armedFollowups.delete(details.id);
    }
  });

  browser.webRequest.onBeforeRequest((details: {
    id?: number;
    url: string;
    method: string;
    webContentsId?: number;
    resourceType: string;
  }, decide: (result: { cancel: boolean }) => void) => {
    const read = isRead(details);
    const loginRequest = loginContentsId !== undefined && details.webContentsId === loginContentsId;
    const mainFrame = details.resourceType === "mainFrame";
    const stoppedMain = loginStopped && mainFrame;
    const base = loginRequest && !stoppedMain && canLoadLoginRequest(details.url, details.method, details.resourceType);
    // OR-ERK3 §2 Bedingungen 5–8: Rückleitung auf /kdcs/ nur im Hauptrahmen des Login-Fensters, als GET, direkt nach
    // bach-id, höchstens zweimal; gezählt wird nur, was erst durch diese Regel zugelassen wird.
    // LB-ERK3-N2 F3: nur dieselbe Anfrage (Request-ID), deren Weiterleitung von bach-id genau auf diese Adresse belegt
    // ist, genau einmal.
    const armed = details.id !== undefined ? armedReturns.get(details.id) : undefined;
    const viaReturn = !base && loginRequest && !stoppedMain && armed === details.url &&
      loginReturns.count < limits.loginReturns && canLoadLoginRequest(details.url, details.method, details.resourceType, true);
    // OR-ERK4 §1 Bedingungen 1, 6–8: dieselbe Anfrage (ID) mit belegtem Ziel, GET-Hauptrahmen des Login-Fensters, einmal.
    const followup = details.id !== undefined ? armedFollowups.get(details.id) : undefined;
    const viaFollowup = !base && !viaReturn && loginRequest && !stoppedMain && followup !== undefined &&
      followup.target === details.url && loginFollowups.count < limits.loginFollowups &&
      canLoadPostReturn(followup.returnUrl, details.url, details.method, details.resourceType);
    if (loginRequest && mainFrame && details.id !== undefined) {
      armedReturns.delete(details.id);
      armedFollowups.delete(details.id);
    }
    const login = base || viaReturn || viaFollowup;
    if (viaReturn) {
      const shape = isLpisReturnPath(details.url);
      if (shape) loginReturns = { count: loginReturns.count + 1, shapes: [...loginReturns.shapes, shape] };
      if (details.id !== undefined) countedReturns.set(details.id, details.url);
      lastReturnSession = returnSession(details.url);
    }
    if (viaFollowup && followup) {
      const shape = isLpisPostReturnRedirect(followup.returnUrl, details.url);
      if (shape) loginFollowups = { count: loginFollowups.count + 1, shapes: [...loginFollowups.shapes, shape] };
      followedTarget = details.url;
    }
    if (read || login) {
      recordHost(details.url, true);
    } else {
      recordBlocked(details.url, details.method, details.resourceType, { source: "filter", after: loginRequest ? previousMain : "none" });
    }
    if (loginRequest && mainFrame) {
      recordLoginStep(details.url, login);
      onMainStep?.(login);
    }
    decide({ cancel: !read && !login });
  });

  const ready = loaded.then((checkpoint) => {
    discardedCheckpoint = checkpoint.discarded;
    if (checkpoint.report) {
      report = checkpoint.report;
      for (const { hostClass: kind, allowed, count } of checkpoint.report.network) rememberHost(kind, allowed, count);
      const { steps, trail, truncated, outcome, returns } = checkpoint.report.login;
      loginReturns = { count: returns.count, shapes: [...returns.shapes] };
      loginSteps = steps;
      trailHead.push(...trail.slice(0, limits.trailHead));
      trailTail.push(...trail.slice(limits.trailHead));
      loginTruncated = truncated;
      loginOutcome = outcome;
      for (const entry of checkpoint.report.blocked) rememberBlocked(entry);
      blockedTruncated = checkpoint.report.blockedTruncated;
      for (const { hostClass: kind, reason, count } of checkpoint.report.blockedDropped) rememberDropped(kind, reason, count);
      loginFollowups = { count: checkpoint.report.login.followups.count, shapes: [...checkpoint.report.login.followups.shapes] };
      loginLanding = checkpoint.report.login.landing;
    }
    loginAtMs = checkpoint.loginAtMs;
    lastPathDigest = checkpoint.lastPathDigest;
    canProbeRestart = loginAtMs !== undefined;
  }).catch(() => { invalidReport = true; });

  function reportForExport(): ExplorationExportV3 {
    return {
      schemaVersion: 6, pages: report.pages, structures: report.structures, rejectedStructures: report.rejectedStructures,
      probes: report.probes, network: [...network.values()],
      login: {
        steps: loginSteps, trail: [...trailHead, ...trailTail], truncated: loginTruncated,
        ...(loginOutcome ? { outcome: loginOutcome } : {}),
        returns: { count: loginReturns.count, shapes: [...loginReturns.shapes] },
        followups: { count: loginFollowups.count, shapes: [...loginFollowups.shapes] },
        landing: loginLanding,
      },
      blocked: [...blocked.values()], blockedTruncated, blockedDropped: [...blockedDropped.values()],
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

  /** OR-ERK3 §2 Landung: Die Wurzel des letzten Logins stammt aus einer Rückleitung außerhalb des Session-Musters. */
  let landedViaReturn = false;

  function openLogin(): Promise<string | undefined> {
    return new Promise((resolve) => {
      previousMain = "none";
      navChain = undefined;
      armedReturns.clear();
      loginReturns = { count: 0, shapes: [] };
      landedViaReturn = false;
      countedReturns.clear();
      armedFollowups.clear();
      loginFollowups = { count: 0, shapes: [] };
      loginLanding = "none";
      lastReturnSession = undefined;
      followedTarget = undefined;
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
      let halt: "blocked-redirect" | "idle-timeout" | "oidc-error" | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      /** OR-ERK3 §2 Bedingung 9: eine geladene OIDC-Fehlerantwort endet laut als `oidc-error`. */
      let oidcError = false;
      const messages = {
        "blocked-redirect": texts.exploration.loginBlocked,
        "idle-timeout": texts.exploration.loginIdle,
        "oidc-error": texts.exploration.loginOidcError,
      } as const;
      const warn = (kind: "blocked-redirect" | "idle-timeout" | "oidc-error") => {
        if (halt === "blocked-redirect" || halt === kind || login.isDestroyed()) return;
        halt = kind;
        loginStopped ||= kind === "blocked-redirect";
        login.setTitle(marked(`${texts.exploration.loginTitle} · ${texts.exploration.loginHalted}`));
        void dialog.showMessageBox(login, {
          type: "warning", title: texts.exploration.loginHalted,
          message: messages[kind],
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

      const guard = (redirect: boolean) => (event: GuardEvent) => {
        const mainFrame = event.isMainFrame === true;
        // `will-frame-navigate` beginnt eine Navigation (keine Herkunft), `will-redirect` setzt die laufende fort.
        const source = redirect && mainFrame ? navChain ?? previousMain : previousMain;
        const base = canNavigateLogin(event.url, mainFrame);
        const viaReturn = !base && canNavigateLogin(event.url, mainFrame, returnAllowed(redirect && mainFrame, event.url));
        // OR-ERK4 §1: Weiterleitung nach der Rückleitung nur als belegter Server-Redirect (Bedingung 1, 6, 8).
        const followup = [...armedFollowups.values()].find(({ target }) => target === event.url);
        const viaFollowup = !base && !viaReturn && redirect && followup !== undefined &&
          loginFollowups.count < limits.loginFollowups && canNavigatePostReturn(followup.returnUrl, event.url, mainFrame);
        if ((!base && !viaReturn && !viaFollowup) || (mainFrame && loginStopped)) {
          // OR-ERK3 §3 (E13): Die Methode ist bei Navigationsereignissen nicht bekannt → `unknown`, Quelle `guard`.
          recordBlocked(event.url, "unknown", mainFrame ? "mainFrame" : "subFrame", { source: "guard", after: source });
          event.preventDefault();
          if (mainFrame) {
            if (redirect) navChain = undefined;
            recordLoginStep(event.url, false);
            onMainStep?.(false);
          }
          return;
        }
        if (mainFrame && redirect) {
          const hostname = URL.parse(event.url)?.hostname;
          navChain = hostname ? hostClass(hostname) : "none";
        }
      };
      contents.setWindowOpenHandler(({ url }: { url: string }) => {
        recordBlocked(url, "unknown", "other", { source: "window-open", after: previousMain });
        recordLoginStep(url, false);
        onMainStep?.(false);
        return { action: "deny" };
      });
      contents.on("will-frame-navigate", guard(false));
      contents.on("will-redirect", guard(true));
      // LB-ERK3-N1 F3: jede neue Hauptnavigation (auch vom Browser ausgelöst) beginnt eine eigene Kette ohne Erbe.
      contents.on("did-start-navigation", (event: DidStartEvent, legacyUrl?: string, legacyInPlace?: boolean, legacyMain?: boolean) => {
        const url = typeof event?.url === "string" ? event.url : legacyUrl;
        const mainFrame = typeof event?.isMainFrame === "boolean" ? event.isMainFrame : legacyMain === true;
        const sameDocument = typeof event?.isSameDocument === "boolean" ? event.isSameDocument : legacyInPlace === true;
        if (!mainFrame || sameDocument || !url) return;
        const hostname = URL.parse(url)?.hostname;
        navChain = hostname ? hostClass(hostname) : "none";
      });
      let root: string | undefined;
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        const host = URL.parse(url)?.hostname;
        if (host && canNavigateLogin(url, true) && !halt) {
          login.setTitle(marked(`${texts.exploration.loginTitle} · 🔒 ${host}`));
        }
        // OR-ERK1 §2: auch die Landung mit reiner OIDC-Query schließt; der Rundgang startet mit der sauberen Wurzel.
        const landing = status === 200 && !loginStopped ? loginLandingRoot(url) : undefined;
        // OR-ERK4 §1 Landung: das Ziel der zugelassenen Weiterleitung lädt mit 200 → Wurzel `/kdcs/S1/S2/` ohne Query.
        const postReturn = !landing && status === 200 && !loginStopped && followedTarget !== undefined && url === followedTarget
          ? postReturnRoot(url) : undefined;
        root = landing ?? postReturn;
        if (root) {
          // OR-ERK3 §2: Wurzel aus einer Rückleitung außerhalb des Session-Musters (ohne Schrägstrich, ein Segment mehr).
          landedViaReturn = postReturn !== undefined || getSessionRoot(url.split("?")[0] ?? "") === undefined;
          loginLanding = postReturn !== undefined ? "post-return" : "session";
          login.close();
          return;
        }
        // OR-ERK3 §2 Bedingung 9 (E10): geladene OIDC-Fehlerantwort → laut, Ergebnis `oidc-error`; nie die Adresse.
        if (status === 200 && !loginStopped && isLoginOidcError(url)) {
          oidcError = true;
          warn("oidc-error");
        }
      });
      login.on("closed", () => {
        loginContentsId = undefined;
        onMainStep = undefined;
        // GP21 (gering): offene Bestätigungen mit OIDC-Werten nicht bis zum nächsten Login aufheben.
        armedReturns.clear();
        countedReturns.clear();
        armedFollowups.clear();
        clearTimeout(idleTimer);
        loginOutcome = loginStopped ? "blocked-redirect" : root ? "session" : oidcError ? "oidc-error" : halt ?? "closed-by-user";
        if (loginStopped) {
          root = undefined;
          loginLanding = "none";
        }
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
            if (sessionRoot && landedViaReturn && getSessionRoot(sessionRoot) === undefined) {
              // OR-ERK3 §2 Landung: Wurzel taugt nicht für den strengen Rundgang → laut `session-root-failed`, kein Lesen.
              loginOutcome = "session-root-failed";
              sessionRoot = undefined;
              idleStart = null;
              result = "error";
              break;
            }
            if (sessionRoot) {
              loginAtMs = performance.timeOrigin + performance.now();
              lastPathDigest = pathDigest(sessionRoot);
              try {
                await collectTour(sessionRoot);
              } catch (error) {
                if (!landedViaReturn) throw error;
                loginOutcome = "session-root-failed";
              }
              if (landedViaReturn && report.pages[0]?.result !== "captured") {
                // Die frisch geladene Wurzel lieferte keinen Studienplan → Rundgang endet laut.
                loginOutcome = "session-root-failed";
                result = "error";
              }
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
