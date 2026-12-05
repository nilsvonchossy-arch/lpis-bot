import type { ExplorationPage } from "../shared/exploration.js";
import { isMicrosoftAssetHost, isMicrosoftLoginHost } from "../shared/navigation-allowlist.js";

export const lpisEntry = "https://lpis.wu.ac.at/lpis";

const { origin: lpisOrigin, hostname: lpisHost } = new URL(lpisEntry);
const isAuthHost = (host: string) => host === "bach-id.wu.ac.at" || isMicrosoftLoginHost(host);
const entryHosts = new Set(["short.wu.ac.at", "bach.wu.ac.at"]);
const loginResourceTypes = new Set(["stylesheet", "script", "image", "font"]);
const sessionPath = /^\/kdcs\/[a-z\d_-]+\/[a-z\d_-]+\/$/i;
/**
 * LB-46 (OR-ERK1 §1, D-135): Keycloak leitet nach dem Microsoft-Login mit einer OIDC-Query zu LPIS zurück, im Fehlerfall
 * mit der OIDC-Fehlerantwort. Zugelassen sind nur diese Schlüssel, roh geschrieben (keine %-Kodierung), je höchstens
 * einmal, Werte ohne Sonderzeichen (bereits URL-kodiert), Query höchstens 4096 Zeichen, kein Fragment.
 */
const oidcSuccessKeys = new Set(["code", "state", "session_state", "iss"]);
const oidcErrorKeys = new Set(["error", "error_description", "error_uri"]);
const oidcValue = /^[\w.~%+-]*$/;
const maxReturnQuery = 4096;
export type LoginReturnQuery = "none" | "oidc-only" | "oidc-error" | "oidc-plus-other" | "other";

export function isKnownExplorationHost(host: string): boolean {
  return host === lpisHost || entryHosts.has(host) || isAuthHost(host) || isMicrosoftAssetHost(host);
}

function httpsUrl(value: string, base?: string): URL | undefined {
  try {
    const url = new URL(value, base);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password) {
      return url;
    }
  } catch {
    // Ungültige Adressen werden verworfen.
  }
}

export function getSessionRoot(value: string): string | undefined {
  const url = httpsUrl(value);
  if (url?.origin === lpisOrigin && sessionPath.test(url.pathname) && !url.search) {
    url.hash = "";
    return url.href;
  }
}

/**
 * Navigationsschranke des Login-Fensters. `mainFrame` nur aus dem Hauptframe des Login-Fensters setzen: Nur dort ist die
 * OIDC-Rückleitung zu LPIS zusätzlich erlaubt (LB-46). Alle anderen Aufrufer (Lese-Transport, Proben) bleiben ohne.
 */
export function canNavigateLogin(value: string, mainFrame = false): boolean {
  const url = httpsUrl(value);
  if (!url) {
    return false;
  }
  if (url.origin === lpisOrigin) {
    return isLpisLoginPath(url, mainFrame);
  }
  return entryHosts.has(url.hostname) || isAuthHost(url.hostname);
}

/**
 * Eine Regel für Netzfilter und Navigations-Guard (OR-ERK1 §1, P-004): `/lpis`, `/lpispd` oder Session-Pfad ohne Query;
 * mit `oidcReturn` (nur GET-Hauptframe im Login-Fenster) zusätzlich mit OIDC-Rückleitungs- oder -Fehler-Query.
 */
function isLpisLoginPath(url: URL, oidcReturn = false): boolean {
  if (!isLpisLoginTarget(url)) return false;
  if (!url.search) return true;
  return oidcReturn && oidcReturnKind(url) !== undefined;
}

function isLpisLoginTarget(url: URL): boolean {
  return url.pathname === "/lpis" || url.pathname === "/lpispd" || sessionPath.test(url.pathname);
}

/**
 * Einzige Stelle der OIDC-Rückleitungsregel (P-004): LPIS-Ursprung, Login-Pfad, kein Fragment, Query `oidc-only`
 * (Erfolg) oder `oidc-error` (Fehlerantwort). Gilt für das Login-Fenster (D-135) und die Probe (OR-ERK2).
 */
function oidcReturnKind(url: URL): "success" | "error" | undefined {
  if (url.origin !== lpisOrigin || !isLpisLoginTarget(url) || url.hash) return undefined;
  const kind = loginReturnQuery(url.search);
  return kind === "oidc-only" ? "success" : kind === "oidc-error" ? "error" : undefined;
}

/** OR-ERK2 Grenze 4: Rückleitung mit `state`/`session_state`/`code`/`iss` (ohne Fehlerschlüssel). */
export function isOidcReturn(value: string): boolean {
  const url = httpsUrl(value);
  return url !== undefined && oidcReturnKind(url) === "success";
}

/**
 * OR-ERK2 Grenze 7: LPIS-Adresse mit irgendeinem OIDC-Schlüssel in der Query (Rückleitung, Fehlerantwort oder gemischt).
 * Der Lese-Transport liest so eine Adresse nie ohne ausdrückliche Kennzeichnung.
 */
export function carriesOidcQuery(value: string): boolean {
  const url = httpsUrl(value);
  return url?.origin === lpisOrigin && loginReturnQuery(url.search).startsWith("oidc");
}

/** OR-ERK2 Grenze 5: OIDC-Fehlerantwort auf einem LPIS-Login-Pfad; wird nie geladen. */
export function isOidcErrorReturn(value: string): boolean {
  const url = httpsUrl(value);
  return url !== undefined && oidcReturnKind(url) === "error";
}

