import { afterEach, describe, expect, test } from "vitest";
import { installTestNetwork, testNetworkAllows, type AppLike, type SessionLike } from "../../src/main/test-netz.js";

/**
 * Testschalter Netzriegel (LB-CI2, D-077) mit Attrappen für `app` und `session`: greift nur bei gesetzter Variable und
 * nicht gepackter App; im Release-Build (`isPackaged`) und ohne Variable wird kein Handler registriert.
 */
type Listener = (details: { url: string }, decide: (response: { cancel?: boolean }) => void) => void;

function fakeSession() {
  const registered: Listener[] = [];
  const session = {
    webRequest: {
      onBeforeRequest(...args: unknown[]) {
        registered.push((typeof args[0] === "function" ? args[0] : args[1]) as Listener);
      },
    },
  };
  /** Was Electron mit der Anfrage täte: der zuletzt registrierte Listener entscheidet. */
  const request = (url: string) => {
    const listener = registered.at(-1);
    if (!listener) {
      return "ohne Handler";
    }
    let decision: { cancel?: boolean } | undefined;
    listener({ url }, (response) => {
      decision = response;
    });
    return decision?.cancel ? "abgebrochen" : "erlaubt";
  };
  return { session: session as SessionLike & typeof session, registered, request };
}

function fakeApp(isPackaged: boolean, alreadyReady = false) {
  const created: ((session: SessionLike) => void)[] = [];
  const switches: (readonly [string, string?])[] = [];
  const resolver: unknown[] = [];
  let isReady = alreadyReady;
  let ready: () => void = () => undefined;
  const whenReady = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const app: AppLike = {
    isPackaged,
    commandLine: {
      appendSwitch(name, value) {
        switches.push(value === undefined ? [name] : [name, value]);
      },
    },
    isReady: () => isReady,
    configureHostResolver(options) {
      resolver.push(options);
    },
    on(_event, listener) {
      created.push(listener);
    },
    whenReady: () => whenReady,
  };
  return { app, created, switches, resolver, ready: async () => { isReady = true; ready(); await whenReady; await Promise.resolve(); } };
}

afterEach(() => {
  globalThis.__platzhirschTestnetz = undefined;
});

