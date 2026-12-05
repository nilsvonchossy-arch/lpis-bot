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
  type ExplorationExportV3, type FollowupShapeClass, type ReadsExport, type HostClass, type ReturnShapeClass,
} from "../shared/exploration-schema.js";
import { blockedDiagnosisV6, hostClass, observeProbe, type BlockedContext } from "./exploration-anonymizer.js";
import {
  canLoadLoginRequest, canNavigateLogin, chromeUserAgent, getSessionRoot, isLoginOidcError, isLpisReturnPath, isOidcErrorReturn, isOidcReturn,
  isReadableLpisUrl, lpisEntry, canLoadLoginChain, canNavigateLoginChain, isLpisChainTarget, isLpisLoginChain, loginChainRoot,
  resolveLoginLocation, isLpisSessionRead, hasOidcQuery,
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

function locationHeaderValues(headers: Record<string, string[]> | undefined): string[] {
  return Object.entries(headers ?? {}).flatMap(([name, values]) => name.toLowerCase() === "location" ? values : []);
}

/** `readBody: false` (OR-ERK2 Grenze 6): nur Status und Location, der Inhalt wird nie gelesen. */
/**
 * LB-ERK6-N2 (GP28 F4): Kopfzeile mit dem Einmal-Wert der eigenen Lese-Anfrage. Sie dient nur der Zuordnung im
 * Netzfilter (`onBeforeSendHeaders`) und wird dort vor dem Senden immer entfernt; sie erreicht LPIS nie.
 */
export const readNonceHeader = "x-platzhirsch-lesen";

/** LB-ERK6-N3: höchstens so viele gleichzeitig offene vorläufige Anfragen; darüber wird die neue abgebrochen. */
export const maxProvisional = 256;

/**
 * LB-ERK7: Typen, unter denen Chromium den eigenen Lese-Transport melden darf. Nie die Typen, die der Fensterzweig selbst
 * zulässt (stylesheet, image, font) oder die Navigationen sind (mainFrame, subFrame), nie Skripte oder WebSockets.
 */
const nonTransportTypes = new Set(["mainFrame", "subFrame", "stylesheet", "image", "font", "script", "webSocket"]);
const transportTypes = (resourceType: string) => !nonTransportTypes.has(resourceType);

function get(browser: Session, url: string, readBody = true, nonce?: string): Promise<ReadResponse> {
  const request = net.request({
    url, session: browser, credentials: "include", method: "GET", redirect: "manual", cache: "no-store",
  });
  request.setHeader("User-Agent", browser.getUserAgent());
  if (nonce !== undefined) request.setHeader(readNonceHeader, nonce);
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
    request.once("redirect", (status, _method, _redirectUrl, headers) => {
      // Chromium liefert redirectUrl bereits normalisiert. Für die Freigabe zählt der einzelne Location-Header.
      const locations = locationHeaderValues(headers);
      resolve({ status, location: locations.length === 1 ? locations[0] : undefined });
    });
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
  /** Fehlt er (Testaufrufe), gilt `other` wie bei `net.request`. */
  readonly resourceType?: string;
}

/** LB-ERK6-N1 F4: Zähler je Lauf zu eigenen Lesezugriffen, nur Anzahlen (keine Pfade, keine Werte). */
export interface ReadStats {
  /** zugelassene eigene Lese-GETs unter der bestätigten Wurzel */
  transport: number;
  /** davon mit Fensterzuordnung durch Chromium (`webContentsId` gesetzt): belegt Ursache 1 aus Runde 5 */
  transportContents: number;
  /** LB-ERK7: davon mit einem Ressourcentyp, der nicht wörtlich `other` war (belegt die Ursache aus Runde 6) */
  transportNotOther: number;
  /** Anfragen mit gleicher Adresse ohne gültigen Einmal-Wert (Fenster oder Fälschung), vor dem Senden abgebrochen */
  window: number;
  /** LB-ERK6-N3: wegen vollem Bestand vorläufiger Einträge sofort abgebrochen (fail-closed) */
  overflow: number;
  /** abgewiesene eigene Lesezugriffe, getrennt nach Fensterzuordnung durch Chromium (`webContentsId` gesetzt ja/nein) */
  refusedContents: number;
  refusedNoContents: number;
  /** eigener Lesezugriff gescheitert, ohne dass der Filter ihn als eigene Anfrage gesehen hat (andere Adresse/Typ) */
  unseen: number;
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
  /** LB-ERK6 (D-241): bestätigte Wurzel des laufenden Rundgangs; nur dann gelten Lese-GETs unter ihr. */
  sessionRoot: () => string | undefined = () => undefined,
) {
  /**
   * LB-ERK6-N2 (GP28 F4): die eine ausstehende eigene Anfrage mit zufälligem Einmal-Wert. `onBeforeRequest` lässt
   * passende Anfragen (Adresse, GET, Typ `other`, Regel erfüllt) nur vorläufig durch; erst `onBeforeSendHeaders` ordnet
   * zu: Nur die Anfrage mit genau diesem Einmal-Wert ist die eigene (einmal gültig), jede andere vorläufige wird vor dem
   * Senden abgebrochen. Unabhängig von `webContentsId`.
   */
  let pending: { readonly url: string; readonly nonce: string; used: boolean; seen: boolean } | undefined;
  /** vorläufig durchgelassene Anfragen (Chromium-Request-ID, sonst Adresse); höchstens `maxProvisional` */
  const provisional = new Map<number | string, boolean>();
  let pendingOidc = false;
  let pendingChain = false;
  const stats: ReadStats = {
    transport: 0, transportContents: 0, transportNotOther: 0, window: 0, refusedContents: 0, refusedNoContents: 0, unseen: 0, overflow: 0,
  };
  const transport: ReadTransport = {
    async request({ url, oidcReturn, loginChain }) {
      const own = { url, nonce: randomUUID(), used: false, seen: false };
      pending = own;
      let failed = true;
      // OR-ERK2 Grenze 7: Kennzeichnung nur für genau diesen Request; sie lässt dann nur die Rückleitung zu.
      pendingOidc = oidcReturn === true;
      // OR-ERK5 (S-02): gekennzeichneter Schritt der Login-Kette der stillen Probe; nur `isLpisLoginChain`.
      pendingChain = loginChain === true;
      try {
        // LB-ERK6-N1 F2: eigenständige Inhaltssperre: eine Adresse mit OIDC-Query wird nie mit Body gelesen.
        const reply = await get(browser, url, !pendingOidc && !pendingChain && !hasOidcQuery(url), own.nonce);
        failed = false;
        if (reply.location === undefined) return reply;
        // GP7 F5: Location nicht werfend auflösen; eine ungültige ergibt einen festen Fehler ohne Rohwert.
        const resolved = resolveLoginLocation(reply.location, url);
        const target = resolved ?? URL.parse(reply.location, url);
        if (!target) throw new Error("Exploration redirect invalid");
        // Die URL-Auflösung einer gesperrten Location dient nur der anonymisierten Diagnose.
        const known = resolved !== undefined && (isLpisChainTarget(resolved.href)
          ? isLpisLoginChain(resolved.href)
          : canNavigateLogin(resolved.href) || isKeycloakReturn(url, resolved.href));
        if (!known) {
          const diagnosis = blockedDiagnosisV6(target.href, "GET", "other", { source: "filter", after: "none" });
          if (diagnosis) refused(diagnosis);
        }
        // Die Probe prüft dieselbe Rohform, bevor sie einen Folge-GET auflöst.
        return resolved === undefined ? { status: reply.status } : { status: reply.status, location: reply.location };
      } finally {
        if (failed && !own.seen) stats.unseen += 1;
        // Vorläufige Einträge bleiben bis zu ihrem `onBeforeSendHeaders`: Eine gleichlautende Fensteranfrage, die erst
        // nach dem Ende dieses Abrufs sendet, wird dann ohne ausstehende eigene Anfrage abgebrochen, nie durchgelassen.
        pending = undefined;
        pendingOidc = false;
        pendingChain = false;
      }
    },
    async collect(html) {
      // Fremd-HTML bleibt im inerten Template des lokalen App-Fensters; das Ergebnis prüft der Rundgang (A2).
      const result: CollectedPage = await window.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: structureScript(html) }]);
      return result;
    },
  };
  const keyOf = (details: RequestDetails & { readonly id?: number }) => details.id ?? details.url;
  /**
   * Schritt 1 (`onBeforeRequest`): `foreign` (nicht die ausstehende Adresse), `refused` (Adresse passt, Regel nicht:
   * sofort gesperrt) oder `provisional` (vorläufig; die Zuordnung folgt in `confirm`). Mit bestätigter Wurzel
   * (Rundgang) entscheidet nur `isLpisSessionRead` (F1); gekennzeichnete Proben-Schritte wie bisher.
   */
  const classify = (details: RequestDetails & { readonly id?: number }): "foreign" | "provisional" | "refused" | "overflow" => {
    const resourceType = details.resourceType ?? "other";
    // LB-ERK7 (Runde 6): Chromium meldet `net.request` nicht zwingend wörtlich als `other` (der Bericht zeigt jeden
    // unbekannten Typ als `other`). Die Herkunft bindet der Einmal-Wert (N2), nicht der Typ; ausgeschlossen bleiben nur
    // Typen, die der Fensterzweig selbst zulassen kann oder die Navigationen sind, sowie WebSockets.
    if (!pending || pending.used || pending.url !== details.url || details.method !== "GET" || !transportTypes(resourceType)) {
      return "foreign";
    }
    const root = sessionRoot();
    const tour = root !== undefined && !pendingOidc && !pendingChain;
    // OR-ERK2 Grenze 7: gekennzeichnet nur genau die Rückleitung; ungekennzeichnet nie eine LPIS-Adresse mit OIDC-Query.
    const allowed = pendingOidc ? isOidcReturn(details.url) : pendingChain ? isLpisLoginChain(details.url)
      : tour ? isLpisSessionRead(details.url, root, "transport", details.method, "other") : canReadHost(details.url);
    pending.seen = true;
    if (!allowed) {
      // Diagnose: abgewiesen, bevor die Herkunft feststeht (eigene Anfrage oder gleichlautende Fensteranfrage).
      if (details.webContentsId === undefined) stats.refusedNoContents += 1;
      else stats.refusedContents += 1;
      return "refused";
    }
    // LB-ERK6-N3 (GP29 F4-Rest): Obergrenze schließt sicher. Ein offener vorläufiger Eintrag wird nie verdrängt (seine
    // Sendesperre bliebe sonst weg); bei vollem Bestand wird stattdessen die neue Anfrage sofort abgebrochen und gezählt.
    if (provisional.size >= maxProvisional) {
      stats.overflow += 1;
      return "overflow";
    }
    provisional.set(keyOf(details), resourceType !== "other");
    return "provisional";
  };
  /**
   * Schritt 2 (`onBeforeSendHeaders`): entfernt den Einmal-Wert immer aus den Kopfzeilen. `own`: genau die eigene
   * Anfrage (Wert passt, einmal gültig); `window`: vorläufig durchgelassen oder mit Wert, aber ohne gültigen Wert →
   * vor dem Senden abbrechen; `pass`: betrifft den Transport nicht.
   */
  const confirm = (
    details: RequestDetails & { readonly id?: number; readonly requestHeaders?: Readonly<Record<string, string>> },
  ): { readonly verdict: "own" | "window" | "pass"; readonly requestHeaders: Record<string, string> } => {
    const requestHeaders: Record<string, string> = {};
    let nonce: string | undefined;
    for (const [name, value] of Object.entries(details.requestHeaders ?? {})) {
      if (name.toLowerCase() === readNonceHeader) nonce = value;
      else requestHeaders[name] = value;
    }
    const key = keyOf(details);
    const notOther = provisional.get(key) === true;
    const wasProvisional = provisional.delete(key);
    if (nonce === undefined && !wasProvisional) return { verdict: "pass", requestHeaders };
    const own = wasProvisional && pending !== undefined && !pending.used && nonce === pending.nonce &&
      pending.url === details.url && details.method === "GET";
    if (!own) {
      stats.window += 1;
      return { verdict: "window", requestHeaders };
    }
    pending!.used = true;
    if (sessionRoot() !== undefined && !pendingOidc && !pendingChain) {
      stats.transport += 1;
      if (details.webContentsId !== undefined) stats.transportContents += 1;
      if (notOther) stats.transportNotOther += 1;
    }
    return { verdict: "own", requestHeaders };
  };
  /** Beide Schritte zusammen (für Aufrufer ohne getrennte Ereignisse, z. B. Tests): `true` nur für die eigene Anfrage. */
  const isRead = (details: RequestDetails & { readonly id?: number }, requestHeaders?: Readonly<Record<string, string>>) =>
    classify(details) === "provisional" && confirm({ ...details, requestHeaders }).verdict === "own";
  const readStats = (): ReadStats => ({ ...stats });
  const resetStats = () => {
    for (const key of Object.keys(stats) as (keyof ReadStats)[]) stats[key] = 0;
  };
  return { transport, isRead, classify, confirm, readStats, resetStats };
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
   * OR-ERK5 (D-234): Der Login läuft vom Öffnen des Login-Fensters bis zur Landung, zum Schließen oder zu
   * `blocked-redirect`; nur solange gilt `isLpisLoginChain`. `sameSession` entfällt (die Annahme „zweites Segment =
   * Session“ war falsch); die Diagnose bleibt dort `n-a`.
   */
  let loginLanded = false;
  /**
   * LB-ERK6 (D-241): bestätigte Wurzel ab der Landung bis Rundgang-Ende bzw. Fensterschluss. Nur solange gelten Lese-GETs
   * des Transports unter ihr und Unterressourcen des Fensters; `reads` zählt sie (ohne Pfad oder Query).
   */
  let tourRoot: string | undefined;
  /** LB-ERK6-N1 F4: zugelassene Unterressourcen des gelandeten Fensters in diesem Lauf (Transport zählt der Transport). */
  let windowReads = 0;
  /** Stand aus dem Zwischenstand, bis ein neuer Login die Zähler zurücksetzt. */
  let restoredReads: ReadsExport | undefined;
  const loginRunning = () => loginContentsId !== undefined && !loginStopped && !loginLanded;
  /**
   * Diagnose `after` des Guards (LB-ERK3-N1): Hostklasse der letzten Adresse der laufenden Hauptnavigation (Start über
   * `did-start-navigation`, jede zugelassene Weiterleitung über `will-redirect`). Keine Freigabewirkung (LB-ERK3-N2 F3).
   */
  let navChain: BlockedContext["after"] | undefined;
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
    const diagnosis = blockedDiagnosisV6(value, method, resourceType, { ...context, session: undefined });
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

  const { transport, classify, confirm, readStats, resetStats } = createReadTransport(browser, window, (diagnosis) => {
    rememberHost(diagnosis.hostClass, false);
    rememberBlocked({ ...diagnosis, count: 1 });
  }, () => tourRoot);

  // Bei sichtbaren Login-Weiterleitungen sieht der Guard erst die normalisierte Zieladresse (D-236 G1).
  browser.webRequest.onHeadersReceived((details, decide) => {
    if (loginContentsId === undefined || details.webContentsId !== loginContentsId ||
      details.resourceType !== "mainFrame" || details.statusCode < 300 || details.statusCode >= 400) {
      decide({});
      return;
    }
    const locations = locationHeaderValues(details.responseHeaders);
    const target = locations.map((value) => URL.parse(value, details.url)?.href)
      .find((value) => value !== undefined && isLpisChainTarget(value));
    const cancel = target !== undefined && (locations.length !== 1 ||
      resolveLoginLocation(locations[0] ?? "", details.url) === undefined);
    if (cancel) {
      recordBlocked(target, details.method, details.resourceType, { source: "filter", after: previousMain });
      recordLoginStep(target, false);
      onMainStep?.(false);
    }
    decide({ cancel });
  });

  // LB-ERK6-N2 (GP28 F4): der einzige `onBeforeSendHeaders`-Listener dieser Session. Ordnet die vorläufig
  // durchgelassene Lese-Anfrage über den Einmal-Wert zu und entfernt ihn vor dem Senden aus jeder Anfrage.
  browser.webRequest.onBeforeSendHeaders((details: {
    id?: number; url: string; method: string; resourceType: string; webContentsId?: number; requestHeaders: Record<string, string>;
  }, respond: (result: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void) => {
    let result: ReturnType<typeof confirm>;
    try {
      result = confirm(details);
    } catch {
      respond({ cancel: true });
      return;
    }
    if (result.verdict === "own") {
      recordHost(details.url, true);
    } else if (result.verdict === "window") {
      recordBlocked(details.url, details.method, details.resourceType, { source: "window", after: "none" });
    }
    respond(result.verdict === "window" ? { cancel: true } : { requestHeaders: result.requestHeaders });
  });

  browser.webRequest.onBeforeRequest((details: {
    id?: number;
    url: string;
    method: string;
    webContentsId?: number;
    resourceType: string;
  }, decide: (result: { cancel: boolean }) => void) => {
    // LB-ERK6-N1 F4: die eigene Anfrage des Transports entscheidet allein der Transport, auch mit Fensterzuordnung.
    const own = classify(details);
    if (own === "provisional") {
      // LB-ERK6-N2: nur vorläufig; Zuordnung, Zählung und Freigabe erst in `onBeforeSendHeaders` (Einmal-Wert).
      decide({ cancel: false });
      return;
    }
    const loginRequest = loginContentsId !== undefined && details.webContentsId === loginContentsId;
    const mainFrame = details.resourceType === "mainFrame";
    const stoppedMain = loginStopped && mainFrame;
    const chainTarget = isLpisChainTarget(details.url);
    const base = !chainTarget && loginRequest && !stoppedMain && resolveLoginLocation(details.url) !== undefined &&
      canLoadLoginRequest(details.url, details.method, details.resourceType);
    // OR-ERK5 (D-234): ein Schritt der LPIS-Login-Kette, nur GET-Hauptrahmen des Login-Fensters, solange der Login läuft.
    // Ein POST bleibt gesperrt und wird mit `method POST`, `source filter` gezählt.
    const viaChain = chainTarget && loginRequest && canLoadLoginChain(details.url, details.method, details.resourceType, loginRunning());
    // LB-ERK6 (D-241): Unterressourcen des gelandeten Login-/Rundgang-Fensters (stylesheet, image, font), nur mit Wurzel.
    // GP27 F3: nach einer gesperrten Weiterleitung (`loginStopped`) sofort vorbei, nicht erst beim `closed`-Ereignis.
    const windowRead = loginRequest && loginLanded && !loginStopped && !mainFrame &&
      isLpisSessionRead(details.url, tourRoot, "window", details.method, details.resourceType);
    const login = own === "foreign" && (base || viaChain || windowRead);
    if (login && windowRead) windowReads = Math.min(windowReads + 1, limits.loginFollowups);
    if (viaChain) {
      // `followups` zählt die Kettenschritte bis auf die saubere Wurzel, ohne Formen oder Adressen. Eine Rückleitung
      // in der bisherigen OIDC-Form zählt zusätzlich unter `returns` (nur Diagnose, keine Freigabe).
      if (getSessionRoot(details.url) !== details.url) {
        loginFollowups = { count: Math.min(loginFollowups.count + 1, limits.loginFollowups), shapes: [] };
      }
      const shape = isLpisReturnPath(details.url);
      if (shape && loginReturns.count < limits.loginReturns) {
        loginReturns = { count: loginReturns.count + 1, shapes: [...loginReturns.shapes, shape] };
      }
    }
    if (login) {
      recordHost(details.url, true);
    } else {
      // `source read`: die eigene ausstehende Anfrage des Lese-Transports wurde abgewiesen (Runde 6, Diagnose).
      recordBlocked(details.url, details.method, details.resourceType, {
        source: own === "refused" ? "read" : "filter", after: loginRequest ? previousMain : "none",
      });
    }
    if (loginRequest && mainFrame) {
      recordLoginStep(details.url, login);
      onMainStep?.(login);
    }
    decide({ cancel: !login });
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
      restoredReads = checkpoint.report.login.reads;
    }
    loginAtMs = checkpoint.loginAtMs;
    lastPathDigest = checkpoint.lastPathDigest;
    canProbeRestart = loginAtMs !== undefined;
  }).catch(() => { invalidReport = true; });

  function currentReads(): ReadsExport {
    if (restoredReads) return restoredReads;
    const cap = (value: number) => Math.min(value, limits.loginFollowups);
    const { transport: read, transportContents, transportNotOther, window: foreign, refusedContents, refusedNoContents, unseen, overflow } = readStats();
    return {
      transport: cap(read), transportContents: cap(transportContents), transportNotOther: cap(transportNotOther), window: windowReads,
      refused: { contents: cap(refusedContents), noContents: cap(refusedNoContents), unseen: cap(unseen), window: cap(foreign), overflow: cap(overflow) },
    };
  }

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
        reads: currentReads(),
      },
      blocked: [...blocked.values()], blockedTruncated, blockedDropped: [...blockedDropped.values()],
    };
  }

  async function collectTour(root: string): Promise<void> {
    try {
      const tour = await runReadOnlyTour(root, transport);
      report = { ...report, ...tour, probes: {} };
    } finally {
      // LB-ERK6: Rundgang-Ende → keine Lese-GETs mehr unter der Wurzel (Proben bleiben bei der strengen Schranke).
      tourRoot = undefined;
    }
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
      loginReturns = { count: 0, shapes: [] };
      landedViaReturn = false;
      loginFollowups = { count: 0, shapes: [] };
      loginLanding = "none";
      loginLanded = false;
      tourRoot = undefined;
      windowReads = 0;
      restoredReads = undefined;
      resetStats();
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
        // D-236: Für /kdcs/ entscheidet ausschließlich die Login-Kette (GET prüft der Filter).
        const allowed = isLpisChainTarget(event.url)
          ? canNavigateLoginChain(event.url, mainFrame, loginRunning())
          : resolveLoginLocation(event.url) !== undefined && canNavigateLogin(event.url, mainFrame);
        if (!allowed || (mainFrame && loginStopped)) {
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
        if (!loginRunning()) return;
        const host = URL.parse(url)?.hostname;
        if (host && (isLpisChainTarget(url) ? isLpisLoginChain(url) : canNavigateLogin(url, true)) && !halt) {
          login.setTitle(marked(`${texts.exploration.loginTitle} · 🔒 ${host}`));
        }
        root = status === 200 ? loginChainRoot(url) : undefined;
        if (root) {
          loginLanded = true;
          tourRoot = getSessionRoot(root);
          // Der Rundgang prüft die Wurzel vor einem neuen GET.
          landedViaReturn = getSessionRoot(url.split("?")[0] ?? "") === undefined;
          loginLanding = landedViaReturn ? "post-return" : "session";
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
        clearTimeout(idleTimer);
        loginOutcome = loginStopped ? "blocked-redirect" : root ? "session" : oidcError ? "oidc-error" : halt ?? "closed-by-user";
        if (loginStopped) {
          root = undefined;
          tourRoot = undefined;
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
                    recordMainStep(redirect.href, canNavigateLogin(redirect.href) || isLpisLoginChain(redirect.href) ||
                      (isKeycloakReturn(request.url, redirect.href) && isOidcReturn(redirect.href)));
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
