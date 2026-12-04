/**
 * Testschalter Netzriegel für Electron-Tests (LB-CI2, D-077, P-001). Nur wenn `PLATZHIRSCH_TESTNETZ=sperren` gesetzt ist
 * UND die App nicht gepackt ist (`app.isPackaged === false`), bricht jede Session der App jede Anfrage ab außer `file:`,
 * `devtools:` und `http(s)://127.0.0.1` bzw. `localhost`. Im Release-Build (`isPackaged === true`) ist der Schalter
 * wirkungslos: Es wird kein Handler registriert.
 *
 * Electron erlaubt je Session nur einen `onBeforeRequest`-Listener; ein späterer ersetzt den früheren. Deshalb ersetzt der
 * Riegel `webRequest.onBeforeRequest` der Session durch eine Hülle: Der Riegel entscheidet zuerst (Abbruch gewinnt),
 * erst erlaubte Anfragen gehen an den Listener der App (z. B. den der Erkundungs-Partition). Abbrüche werden gezählt und
 * sind für Tests im Hauptprozess unter `globalThis.__platzhirschTestnetz` lesbar (`application.evaluate`).
 */
export const testNetworkVariable = "PLATZHIRSCH_TESTNETZ";

interface RequestDetails {
  readonly url: string;
}
type Decide = (response: { cancel?: boolean }) => void;
type Listener = (details: RequestDetails, decide: Decide) => void;
interface Filter {
  readonly urls: readonly string[];
}

export interface WebRequestLike {
  onBeforeRequest(...args: unknown[]): void;
}
export interface SessionLike {
  readonly webRequest: WebRequestLike;
}
export interface AppLike {
  readonly isPackaged: boolean;
  readonly commandLine: { appendSwitch(name: string, value?: string): void };
  isReady(): boolean;
  configureHostResolver(options: { secureDnsMode?: "off" | "automatic" | "secure" }): void;
  on(event: "session-created", listener: (session: SessionLike) => void): unknown;
  whenReady(): Promise<unknown>;
}

/**
 * Zweite Schicht (Nachtrag 3, D-077): Der CI-Runner hat echtes Internet; die Gegenprobe darf nicht an einer Schicht hängen.
 * `host-resolver-rules` lässt jede Namensauflösung außer 127.0.0.1/localhost scheitern – im Netzwerkdienst gilt das für
 * jede Auflösung, also auch für DNS-Prefetch, Preconnect und DNS-over-HTTPS. Electron 42 bietet keine Session- oder
 * WebPreferences-Einstellung für DNS-Prefetching; deshalb zusätzlich der Chromium-Switch `dns-prefetch-disable`
 * (Chrome-Schicht, Wirkung in Electron nicht garantiert – die Resolver-Regel ist der eigentliche Riegel) und nach
 * `ready` `configureHostResolver({ secureDnsMode: "off" })` gegen DoH-Anfragen.
 */
