import type { ExplorationPage } from "../shared/exploration.js";

export const lpisEntry = "https://lpis.wu.ac.at/lpis";

const { origin: lpisOrigin, hostname: lpisHost } = new URL(lpisEntry);
const authHosts = new Set(["bach-id.wu.ac.at", "login.microsoftonline.com", "login.microsoft.com", "login.live.com"]);
const entryHosts = new Set(["short.wu.ac.at", "bach.wu.ac.at"]);
const assetHosts = new Set([
  "aadcdn.msauth.net", "aadcdn.msftauth.net", "aadcdn.msauthimages.net", "aadcdn.msftauthimages.net",
  "logincdn.msauth.net", "logincdn.msftauth.net",
]);
const loginResourceTypes = new Set(["stylesheet", "script", "image", "font"]);
const sessionPath = /^\/kdcs\/[a-z\d_-]+\/[a-z\d_-]+\/$/i;

export function isKnownExplorationHost(host: string): boolean {
  return host === lpisHost || entryHosts.has(host) || authHosts.has(host) || assetHosts.has(host);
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

export function canNavigateLogin(value: string): boolean {
  const url = httpsUrl(value);
  if (!url) {
    return false;
  }
  if (url.origin === lpisOrigin) {
    return isLpisLoginPath(url);
  }
  return entryHosts.has(url.hostname) || authHosts.has(url.hostname);
}

function isLpisLoginPath(url: URL): boolean {
  return !url.search && (url.pathname === "/lpis" || url.pathname === "/lpispd" || sessionPath.test(url.pathname));
}

export function canLoadLoginRequest(value: string, method: string, resourceType: string): boolean {
  const url = httpsUrl(value);
  if (!url) {
    return false;
  }
  if (url.origin === lpisOrigin) {
    return method === "GET" && (
      ((resourceType === "mainFrame" || resourceType === "subFrame") && isLpisLoginPath(url)) ||
      (resourceType === "image" && url.pathname === "/favicon.ico" && !url.search)
    );
  }
  if (entryHosts.has(url.hostname) || authHosts.has(url.hostname)) {
    return method === "GET" || (method === "POST" && authHosts.has(url.hostname));
  }
  return method === "GET" && loginResourceTypes.has(resourceType) && assetHosts.has(url.hostname);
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
