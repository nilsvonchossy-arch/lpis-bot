import { classify } from "../core/lpis/classify.js";
import type { AlertObservation, ProbeObservation, ProbeResult } from "../shared/exploration.js";
import type { BlockedRequest, HostClass, Vocabulary } from "../shared/exploration-schema.js";
import { isMicrosoftAssetHost, isMicrosoftLoginHost } from "../shared/navigation-allowlist.js";
import {
  isKnownExplorationHost, kdcsShape, loginReturnQuery, lpisEntry, lpisPathClass, queryDiagnosis, sameKdcsSession,
} from "./exploration-policy.js";

const email = /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+(?:@|%40|&#0*64;|&#x0*40;)[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu;
const studentId = /(?<![\p{L}\p{N}])h?\d{7,8}(?![\p{L}\p{N}])/giu;
const sessionPath = /\/kdcs\/[^/\s"'<>?#]+\/[^/\s"'<>?#]+(?=\/|[\s"'<>?#]|$)/giu;
const tenant = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;
const studentHost = /(?:^|\.)h?\d{7,8}(?:\.|$)/i;
const maskedHostLabel = /^<host-(?:lv|spp|id)?[1-9]\d*>$/;
type HostLabelMask = (label: string) => string;

const reportConfig = {
  publicHostSuffix: ".wu.ac.at",
  // Häufige Registry-Ebenen unter Länder-Endungen. Unbekannte Muster behalten nur die letzten zwei Labels.
  countryRegistryLabels: new Set(["ac", "co", "com", "edu", "go", "gov", "gv", "mil", "ne", "net", "or", "org"]),
  privateSuffixes: new Set(["github.io", "azurewebsites.net", "sharepoint.com", "onmicrosoft.com", "vercel.app", "netlify.app", "pages.dev"]),
  loginPathParts: new Set(["lpis", "lpispd", "common", "organizations", "consumers", "oauth2", "v2.0", "authorize", "login", "saml2", "wsfed", "GetCredentialType"]),
  loginQueryKeys: new Set([
    "client_id", "redirect_uri", "response_type", "response_mode", "scope", "state", "nonce", "code", "code_challenge",
    "code_challenge_method", "login_hint", "domain_hint", "prompt", "max_age", "claims", "session_state", "error",
    "error_description", "error_uri", "client-request-id", "sso_reload", "SAMLRequest", "SAMLResponse", "RelayState",
    "wa", "wtrealm", "wctx", "wreply", "SPP", "ASPP", "LV", "GP",
  ]),
};

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function maskHostNumbers(identifiers: ReadonlyMap<string, string>, fallback: Map<string, number>): HostLabelMask {
  return (label) => {
    if (maskedHostLabel.test(label) || !/\d/.test(label)) return label;
    const labelled = /^(lv|spp|id)[-_]?\d/.exec(label)?.[1];
    const types = labelled ? [labelled] : ["lv", "spp", "id"];
    for (const [digits] of label.matchAll(/\d+/g)) {
      const number = digits.replace(/^0+(?=\d)/, "");
      for (const type of types) {
        const token = identifiers.get(`${type}:${number}`);
        if (token) return `<host-${token}>`;
      }
    }
    const assigned = fallback.get(label) ?? fallback.size + 1;
    fallback.set(label, assigned);
    return `<host-${assigned}>`;
  };
}

export function anonymizeHost(value: string, mask?: HostLabelMask): string {
  const host = value.toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  const tld = labels.at(-1) ?? "";
  if (labels.length < 2 || !/^[a-z]{2,}$/.test(tld) ||
    !labels.every((label) => maskedHostLabel.test(label) || /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/.test(label)) ||
    /^(?:local|localhost|test|internal|onion)$/.test(tld)) {
    return "HOST-MASKIERT";
  }
  const applyMask = (name: string) => mask ? name.split(".").map(mask).join(".") : name;
  if (!tenant.test(host) && !studentHost.test(host) && (isKnownExplorationHost(host) || host.endsWith(reportConfig.publicHostSuffix))) {
    return applyMask(host);
  }
  const suffix = labels.slice(-2).join(".");
  if (reportConfig.privateSuffixes.has(suffix)) {
    return applyMask(suffix);
  }
  const countryRegistry = tld.length === 2 && reportConfig.countryRegistryLabels.has(labels[labels.length - 2]);
  const domain = labels.slice(countryRegistry ? -3 : -2).join(".");
  return tenant.test(domain) || studentHost.test(domain) || domain.endsWith(".wu.ac.at")
    ? "HOST-MASKIERT" : applyMask(domain);
}

export function anonymizeLoginUrl(value: string, mask?: HostLabelMask): string | undefined {
  // Platzhalter aus einem früheren Export sind keine gültigen DNS-Namen.
  const stored = /^(https?:\/\/)([^/?#\\]+)(.*)$/i.exec(value);
  const storedHost = stored?.[2].split(".").some((label) => maskedHostLabel.test(label)) ? stored?.[2] : undefined;
  const url = URL.parse(storedHost && stored ? `${stored[1]}placeholder.invalid${stored[3]}` : value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return undefined;
  }
  const path = url.pathname.replace(sessionPath, "/kdcs/INSTANZ/SESSION").split("/");
  const sessionPrefix = path[1] === "kdcs" && path[2] === "INSTANZ" && path[3] === "SESSION";
  const safePath = path.map((part, index) => {
    if (!part || (sessionPrefix && index < 4) || reportConfig.loginPathParts.has(part)) return part;
    return tenant.test(part) || part === "TENANT" ? "TENANT" : "PFAD";
  }).join("/");
  const unknownKeys = new Map<string, number>();
  const names = Array.from(url.searchParams.keys(), (key) => {
    if (reportConfig.loginQueryKeys.has(key)) return `${key}=WERT`;
    const number = unknownKeys.get(key) ?? unknownKeys.size + 1;
    unknownKeys.set(key, number);
    return `k${number}=WERT`;
  });
  return `${url.protocol}//${anonymizeHost(storedHost ?? url.hostname, mask)}${safePath}${names.length ? `?${names.join("&")}` : ""}`;
}

export function observeProbe(
  result: ProbeResult, loginAtMs: number, startedAtMs: number, elapsedMs: number,
  previousPath: string | undefined, currentPath: string | undefined,
): ProbeObservation {
  return {
    result,
    minutesSinceLogin: Math.round(Math.max(0, startedAtMs - loginAtMs) / 60) / 1000,
    durationS: Math.max(0, Math.round(elapsedMs / 1000)),
    sessionPathChanged: previousPath !== undefined && currentPath !== undefined && previousPath !== currentPath,
  };
}

/**
 * Hostklasse für den Export v3 (D-093): Der Hostname selbst wird nie gespeichert. Die WU-Einstiegs- und Auth-Hosts
 * spiegeln exploration-policy.ts (dort nicht exportiert, nur lesend genutzt); jeder andere *.wu.ac.at-Host, auch ein
 * Diensthost mit LV-Nummer, ist `wu-other`.
 */
export function hostClass(hostname: string): HostClass {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === new URL(lpisEntry).hostname) return "lpis";
  if (host === "short.wu.ac.at" || host === "bach.wu.ac.at") return "wu-entry";
  if (host === "bach-id.wu.ac.at") return "wu-auth";
  if (host === "wu.ac.at" || host.endsWith(".wu.ac.at")) return "wu-other";
  if (isMicrosoftLoginHost(host)) return "microsoft-login";
  if (isMicrosoftAssetHost(host)) return "microsoft-asset";
  return "other";
}

/**
 * OR-ERK1 §4: feste Microsoft-Familie für die Diagnose gesperrter Anfragen der Hostklasse `other` (nur als Klasse im
 * Export). Einzige Stelle dieser Liste; sie gibt nichts frei.
 */
const microsoftFamilySuffixes = [
  "microsoftonline.com", "microsoft.com", "live.com", "msauth.net", "msftauth.net", "msauthimages.net",
  "msftauthimages.net", "windows.net", "microsoftazuread-sso.com", "office.com", "msn.com", "azure.com",
];
const blockedResources: ReadonlySet<string> = new Set<Vocabulary["blockedResources"][number]>([
  "mainFrame", "subFrame", "script", "stylesheet", "image", "font", "xhr", "fetch",
]);

/** Art eines `other`-Hosts: Subdomain eines Microsoft-Login-Hosts, sonst Microsoft-Familie, sonst none. */
function otherKind(host: string): BlockedRequest["otherKind"] {
  const labels = host.split(".");
  for (let index = 1; index < labels.length - 1; index++) {
    if (isMicrosoftLoginHost(labels.slice(index).join("."))) return "ms-login-subdomain";
  }
  return microsoftFamilySuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)) ? "ms-family" : "none";
}

/** Quelle einer Sperre und Hostklasse des vorigen Hauptschritts (OR-ERK3 §3). */
export interface BlockedContext {
  readonly source: BlockedRequest["source"];
  readonly after: BlockedRequest["after"];
  /** OR-ERK4 §2: Segmente S1/S2 der letzten zugelassenen Rückleitung, nur zum Vergleich (`sameSession`), nie im Export. */
  readonly session?: readonly [string, string];
}

/**
 * Diagnose einer gesperrten Anfrage (OR-ERK1 §4, OR-ERK3 §3): nur Auswahlwerte, nie Host, Pfad, Query oder Werte.
 * `count` ergänzt der Aufrufer. Unbekannte Ressourcentypen werden `other`; Methode `GET`/`POST`, `unknown` (Quelle
 * kennt sie nicht, z. B. Navigations-Guard), sonst `other`. `kdcsShape` nur bei `lpisPath kdcs-other`. Eine ungültige
 * Adresse liefert nichts.
 */
type FineFields = "queryKeys" | "queryKeyShape" | "queryValueShape" | "queryForbidden" | "sameSession";

export function blockedDiagnosis(
  value: string, method: string, resourceType: string, context: BlockedContext,
): Omit<BlockedRequest, "count" | FineFields> | undefined {
  const url = URL.parse(value);
  if (!url?.hostname) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const kind = hostClass(host);
  const lpisPath = kind === "lpis" ? lpisPathClass(url.href) : "n-a";
  return {
    hostClass: kind,
    resource: blockedResources.has(resourceType) ? resourceType as BlockedRequest["resource"] : "other",
    method: method === "GET" || method === "POST" || method === "unknown" ? method : "other",
    source: context.source,
    lpisPath,
    kdcsShape: lpisPath === "kdcs-other" ? kdcsDiagnosis(url.pathname) : "n-a",
    query: kind === "lpis" ? loginReturnQuery(url.search) : "n-a",
    otherKind: kind === "other" ? otherKind(host) : "n-a",
    after: context.after,
  };
}

/**
 * Form eines `kdcs-other`-Pfads für die Diagnose. `session` (zwei Segmente mit Schrägstrich, aber Zeichen außerhalb des
 * strengen Session-Musters, z. B. Punkt oder Tilde) erscheint als `bad-chars`, weil `kdcs-other` sonst `session` wäre.
 */
function kdcsDiagnosis(pathname: string): BlockedRequest["kdcsShape"] {
  const shape = kdcsShape(pathname) ?? "bad-chars";
  return shape === "session" ? "bad-chars" : shape;
}

export function observeAlert(alert: string): AlertObservation {
  // Ein passiv gelesener Alert lässt sich keiner Zielzeile für eine Anmeldung zuordnen.
  const result = classify({ alert, button: null, status: null, pageChanged: false });
  return result.kind === "WAITLISTED"
    ? { category: result.kind, ruleId: "alert-waitlist" }
    : { category: "UNCLEAR", ruleId: "alert-insufficient-evidence" };
}

export function anonymize(value: string, names: readonly string[] = []): string {
  const variants = new Set<string>();
  for (const name of names) {
    const normalized = name.trim().replace(/\s+/gu, " ");
    if (normalized) {
      variants.add(normalized);
      variants.add(normalized.replaceAll("&", "&amp;").replaceAll("'", "&#39;"));
    }
  }
  const safe = value.normalize("NFC").replace(email, "EMAIL").replace(sessionPath, "/kdcs/INSTANZ/SESSION")
    .replace(studentId, "MATRIKELNUMMER");
  if (variants.size === 0) {
    return safe;
  }
  const namesPattern = [...variants].sort((a, b) => b.length - a.length)
    .map((name) => escapeRegex(name.normalize("NFC")).replaceAll(" ", "\\s+")).join("|");
  return safe.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${namesPattern})(?![\\p{L}\\p{N}])`, "giu"), "NAME");
}

/**
 * Diagnose v6 (OR-ERK4 §2): die v5-Diagnose plus feine Query-Diagnose (nur bei `query other`, nur Klassen, nie
 * Schlüssel oder Werte) und `sameSession` (nur bei `kdcs-other`, Vergleich mit den Segmenten der Rückleitung).
 */
export function blockedDiagnosisV6(
  value: string, method: string, resourceType: string, context: BlockedContext,
): Omit<BlockedRequest, "count"> | undefined {
  const base = blockedDiagnosis(value, method, resourceType, context);
  if (!base) return undefined;
  const url = new URL(value);
  const fine = base.query === "other"
    ? queryDiagnosis(url.search)
    : { queryKeys: "n-a", queryKeyShape: "n-a", queryValueShape: "n-a", queryForbidden: "n-a" } as const;
  const { otherKind, after, ...head } = base;
  return {
    ...head, ...fine,
    sameSession: base.lpisPath === "kdcs-other" ? sameKdcsSession(url.href, context.session) : "n-a",
    otherKind, after,
  };
}
