/**
 * Ziel der HTTP-Date-Messung (D-037 Auflage 2): Gemessen wird gegen denselben Host (Ursprung aus Schema, Host
 * und Port) und mit derselben Anfrageart (HTTP(S)-Anfrage an den LPIS-Webserver, kein NTP, kein anderer Host)
 * wie der Reload beim Feuern. Sonst gilt die gemessene Serveruhr und Laufzeit nicht für den Reload.
 * Methode `HEAD /` nach 04 §4.2: kein Seitenaufbau bei 12–20 Stichproben (L3).
 */
export interface ClockProbe {
  readonly origin: string;
  readonly method: "HEAD";
  readonly path: "/";
}

function originOf(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RangeError("Clock probe needs an http(s) URL");
  }
  return parsed.origin;
}

/** Messziel für einen Auftrag: derselbe Ursprung wie die Kurs-URL, die beim Feuern neu geladen wird. */
export function clockProbeFor(fireUrl: string): ClockProbe {
  return { origin: originOf(fireUrl), method: "HEAD", path: "/" };
}

/** true, wenn der Reload dieselbe Gegenstelle trifft wie die Messung. */
export function probeMatches(probe: ClockProbe, fireUrl: string): boolean {
  return originMatches(probe.origin, fireUrl);
}

/** true, wenn `fireUrl` denselben Ursprung (Schema, Host, Port) hat wie `origin`. */
export function originMatches(origin: string, fireUrl: string): boolean {
  try {
    return originOf(fireUrl) === origin;
  } catch {
    return false;
  }
}

/** Volle URL der Messanfrage. */
export function probeUrl(probe: ClockProbe): string {
  return `${probe.origin}${probe.path}`;
}