describe("Testschalter PLATZHIRSCH_TESTNETZ (D-077)", () => {
  test("Variable gesetzt, nicht gepackt → Standard-Session gesperrt außer file/devtools/Loopback, Abbrüche gezählt", async () => {
    const { app, ready } = fakeApp(false);
    const standard = fakeSession();
    const state = installTestNetwork(app, { defaultSession: standard.session }, { PLATZHIRSCH_TESTNETZ: "sperren" });
    expect(state).not.toBeNull();
    await ready();
    expect(standard.registered).toHaveLength(1);
    const cases = {
      "https://lpis.wu.ac.at/lpis": "abgebrochen",
      "https://login.microsoftonline.com/": "abgebrochen",
      "http://riegel-probe.invalid/": "abgebrochen",
      "http://127.0.0.1.example.invalid/": "abgebrochen",
      "ws://127.0.0.1:9222/": "abgebrochen",
      "data:text/html,x": "abgebrochen",
      "file:///app/renderer/index.html": "erlaubt",
      "devtools://devtools/bundled/inspector.html": "erlaubt",
      "http://127.0.0.1:5173/": "erlaubt",
      "https://localhost/": "erlaubt",
    };
    expect(Object.fromEntries(Object.keys(cases).map((url) => [url, standard.request(url)]))).toEqual(cases);
    expect(state?.blocked).toEqual(Object.entries(cases).filter(([, outcome]) => outcome === "abgebrochen").map(([url]) => url));
    expect(globalThis.__platzhirschTestnetz).toBe(state);
  });

  test("später erzeugte Session (Erkundungs-Partition): Riegel vor dem App-Listener, Abbruch gewinnt", async () => {
    const { app, created, ready } = fakeApp(false);
    const standard = fakeSession();
    const state = installTestNetwork(app, { defaultSession: standard.session }, { PLATZHIRSCH_TESTNETZ: "sperren" });
    await ready();
    const partition = fakeSession();
    for (const listener of created) {
      listener(partition.session);
    }
    expect(state?.sessions).toBe(2);
    // Die App registriert danach ihren eigenen Listener, der LPIS im Login-Fenster erlauben würde.
    const seen: string[] = [];
    partition.session.webRequest.onBeforeRequest((details: { url: string }, decide: (response: { cancel?: boolean }) => void) => {
      seen.push(details.url);
      decide({ cancel: details.url.includes("verboten-durch-app") });
    });
    // Der App-Listener ersetzt den Riegel nicht: registriert bleibt die Hülle.
    expect(partition.registered).toHaveLength(1);
    expect(partition.request("https://lpis.wu.ac.at/lpis")).toBe("abgebrochen");
    expect(partition.request("http://127.0.0.1:4000/ok")).toBe("erlaubt");
    expect(partition.request("http://127.0.0.1:4000/verboten-durch-app")).toBe("abgebrochen");
    expect(seen).toEqual(["http://127.0.0.1:4000/ok", "http://127.0.0.1:4000/verboten-durch-app"]);
    expect(state?.blocked).toEqual(["https://lpis.wu.ac.at/lpis"]);
    // Filter der App wird beachtet; `null` entfernt den App-Listener, der Riegel bleibt.
    partition.session.webRequest.onBeforeRequest({ urls: ["http://127.0.0.1:4000/nur/*"] }, (_details: unknown, decide: (r: { cancel?: boolean }) => void) => decide({ cancel: true }));
    expect(partition.request("http://127.0.0.1:4000/nur/x")).toBe("abgebrochen");
    expect(partition.request("http://127.0.0.1:4000/anders")).toBe("erlaubt");
    partition.session.webRequest.onBeforeRequest(null);
    expect(partition.request("http://127.0.0.1:4000/nur/x")).toBe("erlaubt");
    expect(partition.request("https://riegel-probe.invalid/")).toBe("abgebrochen");
    // Dieselbe Session doppelt gemeldet: nur einmal umschlossen.
    for (const listener of created) {
      listener(partition.session);
    }
    expect(state?.sessions).toBe(2);
  });

  test.each([
    { name: "Release-Build (isPackaged true), Variable gesetzt", isPackaged: true, env: { PLATZHIRSCH_TESTNETZ: "sperren" } },
    { name: "nicht gepackt, ohne Variable", isPackaged: false, env: {} },
    { name: "nicht gepackt, anderer Wert", isPackaged: false, env: { PLATZHIRSCH_TESTNETZ: "1" } },
  ])("$name → kein Handler, kein session-created-Listener", async ({ isPackaged, env }) => {
    const { app, created, switches, resolver, ready } = fakeApp(isPackaged);
    const standard = fakeSession();
    let asked = false;
    const partition = fakeSession();
    const fromPartition = () => partition.session;
    const sessions = {
      get defaultSession() {
        asked = true;
        return standard.session;
      },
      fromPartition,
    };
    const state = installTestNetwork(app, sessions, env);
    await ready();
    expect(state).toBeNull();
    expect(created).toHaveLength(0);
    expect(asked).toBe(false);
    expect(standard.registered).toHaveLength(0);
    expect(standard.request("https://lpis.wu.ac.at/lpis")).toBe("ohne Handler");
    expect(sessions.fromPartition).toBe(fromPartition);
    expect(switches).toEqual([]);
    expect(resolver).toEqual([]);
    expect(partition.registered).toHaveLength(0);
    expect(globalThis.__platzhirschTestnetz).toBeUndefined();
  });

  test("Nachtrag D-077: vom bestehenden Riegel der App abgebrochene Anfrage bleibt mit Schalter abgebrochen; Schalter gibt nie frei", async () => {
    const { app, ready } = fakeApp(false);
    const standard = fakeSession();
    const partition = fakeSession();
    const sessions = { defaultSession: standard.session, fromPartition: (_name: string) => partition.session };
    const state = installTestNetwork(app, sessions, { PLATZHIRSCH_TESTNETZ: "sperren" });
    await ready();
    // Wie attachExploration: Session holen, sofort den eigenen Riegel registrieren (Navigations-Allowlist).
    const created = sessions.fromPartition("persist:wu-erkundung");
    expect(created).toBe(partition.session);
    expect(partition.registered).toHaveLength(1);
    const appSeen: string[] = [];
    created.webRequest.onBeforeRequest((details: { url: string }, decide: (response: { cancel?: boolean }) => void) => {
      appSeen.push(details.url);
      // Bestehender Riegel: erlaubt nur LPIS-Login und eine lokale Leseadresse, bricht alles andere ab.
      decide({ cancel: !(details.url === "https://lpis.wu.ac.at/lpis" || details.url === "http://127.0.0.1:4000/lesen") });
    });
    // Die Hülle bleibt der einzige registrierte Listener: der App-Handler ist nicht überschrieben, sondern kombiniert.
    expect(partition.registered).toHaveLength(1);
    const outcome = (url: string) => partition.request(url);
    // Vom App-Riegel abgebrochen, vom Schalter erlaubt (Loopback) → bleibt abgebrochen.
    expect(outcome("http://127.0.0.1:4000/anderes")).toBe("abgebrochen");
    expect(outcome("file:///etc/hosts")).toBe("abgebrochen");
    // Vom App-Riegel erlaubt, vom Schalter abgebrochen → abgebrochen (LPIS verlässt den Runner nicht).
    expect(outcome("https://lpis.wu.ac.at/lpis")).toBe("abgebrochen");
    // Von beiden erlaubt → erlaubt.
    expect(outcome("http://127.0.0.1:4000/lesen")).toBe("erlaubt");
    // Von beiden abgebrochen → abgebrochen.
    expect(outcome("https://riegel-probe.invalid/")).toBe("abgebrochen");
    expect(appSeen).toEqual(["http://127.0.0.1:4000/anderes", "file:///etc/hosts", "http://127.0.0.1:4000/lesen"]);
    expect(state?.blocked).toEqual(["https://lpis.wu.ac.at/lpis", "https://riegel-probe.invalid/"]);
  });

  test("Reihenfolge: fromPartition/fromPath liefern nur geschützte Sessions, auch vor session-created", async () => {
    const { app } = fakeApp(false);
    const partition = fakeSession();
    const path = fakeSession();
    const sessions = {
      get defaultSession(): SessionLike {
        throw new Error("vor whenReady nicht lesbar");
      },
      fromPartition: (_name: string) => partition.session,
      fromPath: (_name: string) => path.session,
    };
    const state = installTestNetwork(app, sessions, { PLATZHIRSCH_TESTNETZ: "sperren" });
    // Noch vor whenReady und ohne session-created: die Session ist beim Zurückgeben schon umschlossen.
    expect(sessions.fromPartition("a").webRequest).toBe(partition.session.webRequest);
    expect(partition.registered).toHaveLength(1);
    sessions.fromPath("/tmp/x");
    expect(path.registered).toHaveLength(1);
    expect(state?.sessions).toBe(2);
    sessions.fromPartition("a");
    expect(state?.sessions).toBe(2);
  });

  test("Nachtrag 3: zweite Schicht vor ready – host-resolver-rules und dns-prefetch-disable, nach ready DoH aus", async () => {
    const { app, switches, resolver, ready } = fakeApp(false);
    const standard = fakeSession();
    installTestNetwork(app, { defaultSession: standard.session }, { PLATZHIRSCH_TESTNETZ: "sperren" });
    // Sofort beim Aufruf, also vor ready (main.cts ruft auf oberster Ebene auf).
    expect(switches).toEqual([
      ["host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
      ["dns-prefetch-disable"],
    ]);
    expect(resolver).toEqual([]);
    await ready();
    expect(resolver).toEqual([{ secureDnsMode: "off" }]);
  });

  test("Nachtrag 3: Aufruf erst nach ready → lauter Fehler, kein still wirkungsloser Switch (L5)", () => {
    const { app, switches } = fakeApp(false, true);
    expect(() => installTestNetwork(app, { defaultSession: fakeSession().session }, { PLATZHIRSCH_TESTNETZ: "sperren" }))
      .toThrow(/vor app.ready/);
    expect(switches).toEqual([]);
    expect(globalThis.__platzhirschTestnetz).toBeUndefined();
  });

  test("testNetworkAllows: ungültige URL und fremde Schemata sind nicht erlaubt", () => {
    expect(testNetworkAllows("kein url")).toBe(false);
    expect(testNetworkAllows("chrome://gpu")).toBe(false);
    expect(testNetworkAllows("https://localhost.example.invalid/")).toBe(false);
  });
});
