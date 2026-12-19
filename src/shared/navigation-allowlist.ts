const microsoftLoginHosts = new Set(["login.microsoftonline.com", "login.microsoft.com", "login.live.com"]);
const microsoftAssetHosts = new Set([
  "aadcdn.msauth.net", "aadcdn.msftauth.net", "aadcdn.msauthimages.net", "aadcdn.msftauthimages.net",
  "logincdn.msauth.net", "logincdn.msftauth.net",
]);

export function isMicrosoftLoginHost(host: string): boolean {
  return microsoftLoginHosts.has(host);
}

export function isMicrosoftAssetHost(host: string): boolean {
  return microsoftAssetHosts.has(host);
}

/** D-364: Familie für die Sperrdiagnose und ausgewählte Unterressourcen der Erkundung während des Logins.
 * Keine Freigabe für Navigation. Exakte Login- und Asset-Hosts prüft der Aufrufer zuerst.
 * Die letzten fünf Suffixe (Entra-Login und MFA) stammen aus der Microsoft-365-Endpunktliste, IDs 56 und 59,
 * https://learn.microsoft.com/en-us/microsoft-365/networking/urls-and-ip-address-ranges, abgerufen 19.12.2026.
 * Bewusst nicht enthalten, weil für den Login nicht belegt: office.net, msocdn.com, o365weve.com, aka.ms.
 */
const microsoftFamilySuffixes = [
  "microsoftonline.com", "microsoft.com", "live.com", "msauth.net", "msftauth.net", "msauthimages.net",
  "msftauthimages.net", "windows.net", "microsoftazuread-sso.com", "office.com", "msn.com", "azure.com",
  "microsoftonline-p.com", "microsoftonline-p.net", "msftidentity.com", "phonefactor.net", "msecnd.net",
];

export function microsoftFamilyKind(host: string): "ms-login-subdomain" | "ms-family" | "none" {
  for (const login of microsoftLoginHosts) {
    if (host.endsWith(`.${login}`)) return "ms-login-subdomain";
  }
  return microsoftFamilySuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)) ? "ms-family" : "none";
}

export type NavigationKind = "navigation" | "popup" | "resource";

type RefusalReason = "invalid-url" | "unsupported-scheme" | "requires-https" | "userinfo" | "port" | "asset-only" | "untrusted-host";

export type NavigationDecision =
  | { readonly action: "allow"; readonly reason: "trusted-host" | "trusted-asset-host" }
  | { readonly action: "open-external" | "block"; readonly reason: RefusalReason };

/** Ein erlaubtes Popup-Ziel wird in derselben View geladen. Der Handler unterbindet das neue Fenster. */
export function decideNavigation(value: string, kind: NavigationKind): NavigationDecision {
  const url = URL.parse(value);
  if (!url) {
    return { action: "block", reason: "invalid-url" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { action: "block", reason: "unsupported-scheme" };
  }
  // URL normalisiert Standardports und leere Userinfo weg. Die Autorität bewahrt diese Angabe.
  const authority = /^https?:\/\/([^/?#\\]+)(?=[/?#]|$)/i.exec(value)?.[1];
  if (!authority) {
    return { action: "block", reason: "invalid-url" };
  }
  const refuse = (reason: RefusalReason): NavigationDecision => ({
    action: kind === "popup" ? "open-external" : "block",
    reason,
  });
  if (url.protocol !== "https:") {
    return refuse("requires-https");
  }
  if (authority.includes("@") || url.username || url.password) {
    return refuse("userinfo");
  }
  const explicitPort = authority.startsWith("[") ? authority.includes("]:") : authority.includes(":");
  if (explicitPort || url.port) {
    return refuse("port");
  }

  const { hostname } = url;
  const wuHost = hostname.endsWith(".wu.ac.at") && hostname.split(".").every(Boolean);
  if (wuHost || isMicrosoftLoginHost(hostname)) {
    return { action: "allow", reason: "trusted-host" };
  }
  if (isMicrosoftAssetHost(hostname)) {
    return kind === "resource" ? { action: "allow", reason: "trusted-asset-host" } : refuse("asset-only");
  }
  return refuse("untrusted-host");
}
