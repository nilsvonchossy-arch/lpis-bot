/**
 * Login-Policy (D-135, OR-ERK1 §1, OR-SHELL §2): eine Stelle für Navigation und Netzfilter des Login-Fensters, des
 * versteckten Session-Fensters und der Kurs-Tabs (P-004). Früher `exploration-policy.ts` (Re-Export bleibt).
 */
import type { ExplorationPage } from "../shared/exploration.js";
import { isMicrosoftAssetHost, isMicrosoftLoginHost } from "../shared/navigation-allowlist.js";

export const lpisEntry = "https://lpis.wu.ac.at/lpis";

const { origin: lpisOrigin, hostname: lpisHost } = new URL(lpisEntry);
export { lpisOrigin };
const isAuthHost = (host: string) => host === "bach-id.wu.ac.at" || isMicrosoftLoginHost(host);
const entryHosts = new Set(["short.wu.ac.at", "bach.wu.ac.at"]);
const loginResourceTypes = new Set(["stylesheet", "script", "image", "font"]);
const sessionPath = /^\/kdcs\/[a-z\d_-]{1,128}\/[a-z\d_-]{1,128}\/$/i; // LB-ERK3 E11: Segmente höchstens 128 Zeichen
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
/**
 * LB-ERK3 (OR-ERK3 §2): Segment einer `/kdcs/`-Rückleitung, nicht `.` oder `..`. Verbotsmuster je Segment (L2, wie die
 * Navigations-Allowlist), Groß-/Kleinschreibung egal.
 */
const returnSegment = /^[A-Za-z0-9_.~-]{1,128}$/;
const forbiddenSegment = /wldel|lvdel|del|abmeld|austrag|logout/i;
/**
 * OR-ERK3 §2 Bedingung 6 (P-004, eine Stelle für Erkundung und App): Ursprung einer belegten Weiterleitung, nach der
 * eine Rückleitung auf `/kdcs/` folgen darf – nur bach-id (Keycloak).
 */