export const testNetworkSwitches: readonly (readonly [string, string?])[] = [
  ["host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  ["dns-prefetch-disable"],
];
export interface SessionModuleLike {
  /** Erst nach `whenReady` gelesen (vorher wirft Electron). */
  readonly defaultSession: SessionLike;
  fromPartition?(partition: string, options?: object): SessionLike;
  fromPath?(path: string, options?: object): SessionLike;
}

export interface TestNetworkState {
  /** Abgebrochene URLs in Reihenfolge. */
  readonly blocked: string[];
  /** Anzahl der Sessions, deren Anfragen der Riegel prüft. */
  sessions: number;
}

declare global {
  var __platzhirschTestnetz: TestNetworkState | undefined;
}

/** Erlaubt: `file:`, `devtools:`, `http(s)` nur zu 127.0.0.1/localhost. */
export function testNetworkAllows(value: string): boolean {
  const url = URL.parse(value);
  if (!url) {
    return false;
  }
  if (url.protocol === "file:" || url.protocol === "devtools:") {
    return true;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

/** Chromium-URL-Muster (`<all_urls>`, `*://host/*` …) als einfacher Glob. */
function matchesFilter(filter: Filter | undefined, url: string): boolean {
  if (!filter) {
    return true;
  }
  return filter.urls.some((pattern) => pattern === "<all_urls>" ||
    new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(url));
}

function isFilter(value: unknown): value is Filter {
  return typeof value === "object" && value !== null && "urls" in value && Array.isArray(value.urls);
}

function guardSession(session: SessionLike, state: TestNetworkState): void {
  const webRequest = session.webRequest;
  const original = webRequest.onBeforeRequest.bind(webRequest);
  let app: { readonly listener: Listener; readonly filter: Filter | undefined } | null = null;
  const combined: Listener = (details, decide) => {
    if (!testNetworkAllows(details.url)) {
      state.blocked.push(details.url);
      decide({ cancel: true });
      return;
    }
    if (app && matchesFilter(app.filter, details.url)) {
      app.listener(details, decide);
      return;
    }
    decide({});
  };
  original(combined);
  state.sessions += 1;
  // Spätere Registrierungen der App (mit oder ohne Filter, oder `null` zum Entfernen) landen hinter dem Riegel.
  webRequest.onBeforeRequest = (...args: unknown[]) => {
    const [first, second] = args;
    const filter = isFilter(first) ? first : undefined;
    const listener = (filter ? second : first) as Listener | null | undefined;
    app = typeof listener === "function" ? { listener, filter } : null;
  };
}

/**
 * Installiert den Riegel, falls Variable gesetzt und App nicht gepackt; sonst geschieht nichts (Rückgabe `null`).
 *
 * Der Riegel sperrt nur zusätzlich, er gibt nie etwas frei (Nachtrag D-077): Ein bestehender Handler der App
 * (z. B. die Navigations-Allowlist der Erkundung) entscheidet weiter, abgebrochen wird, wenn einer von beiden abbricht.
 * Electron bietet keine Möglichkeit, einen schon registrierten `onBeforeRequest`-Handler auszulesen; deshalb muss die Hülle
 * vor jedem App-Handler stehen. Das sichert die Reihenfolge: `session.fromPartition`/`fromPath` werden umschlossen, so
 * dass jede Session geschützt ist, bevor App-Code sie erhält; `session-created` deckt intern erzeugte Sessions ab;
 * die Standard-Session wird in `whenReady` vor den Handlern anderer Module geschützt (Aufruf ganz oben in main.cts).
 */
export function installTestNetwork(app: AppLike, sessions: SessionModuleLike, env: Readonly<Record<string, string | undefined>>): TestNetworkState | null {
  if (env[testNetworkVariable] !== "sperren" || app.isPackaged) {
    return null;
  }
  // Switches wirken nur vor `ready`; ein späterer Aufruf wäre still wirkungslos → laut scheitern (L5).
  if (app.isReady()) {
    throw new Error("installTestNetwork muss vor app.ready laufen (host-resolver-rules)");
  }
  for (const [name, value] of testNetworkSwitches) {
    if (value === undefined) {
      app.commandLine.appendSwitch(name);
    } else {
      app.commandLine.appendSwitch(name, value);
    }
  }
  const state: TestNetworkState = { blocked: [], sessions: 0 };
  const guarded = new WeakSet<SessionLike>();
  const guard = (session: SessionLike) => {
    if (!guarded.has(session)) {
      guarded.add(session);
      guardSession(session, state);
    }
  };
  for (const factory of ["fromPartition", "fromPath"] as const) {
    const original = sessions[factory]?.bind(sessions);
    if (original) {
      sessions[factory] = (name: string, options?: object) => {
        const created = original(name, options);
        guard(created);
        return created;
      };
    }
  }
  app.on("session-created", guard);
  void app.whenReady().then(() => {
    app.configureHostResolver({ secureDnsMode: "off" });
    guard(sessions.defaultSession);
  });
  globalThis.__platzhirschTestnetz = state;
  return state;
}