/**
 * Klasse einer Query auf der Rohform (`url.search`), für Freigabe und Diagnose. `oidc-only`/`oidc-error` nur, wenn jeder
 * Schlüssel aus der OIDC-Liste stammt, keiner doppelt oder leer ist, die Werte unkritisch sind und die Länge passt.
 */
export function loginReturnQuery(search: string): LoginReturnQuery {
  if (!search || search === "?") return "none";
  const seen = new Set<string>();
  let oidc = false;
  let foreign = search.length > maxReturnQuery + 1;
  for (const parameter of search.slice(1).split("&")) {
    const separator = parameter.indexOf("=");
    const key = separator < 0 ? parameter : parameter.slice(0, separator);
    const value = separator < 0 ? "" : parameter.slice(separator + 1);
    const known = oidcSuccessKeys.has(key) || oidcErrorKeys.has(key);
    oidc ||= known;
    if (!known || seen.has(key) || !oidcValue.test(value)) foreign = true;
    seen.add(key);
  }
  if (!oidc) return "other";
  if (foreign) return "oidc-plus-other";
  return [...seen].some((key) => oidcErrorKeys.has(key)) ? "oidc-error" : "oidc-only";
}

/** Rückleitung oder Fehlerantwort, die das Login-Fenster laden darf (OR-ERK1 §1). */
export function isLoginReturnQuery(search: string): boolean {
  const kind = loginReturnQuery(search);
  return kind === "oidc-only" || kind === "oidc-error";
}

/**
 * Landung des Login-Fensters (OR-ERK1 §2): Session-Pfad ohne Query oder mit reiner OIDC-Rückleitung (ohne
 * Fehlerschlüssel), kein Fragment → die saubere Wurzel ohne Query. `getSessionRoot` bleibt für alles andere streng.
 */
export function loginLandingRoot(value: string): string | undefined {
  const url = httpsUrl(value);
  if (url?.origin !== lpisOrigin || !sessionPath.test(url.pathname) || url.hash) return undefined;
  if (url.search && loginReturnQuery(url.search) !== "oidc-only") return undefined;
  return `${url.origin}${url.pathname}`;
}

/** Pfadklasse auf dem LPIS-Ursprung für die Diagnose gesperrter Anfragen (LB-46); nie der Pfad selbst. */
export function lpisPathClass(value: string): "lpis" | "lpispd" | "session" | "kdcs-other" | "favicon" | "other" {
  const { pathname } = new URL(value);
  if (pathname === "/lpis") return "lpis";
  if (pathname === "/lpispd") return "lpispd";
  if (sessionPath.test(pathname)) return "session";
  if (pathname.startsWith("/kdcs/")) return "kdcs-other";
  if (pathname === "/favicon.ico") return "favicon";
  return "other";
}

export function canLoadLoginRequest(value: string, method: string, resourceType: string): boolean {
  const url = httpsUrl(value);
  if (!url) {
    return false;
  }
  if (url.origin === lpisOrigin) {
    return method === "GET" && (
      ((resourceType === "mainFrame" || resourceType === "subFrame") && isLpisLoginPath(url, resourceType === "mainFrame")) ||
      (resourceType === "image" && url.pathname === "/favicon.ico" && !url.search)
    );
  }
  if (entryHosts.has(url.hostname) || isAuthHost(url.hostname)) {
    return method === "GET" || (method === "POST" && isAuthHost(url.hostname));
  }
  return method === "GET" && loginResourceTypes.has(resourceType) && isMicrosoftAssetHost(url.hostname);
}

export function chromeUserAgent(userAgent: string): string {
  const platform = userAgent.match(/^Mozilla\/5\.0 \([^)]*\) AppleWebKit\/\S+ \(KHTML, like Gecko\)/);
  const chrome = userAgent.match(/(?<=\s)Chrome\/\d[\d.]*(?=\s|$)/);
  const safari = userAgent.match(/(?<=\s)Safari\/\d[\d.]*(?=\s|$)/);
  return platform && chrome && safari ? `${platform[0]} ${chrome[0]} ${safari[0]}` : userAgent;
}

export function readOnlyUrl(root: string, reference: string, page: ExplorationPage): string | undefined {
  const allowedRoot = getSessionRoot(root);
  const target = httpsUrl(reference, allowedRoot);
  if (!allowedRoot || !target || target.origin !== lpisOrigin || target.hash) {
    return undefined;
  }
  const rootPath = new URL(allowedRoot).pathname;
  if (page === "plan") {
    return target.href === allowedRoot ? target.href : undefined;
  }
  if (!target.pathname.startsWith(rootPath)) {
    return undefined;
  }

  const endpoint = target.pathname.slice(rootPath.length);
  const parameters = target.search.slice(1).split(/[;&]/);
  const keys = new Set<string>();
  const allowedKeys = page === "exam" ? ["ASPP", "SPP", "GP"] : ["ASPP", "SPP"];
  if (target.search) {
    for (const parameter of parameters) {
      const match = /^([A-Z]+)=(\d{1,12})$/.exec(parameter);
      if (!match || !allowedKeys.includes(match[1]) || keys.has(match[1])) {
        return undefined;
      }
      keys.add(match[1]);
    }
  }

  if (page === "course" && endpoint === "DLVO" && keys.has("SPP")) {
    return target.href;
  }
  if (page === "exam" && endpoint === "GP" && (keys.has("SPP") || keys.has("GP"))) {
    return target.href;
  }
  if (page === "number-entry" && /^nummerneingabe$/i.test(endpoint) && keys.size === 0) {
    return target.href;
  }
}