export function isReturnRedirectSource(value: string): boolean {
  return URL.parse(value)?.hostname === "bach-id.wu.ac.at";
}
/** Form eines `/kdcs/`-Pfads (OR-ERK3 §3); nie der Pfad selbst. */
export type KdcsShape = "session" | "session-no-slash" | "one-extra" | "deeper" | "bad-chars" | "forbidden-token";
/** Formen, auf die eine OIDC-Rückleitung im Login-Fenster nach §2 zurückkehren darf. */
export type ReturnShape = "session" | "session-no-slash" | "one-extra";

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
export function canNavigateLogin(value: string, mainFrame = false, returnAllowed = false): boolean {
  const url = httpsUrl(value);
  if (!url) {
    return false;
  }
  if (url.origin === lpisOrigin) {
    // OR-ERK3 §2: die Rückleitung auf `/kdcs/` nur im Hauptrahmen und nur, wenn der Aufrufer Bedingungen 6/7 bestätigt.
    return isLpisLoginPath(url, mainFrame) || (mainFrame && returnAllowed && isLpisReturnPath(value) !== undefined);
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
  // LB-ERK3-N1 F1 (D-211): Eine OIDC-Rückleitung auf `/kdcs/` – auch auf den exakten Session-Pfad – läuft nie über
  // diesen alten Zweig, sondern nur über `isLpisReturnPath` mit Herkunft und Zähler (Bedingungen 3, 6, 7).
  // LB-ERK3-N2-ERG (PR-39-N1): Positivliste – die alte OIDC-Freigabe gilt nur für die Einstiegspfade.
  return oidcReturn && (url.pathname === "/lpis" || url.pathname === "/lpispd") && oidcReturnKind(url) !== undefined;
}

/**
 * LB-ERK3-N2 F1: eine Schreibweise der Pfadklasse `/kdcs/` für Freigabe, Basiszweig und Diagnose – groß-/klein-
 * schreibungsunabhängig wie das Session-Muster. Jede Schreibweise läuft damit durch die eine Rückleitungsregel.
 */
const kdcsPrefix = /^\/kdcs\//i;
const isKdcsPath = (url: URL) => kdcsPrefix.test(url.pathname);

/**
 * LB-ERK3-N1 F4: Die URL-Auflösung entfernt Punkt-Segmente (auch kodiert `%2e`) und macht `\` zu `/`, bevor die Regel
 * den Pfad sieht. Eine Rohform mit solchen Teilen wird deshalb vor `new URL` gesperrt; kanonische Adressen (wie sie
 * Chromium liefert) prüft die Regel normal.
 */
function hasRawDotSegment(value: string): boolean {
  // LB-ERK3-N2 (GP20 F4-Rest): Tabulator und Zeilenumbruch entfernt der URL-Parser still → vorher sperren.
  if (/[\t\n\r]/.test(value)) return true;
  const path = value.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#\\]*/i, "").split(/[?#]/, 1)[0] ?? "";
  return path.includes("\\") || path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}

/**
 * GP7 F6: Fragment einschließlich eines leeren Trenners (`…#`). `url.hash` ist dort leer, die serialisierte URL
 * behält den Trenner; geprüft wird deshalb `href`.
 */
function hasFragment(url: URL): boolean {
  return url.hash !== "" || url.href.includes("#");
}

function isLpisLoginTarget(url: URL): boolean {
  return url.pathname === "/lpis" || url.pathname === "/lpispd" || sessionPath.test(url.pathname);
}

/**
 * Form eines Pfads unter `/kdcs/` (OR-ERK3 §2 Bedingung 2/3, §3): Segmente nach S (`[A-Za-z0-9_.~-]{1,128}`, nicht
 * `.`/`..`), ein Segment mit Verbotsmuster → `forbidden-token`; zwei Segmente mit bzw. ohne Schrägstrich am Ende →
 * `session`/`session-no-slash`; drei → `one-extra`; mehr → `deeper`; sonst `bad-chars`. `undefined` außerhalb `/kdcs/`.
 */
export function kdcsShape(pathname: string): KdcsShape | undefined {
  if (!kdcsPrefix.test(pathname)) return undefined;
  const rest = pathname.slice("/kdcs/".length);
  const slash = rest.endsWith("/");
  const segments = (slash ? rest.slice(0, -1) : rest).split("/");
  if (segments.some((segment) => !returnSegment.test(segment) || segment === "." || segment === "..")) return "bad-chars";
  if (segments.some((segment) => forbiddenSegment.test(segment))) return "forbidden-token";
  if (segments.length === 2) return slash ? "session" : "session-no-slash";
  if (segments.length === 3) return "one-extra";
  return segments.length > 3 ? "deeper" : "bad-chars";
}

/**
 * OR-ERK3 §2 Bedingungen 1–4 (P-004, einzige Stelle): OIDC-Rückleitung auf `/kdcs/` – LPIS-Ursprung ohne Port,
 * Benutzerteil und Fragment; Pfad Session-Muster mit oder ohne Schrägstrich oder genau ein weiteres Segment, ohne
 * Verbotsmuster; Query genau `oidc-only` oder `oidc-error`. Liefert die Form oder `undefined`. Die Bedingungen 5–8
 * (Hauptrahmen des Login-Fensters, direkt nach bach-id, höchstens zweimal, GET) prüft der Aufrufer.
 */
export function isLpisReturnPath(value: string): ReturnShape | undefined {
  if (hasRawDotSegment(value)) return undefined;
  const url = httpsUrl(value);
  if (url?.origin !== lpisOrigin || hasFragment(url)) return undefined;
  const query = loginReturnQuery(url.search);
  if (query !== "oidc-only" && query !== "oidc-error") return undefined;
  const shape = kdcsShape(url.pathname);
  return shape === "session" || shape === "session-no-slash" || shape === "one-extra" ? shape : undefined;
}

/**
 * OR-ERK5 (D-234, Entscheidung Nils): Verbotsmuster der Login-Kette als Sicherung (P-002 L2), Schreibweise egal, nach
 * Dekodierung in Pfad und Query. Ohne `del` allein (träfe harmlose Schlüssel).
 */
const loginChainForbidden = /wldel|lvdel|abmeld|austrag|logout/i;
const loginChainPath = /^\/kdcs\/[A-Za-z0-9_-]{1,64}\//i;

/** Alle Werte des Location-Headers (Name ohne Groß-/Kleinschreibung); für die Rohformprüfung zählt genau einer (D-236 G1). */
export function locationHeaderValues(headers: Readonly<Record<string, readonly string[]>> | undefined): string[] {
  return Object.entries(headers ?? {}).flatMap(([name, values]) => name.toLowerCase() === "location" ? [...values] : []);
}

/** Klassifiziert auch Ziele, die erst nach der URL-Auflösung als /kdcs/-Pfad erkennbar werden. */
export function isLpisChainTarget(value: string): boolean {
  const url = URL.parse(value);
  return url?.hostname === lpisHost && isKdcsPath(url);
}

/** Rohform vor WHATWG-Normalisierung prüfen, auch bei relativen Location-Werten (D-236 G1). */
export function resolveLoginLocation(value: string, base?: string): URL | undefined {
  const authority = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#\\]*)/i.exec(value)?.[1];
  if (/[\u0000-\u0020\u007f]/u.test(value) || hasRawDotSegment(value) ||
    (authority === undefined ? /^[a-z][a-z\d+.-]*:/i.test(value) : !authority || /[:@]/.test(authority))) {
    return undefined;
  }
  return httpsUrl(value, base);
}

/**
 * OR-ERK5 (D-234, P-004, einzige Stelle): Schritt der LPIS-Login-Kette (`/kdcs/<node>/2346?code…` → `/kdcs/<node>/<sid>/LP?R=…`
 * → `/kdcs/<node>/<sid>/DSP?…;R=…`). Host genau `lpis.wu.ac.at`, https, kein Port, kein Benutzerteil, kein Fragment;
 * Pfad `/kdcs/<node>/…` (`<node>` = `[A-Za-z0-9_-]{1,64}`, Präfix in beliebiger Schreibweise), danach beliebiger Pfad und
 * beliebige Query (auch `;`); kein Verbotsmuster in Pfad oder Query (nicht dekodierbar → gesperrt). Ob der Login läuft,
 * der Hauptrahmen des Login-Fensters gemeint ist und die Methode GET ist, prüfen `canNavigateLoginChain` bzw.
 * `canLoadLoginChain`. Engine, Kurs-Tabs und Lese-Transport nutzen diese Regel nie (dort `getSessionRoot`, streng).
 */
export function isLpisLoginChain(value: string): boolean {
  const url = resolveLoginLocation(value);
  if (url?.origin !== lpisOrigin || hasFragment(url) || !loginChainPath.test(url.pathname) ||
    url.pathname.slice("/kdcs/".length).includes("//")) return false;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  // Kodierte Trenn- und Steuerzeichen im Pfad lassen dessen Struktur mehrdeutig werden.
  if (/%2f|%5c/i.test(url.pathname) || /[\u0000-\u001f\u007f]/u.test(path) || loginChainForbidden.test(path)) return false;
  return queryParameters(url.search).every(({ key, value: raw }) => {
    const decodedKey = decodeQueryPart(key);
    const decodedValue = decodeQueryPart(raw);
    return decodedKey !== undefined && decodedValue !== undefined &&
      !loginChainForbidden.test(decodedKey) && !loginChainForbidden.test(decodedValue);
  });
}

/** OR-ERK5 Navigations-Guard: nur solange der Login läuft und nur im Hauptrahmen des Login-Fensters (Methode unbekannt). */
export function canNavigateLoginChain(value: string, mainFrame: boolean, loginRunning: boolean): boolean {
  return loginRunning && mainFrame && isLpisLoginChain(value);
}

/** OR-ERK5 Netzfilter: zusätzlich nur GET-Hauptrahmen; ein POST bleibt gesperrt (gezählt mit `method POST`). */
export function canLoadLoginChain(value: string, method: string, resourceType: string, loginRunning: boolean): boolean {
  return loginRunning && method === "GET" && resourceType === "mainFrame" && isLpisLoginChain(value);
}

/**
 * OR-ERK5 Landung: Status 200 auf der exakten Session-Wurzel oder ab dem dritten Segment nach `/kdcs/` ergibt
 * `https://lpis.wu.ac.at/kdcs/<node>/<sid>/` ohne Query (Präfix in der Schreibweise der Adresse).
 * `/kdcs/<node>/2346` ist der feste Rückleitungsendpunkt. Den frischen Load der gebildeten Wurzel prüft der
 * Rundgang streng (`getSessionRoot`); scheitert er, endet er laut (`session-root-failed`).
 */
/** Reserviertes zweites Segment unter `/kdcs/<node>/`: fester Rückleitungsendpunkt der OIDC-Rückleitung, nie eine Session. */
const loginReturnEndpoint = "2346";

export function loginChainRoot(value: string): string | undefined {
  if (!isLpisLoginChain(value)) return undefined;
  const url = new URL(value);
  // Eine geladene OIDC-Fehlerantwort ist nie eine Landung (OR-ERK3 Bedingung 9 bleibt: laut `oidc-error`).
  if (loginReturnQuery(url.search) === "oidc-error") return undefined;
  const tail = url.pathname.slice("/kdcs/".length);
  const [node, session, page] = (tail.endsWith("/") ? tail.slice(0, -1) : tail).split("/");
  if (!node || !session) return undefined;
  // GP26 F3-Rest: Der feste Rückleitungsendpunkt ist in keiner Tiefe eine Session (`/kdcs/<node>/2346/<x>` bildet keine Wurzel).
  if (session === loginReturnEndpoint) return undefined;
  // Die exakte bisherige Session-Wurzel bleibt gültig.
  if (!page && (!sessionPath.test(url.pathname) ||
    (url.search !== "" && loginReturnQuery(url.search) !== "oidc-only"))) return undefined;
  return `${url.origin}${url.pathname.slice(0, "/kdcs/".length)}${node}/${session}/`;
}

/** OR-ERK4 §1: Form einer zugelassenen LPIS-Weiterleitung nach der Rückleitung. */
export type PostReturnShape = "one-extra" | "one-extra-slash";
const postReturnKey = /^[A-Za-z0-9_]{1,32}$/;
const maxPostReturnQuery = 512;
const maxPostReturnKeys = 8;

/** Erste beiden Segmente unter `/kdcs/` (S1, S2) in der Schreibweise der Adresse; sonst `undefined`. */
function kdcsSession(url: URL): readonly [string, string] | undefined {
  if (!isKdcsPath(url)) return undefined;
  const [first, second] = url.pathname.slice("/kdcs/".length).split("/");
  return first && second ? [first, second] : undefined;
}

/** Dekodierter Query-Teil (`+` als Leerzeichen); eine fehlerhafte Kodierung gilt als verboten. */
function decodeQueryPart(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

/** Parameter der Rohform (`url.search`) als Schlüssel/Wert, ohne Dekodierung. Leere Query → keine Parameter. */
function queryParameters(search: string): { key: string; value: string }[] {
  if (!search || search === "?") return [];
  return search.slice(1).split("&").map((parameter) => {
    const separator = parameter.indexOf("=");
    return separator < 0 ? { key: parameter, value: "" } : { key: parameter.slice(0, separator), value: parameter.slice(separator + 1) };
  });
}

/**
 * OR-ERK4 §1 Bedingung 4: Verbotsmuster in einem Schlüssel oder Wert der Query, nach Dekodierung, Schreibweise egal.
 * Eine nicht dekodierbare Query gilt als verboten (laut gesperrt statt still durchgelassen).
 */
export function queryHasForbiddenToken(search: string): boolean {
  return queryParameters(search).some(({ key, value }) => {
    const decodedKey = decodeQueryPart(key);
    const decodedValue = decodeQueryPart(value);
    return decodedKey === undefined || decodedValue === undefined ||
      forbiddenSegment.test(decodedKey) || forbiddenSegment.test(decodedValue);
  });
}

/** OR-ERK4 §1 Bedingung 5: Länge, Anzahl, eindeutige Schlüssel nach Muster, kein OIDC-Schlüssel. Leer ist erlaubt. */
function isPostReturnQuery(search: string): boolean {
  if (search.length > maxPostReturnQuery + 1) return false;
  const parameters = queryParameters(search);
  if (parameters.length > maxPostReturnKeys) return false;
  const seen = new Set<string>();
  for (const { key } of parameters) {
    if (!postReturnKey.test(key) || seen.has(key) || oidcSuccessKeys.has(key) || oidcErrorKeys.has(key)) return false;
    seen.add(key);
  }
  return !queryHasForbiddenToken(search);
}

/**
 * OR-ERK4 §1 Bedingungen 2–5 (P-004, einzige Stelle): LPIS-Weiterleitung nach der zugelassenen Rückleitung `returnUrl`.
 * Ziel auf dem LPIS-Ursprung ohne Port, Benutzerteil und Fragment; Pfad `/kdcs/S1/S2/X` oder `/kdcs/S1/S2/X/` mit genau
 * den Segmenten S1/S2 der Rückleitung, X nach S ohne Verbotsmuster; Query nach Bedingung 5 ohne Verbotsmuster. Die
 * Bedingungen 1, 6–8 (dieselbe Anfrage, Hauptrahmen des Login-Fensters, GET, einmal) prüft der Aufrufer.
 */
export function isLpisPostReturnRedirect(returnUrl: string, target: string): PostReturnShape | undefined {
  if (isLpisReturnPath(returnUrl) === undefined || hasRawDotSegment(target)) return undefined;
  const from = httpsUrl(returnUrl);
  const url = httpsUrl(target);
  if (!from || url?.origin !== lpisOrigin || hasFragment(url)) return undefined;
  const session = kdcsSession(from);
  const targetSession = kdcsSession(url);
  if (!session || !targetSession || session[0] !== targetSession[0] || session[1] !== targetSession[1]) return undefined;
  if (kdcsShape(url.pathname) !== "one-extra" || !isPostReturnQuery(url.search)) return undefined;
  return url.pathname.endsWith("/") ? "one-extra-slash" : "one-extra";
}

/** Bedingung 6/7 am Navigations-Guard: nur Hauptrahmen des Login-Fensters, nur ein vom Aufrufer belegtes Ziel. */
export function canNavigatePostReturn(returnUrl: string, target: string, mainFrame: boolean): boolean {
  return mainFrame && isLpisPostReturnRedirect(returnUrl, target) !== undefined;
}

/** Bedingung 7 im Netzfilter: genau diese Anfrage nur als GET-Hauptrahmen (307/308 mit POST bleibt gesperrt). */
export function canLoadPostReturn(returnUrl: string, target: string, method: string, resourceType: string): boolean {
  return method === "GET" && resourceType === "mainFrame" && isLpisPostReturnRedirect(returnUrl, target) !== undefined;
}

/** OR-ERK4 §1 Landung: Wurzel `/kdcs/S1/S2/` ohne Query (Präfix in der Schreibweise der Adresse); Rundgang prüft streng. */
export function postReturnRoot(target: string): string | undefined {
  const url = httpsUrl(target);
  const session = url ? kdcsSession(url) : undefined;
  if (!url || !session) return undefined;
  return `${url.origin}${url.pathname.slice(0, "/kdcs/".length)}${session[0]}/${session[1]}/`;
}

/** Diagnose `sameSession` (OR-ERK4 §2): erste beiden Segmente gleich den Segmenten der Rückleitung. */
export function sameKdcsSession(value: string, session: readonly [string, string] | undefined): "yes" | "no" | "n-a" {
  const url = URL.parse(value);
  const own = url ? kdcsSession(url) : undefined;
  if (!session) return "n-a";
  return own !== undefined && own[0] === session[0] && own[1] === session[1] ? "yes" : "no";
}

/** Segmente S1/S2 einer Rückleitung (für `sameSession`); nie im Export. */
export function returnSession(returnUrl: string): readonly [string, string] | undefined {
  const url = httpsUrl(returnUrl);
  return url ? kdcsSession(url) : undefined;
}

/**
 * OR-ERK4 §2: feine Query-Diagnose ohne Werte und Schlüsselnamen – Anzahl, häufigste Schlüssel- und Wertform,
 * Verbotsmuster.
 */
export interface QueryDiagnosis {
  readonly queryKeys: "0" | "1" | "2" | "3-8" | "more";
  readonly queryKeyShape: "short-alpha" | "long-alpha" | "with-digits" | "other";
  readonly queryValueShape: "empty" | "digits" | "alnum-short" | "alnum-long" | "encoded" | "other";
  readonly queryForbidden: "yes" | "no";
}

function mostFrequent<T extends string>(values: readonly T[], fallback: T): T {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best = fallback;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

export function queryDiagnosis(search: string): QueryDiagnosis {
  const parameters = queryParameters(search);
  const n = parameters.length;
  const keyShape = (key: string): QueryDiagnosis["queryKeyShape"] =>
    /^[A-Za-z]{1,8}$/.test(key) ? "short-alpha" : /^[A-Za-z]+$/.test(key) ? "long-alpha"
      : /^[A-Za-z0-9_]+$/.test(key) && /\d/.test(key) ? "with-digits" : "other";
  const valueShape = (value: string): QueryDiagnosis["queryValueShape"] =>
    value === "" ? "empty" : /^\d+$/.test(value) ? "digits" : /^[A-Za-z0-9]{1,16}$/.test(value) ? "alnum-short"
      : /^[A-Za-z0-9]+$/.test(value) ? "alnum-long" : /%[0-9A-Fa-f]{2}/.test(value) ? "encoded" : "other";
  return {
    queryKeys: n === 0 ? "0" : n === 1 ? "1" : n === 2 ? "2" : n <= 8 ? "3-8" : "more",
    queryKeyShape: mostFrequent(parameters.map(({ key }) => keyShape(key)), "other"),
    queryValueShape: mostFrequent(parameters.map(({ value }) => valueShape(value)), "empty"),
    queryForbidden: queryHasForbiddenToken(search) ? "yes" : "no",
  };
}

/**
 * OIDC-Rückleitungsregel der Probe (OR-ERK2) und der Einstiegspfade: LPIS-Ursprung, `/lpis`, `/lpispd` oder exakter
 * Session-Pfad, kein Fragment, Query `oidc-only` oder `oidc-error`. LB-ERK3-N1 F2 (D-211): unverändert wie d346ddb;
 * die erweiterten Pfadformen gelten nur im Login-Fenster (`isLoginOidcError`, `isLpisReturnPath`).
 */
function oidcReturnKind(url: URL): "success" | "error" | undefined {
  if (url.origin !== lpisOrigin || !isLpisLoginTarget(url) || hasFragment(url)) return undefined;
  const kind = loginReturnQuery(url.search);
  return kind === "oidc-only" ? "success" : kind === "oidc-error" ? "error" : undefined;
}

/**
 * Login-Fenster (OR-ERK3 §2 Bedingung 9): geladene OIDC-Fehlerantwort auf `/lpis`/`/lpispd` oder auf einem
 * Rückleitungspfad nach `isLpisReturnPath`. Nur für den Hauptrahmen des sichtbaren Login-Fensters.
 */
export function isLoginOidcError(value: string): boolean {
  const url = httpsUrl(value);
  if (!url || loginReturnQuery(url.search) !== "oidc-error") return false;
  // OR-ERK5: auf `/kdcs/` jede Form der Login-Kette (die Fehlerantwort kann auf jedem Kettenschritt ankommen).
  return isKdcsPath(url) ? isLpisReturnPath(value) !== undefined || isLpisLoginChain(value) : oidcReturnKind(url) === "error";
}

/** OR-ERK2 Grenze 4: Rückleitung mit `state`/`session_state`/`code`/`iss` (ohne Fehlerschlüssel). */
export function isOidcReturn(value: string): boolean {
  const url = httpsUrl(value);
  return url !== undefined && oidcReturnKind(url) === "success";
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
  if (url?.origin !== lpisOrigin || hasFragment(url)) return undefined;
  if (sessionPath.test(url.pathname) && !url.search) return `${url.origin}${url.pathname}`;
  // LB-ERK3-N1 F1: mit OIDC-Query gilt für jede `/kdcs/`-Form dieselbe Rückleitungsregel (auch Verbotsmuster).
  // OR-ERK3 §2 Landung: die Rückleitung selbst (reine OIDC-Query) → Wurzel aus den ersten beiden Segmenten, ohne Query.
  // Ob diese Wurzel für den Rundgang taugt, entscheidet weiter `getSessionRoot` (streng); sonst `session-root-failed`.
  if (isLpisReturnPath(value) === undefined || loginReturnQuery(url.search) !== "oidc-only") return undefined;
  const [instance, session] = url.pathname.slice("/kdcs/".length).split("/");
  // Präfix in der Schreibweise der Adresse (LB-ERK3-N2 F1); die Wurzel prüft danach `getSessionRoot`.
  return `${url.origin}${url.pathname.slice(0, "/kdcs/".length)}${instance}/${session}/`;
}

/** Pfadklasse auf dem LPIS-Ursprung für die Diagnose gesperrter Anfragen (LB-46); nie der Pfad selbst. */
export function lpisPathClass(value: string): "lpis" | "lpispd" | "session" | "kdcs-other" | "favicon" | "other" {
  const { pathname } = new URL(value);
  if (pathname === "/lpis") return "lpis";
  if (pathname === "/lpispd") return "lpispd";
  if (sessionPath.test(pathname)) return "session";
  if (kdcsPrefix.test(pathname)) return "kdcs-other";
  if (pathname === "/favicon.ico") return "favicon";
  return "other";
}

export function canLoadLoginRequest(value: string, method: string, resourceType: string, returnAllowed = false): boolean {
  const url = httpsUrl(value);
  if (!url) {
    return false;
  }
  if (url.origin === lpisOrigin) {
    return method === "GET" && (
      ((resourceType === "mainFrame" || resourceType === "subFrame") && isLpisLoginPath(url, resourceType === "mainFrame")) ||
      // OR-ERK3 §2 Bedingung 8: der Netzfilter lässt die Rückleitung auf `/kdcs/` nur als GET-Hauptrahmen durch.
      (resourceType === "mainFrame" && returnAllowed && isLpisReturnPath(value) !== undefined) ||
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

const courseViewKeys: readonly string[] = ["ASPP", "SPP"];
const examViewKeys: readonly string[] = ["ASPP", "SPP", "GP"];

/** Query einer Ansichtsroute: nur `SCHLÜSSEL=Ziffern` aus der Liste, je einmal, Trenner `&` oder `;`; sonst undefined. */
function viewQueryKeys(search: string, allowedKeys: readonly string[]): ReadonlySet<string> | undefined {
  const keys = new Set<string>();
  if (!search) return keys;
  for (const parameter of search.slice(1).split(/[;&]/)) {
    const match = /^([A-Z]+)=(\d{1,12})$/.exec(parameter);
    if (!match || !allowedKeys.includes(match[1]) || keys.has(match[1])) return undefined;
    keys.add(match[1]);
  }
  return keys;
}

/**
 * GP7 F3 (fail closed): Was der ungekennzeichnete Lese-Transport auf dem LPIS-Ursprung lesen darf. Ohne Fragment und
 * entweder ohne Query oder nur mit einer Query, wie `readOnlyUrl` sie für Ansichtsrouten zulässt. Jede andere Query,
 * auch kodierte OIDC-Schlüssel, wird abgewiesen. Gekennzeichnete Rückleitungen prüft `isOidcReturn`.
 */
export function isReadableLpisUrl(value: string): boolean {
  const url = httpsUrl(value);
  return url?.origin === lpisOrigin && !hasFragment(url) && viewQueryKeys(url.search, examViewKeys) !== undefined;
}

export function readOnlyUrl(root: string, reference: string, page: ExplorationPage): string | undefined {
  const allowedRoot = getSessionRoot(root);
  const target = httpsUrl(reference, allowedRoot);
  if (!allowedRoot || !target || target.origin !== lpisOrigin || hasFragment(target)) {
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
  const keys = viewQueryKeys(target.search, page === "exam" ? examViewKeys : courseViewKeys);
  if (!keys) {
    return undefined;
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

/**
 * UI-3-H2 (OR-SHELL §2): Grenzen der App-Session `persist:wu`. Höchstens 12 Hauptschritte wie in der Probe
 * (`probeSession`); Zeitgrenze und Ruhefrist des versteckten Fensters ⚠️ ohne Messung am echten LPIS gewählt (P-001).
 */
export const appSession = {
  partition: "persist:wu",
  maxSteps: 12,
  /**
   * Gesamtfrist für `check`/`silentLogin` im versteckten Fenster = Höchstdauer der Login-Lease (`engineConfig.
   * loginMaxDuration`, OR-SESSION §3.2). Riegel D-191 R1 verbietet den Import der Engine-Konfiguration hier; die
   * Gleichheit prüft `session-zulassung.test.ts` (S7).
   */
  hiddenTimeoutMs: 30_000,
  /** Ruhe nach dem Laden ohne neuen Hauptschritt: die Seite wartet auf eine Eingabe (z. B. Microsoft-Login). */
  hiddenSettleMs: 3_000,
  /** Ruhe-Zeitlimit im sichtbaren Login-Fenster (OR-ERK1 §3): danach lauter Hinweis, kein Schließen. */
  loginIdleMs: 180_000,
  /** Einmalige Klick-Erlaubnis für einen Formular-POST (OR-POST §2, D-197): höchstens so lange nach dem Ausstellen. */
  submitPermitWindowMs: 3_000,
} as const;

const courseResourceTypes = new Set(["mainFrame", "subFrame", "stylesheet", "script", "image", "font"]);
const sessionArea = /^\/kdcs\/[a-z\d_-]+\/[a-z\d_-]+\//i;
/** L2 (OR-POST §2): Verbotsmuster wie die Klickprüfung (`element-facts.ts`); roh und dekodiert geprüft. */
const forbiddenToken = /abmeld|austrag|wldel|lvdel/i;

/** true, wenn der Text ein Verbotsmuster enthält; nicht dekodierbare %-Folgen gelten als verdächtig (fail closed). */
export function hasForbiddenAction(text: string): boolean {
  if (forbiddenToken.test(text)) return true;
  try {
    return forbiddenToken.test(decodeURIComponent(text.replace(/\+/g, " ")));
  } catch {
    return true;
  }
}

/** Gemeinsame Zielprüfung der Kurs-Tabs: LPIS-Ursprung, kein Fragment, keine OIDC-Query, kein Verbotsmuster. */
function courseTarget(value: string): URL | undefined {
  const url = httpsUrl(value);
  if (url?.origin !== lpisOrigin || hasFragment(url)) return undefined;
  const query = loginReturnQuery(url.search);
  if (query !== "none" && query !== "other") return undefined;
  return hasForbiddenAction(url.pathname + url.search) ? undefined : url;
}

/**
 * Netzfilter der Kurs-Tabs ohne Formular-POST (OR-SHELL §2, OR-POST §3, AC-17): nur GET auf das LPIS-Ziel nach
 * `courseTarget`, für Haupt- und Unterrahmen sowie Ressourcen der Seite; XHR/Fetch nur im Session-Bereich.
 * POST prüft `courseSubmitCheck` zusammen mit der einmaligen Klick-Erlaubnis (session-electron.cts).
 */
export function canLoadCourseRequest(value: string, method: string, resourceType: string): boolean {
  if (method !== "GET") return false;
  const url = courseTarget(value);
  if (!url) return false;
  return courseResourceTypes.has(resourceType) || (resourceType === "xhr" && sessionArea.test(url.pathname));
}

export type SubmitBlockReason =
  "resource-type" | "target" | "forbidden" | "body" | "no-permit" | "consumed" | "expired" | "method";

/**
 * Ziel eines Formular-POST aus einem Kurs-Tab (OR-POST §2): Haupt- oder Unterrahmen, LPIS-Ursprung, Session-Bereich,
 * ohne OIDC-Query und ohne Verbotsmuster. Ob eine Erlaubnis offen ist, prüft der Aufrufer.
 */
export function courseSubmitCheck(value: string, resourceType: string): "ok" | "resource-type" | "target" | "forbidden" {
  if (resourceType !== "mainFrame" && resourceType !== "subFrame") return "resource-type";
  const url = httpsUrl(value);
  if (url?.origin !== lpisOrigin || hasFragment(url) || !sessionArea.test(url.pathname)) return "target";
  const query = loginReturnQuery(url.search);
  if (query !== "none" && query !== "other") return "target";
  return hasForbiddenAction(url.pathname + url.search) ? "forbidden" : "ok";
}

/** PR-26 I2: die Uhr-Stichprobe aus H3 (`HEAD /` auf den LPIS-Ursprung, ohne Fenster) und sonst nichts. */
export function isClockProbeRequest(value: string, method: string): boolean {
  return method === "HEAD" && value === `${lpisOrigin}/`;
}

/** Klasse eines Ziels für die Zählung gesperrter Anfragen; nie die Adresse selbst. */
export function requestClass(value: string): "lpis" | "login" | "asset" | "other" {
  const url = URL.parse(value);
  if (!url) return "other";
  if (url.origin === lpisOrigin) return "lpis";
  if (entryHosts.has(url.hostname) || isAuthHost(url.hostname)) return "login";
  return isMicrosoftAssetHost(url.hostname) ? "asset" : "other";
}
