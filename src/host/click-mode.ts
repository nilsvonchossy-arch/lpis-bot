/**
 * Klickmodus des Hosts (OR-HOST §2, PR-28 G9, UI-3-H4-N1). `fake` nur, wenn beide Bedingungen gelten:
 * `PLATZHIRSCH_TESTNETZ=sperren` ist gesetzt **und** die Basis-URL der Aufträge ist eine Loopback-Adresse
 * (127.0.0.1, ::1, localhost), also fakelpis. In jedem anderen Fall `live`. „Ungepackt“ ist kein Kriterium (unter Weg B
 * läuft die App ungepackt). Reine Funktion: kein Electron, kein Netz.
 */
import type { ClickMode } from "../core/lpis/click-signatures.js";
import { testNetworkVariable } from "../main/test-netz.js";

const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** true nur für http(s)-URLs mit Loopback-Host; alles Unlesbare gilt als nicht Loopback. */
export function isLoopbackUrl(baseUrl: string | null | undefined): boolean {
  if (typeof baseUrl !== "string") return false;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" &&
    loopbackHosts.has(url.hostname.toLowerCase());
}

export function resolveClickMode(env: Readonly<Record<string, string | undefined>>, baseUrl: string | null | undefined): ClickMode {
  return env[testNetworkVariable] === "sperren" && isLoopbackUrl(baseUrl) ? "fake" : "live";
}
