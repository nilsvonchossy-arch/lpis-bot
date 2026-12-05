import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { inspectionScript } from "../../src/core/lpis/exploration-dom.js";
import { createStructureCollector, type CollectedPage } from "../../src/core/lpis/exploration-structure.js";
import { limits, vocabulary } from "../../src/shared/exploration-schema.js";
import {
  canLoadLoginRequest, canNavigateLogin, chromeUserAgent, getSessionRoot, isLoginReturnQuery, isOidcErrorReturn, isOidcReturn,
  isReadableLpisUrl,
  loginLandingRoot, loginReturnQuery,
  lpisEntry, readOnlyUrl,
} from "../../src/main/exploration-policy.js";
import { probeIdleSession, probeSession, runReadOnlyTour, type ReadRequest, type ReadResponse } from "../../src/main/exploration-tour.js";

const root = "https://lpis.wu.ac.at/kdcs/DEMO-INSTANZ/DEMO-SESSION/";
const fixture = readFileSync(new URL("../fixtures/lpis/synthetisch/studienplan.html", import.meta.url), "utf8");
const emptyStructure = createStructureCollector(vocabulary, limits).collect({ nodeType: 11, textContent: null, childNodes: [] }).structure;
const study: CollectedPage = { navigation: { studyPlan: true, links: [], alertTexts: [] }, structure: emptyStructure };

test.each([
  ["course", "DLVO?ASPP=12;SPP=900001"],
  ["exam", "GP?SPP=900002"],
  ["number-entry", "Nummerneingabe"],
] as const)("erlaubt die Ansichtsroute für %s", (page, href) => {
  expect(readOnlyUrl(root, href, page)).toBe(root + href);
});

test.each([
  "javascript:document.forms[0].submit()",
  "https://example.invalid/kdcs/DEMO-INSTANZ/DEMO-SESSION/DLVO?SPP=1",
  "https://lpis.wu.ac.at.example.invalid/kdcs/DEMO-INSTANZ/DEMO-SESSION/DLVO?SPP=1",
  "http://lpis.wu.ac.at/kdcs/DEMO-INSTANZ/DEMO-SESSION/DLVO?SPP=1",
  "https://demo@lpis.wu.ac.at/kdcs/DEMO-INSTANZ/DEMO-SESSION/DLVO?SPP=1",
  "../ANDERE-SESSION/DLVO?SPP=1",
  "DLVO?SPP=1;action=anmelden",
  "DLVO?SPP=1&SPP=2",
  "DLVO?SPP=1&%41CTION=WLDEL",
  "DLVO?SPP=1#formular",
  "WLDEL?SPP=1",
  "DLVO?LV=9001",
])("blockiert gefährliche oder nicht belegte Ansichtslinks: %s", (href) => {
  expect(readOnlyUrl(root, href, "course")).toBeUndefined();
});

test("blockiert LPIS-POST und fremde Hosts auch im sichtbaren Login-Fenster", () => {
  expect(canLoadLoginRequest(root, "POST", "mainFrame")).toBe(false);
  expect(canLoadLoginRequest(root + "WLDEL?SPP=1", "GET", "mainFrame")).toBe(false);
  expect(canLoadLoginRequest("https://example.invalid/", "GET", "script")).toBe(false);
  expect(canNavigateLogin("https://login.microsoftonline.com.example.invalid/")).toBe(false);
  expect(canLoadLoginRequest("https://login.microsoftonline.com/test", "POST", "mainFrame")).toBe(true);
  expect(getSessionRoot(root)).toBe(root);
  expect(getSessionRoot(root + "DLVO?SPP=1")).toBeUndefined();
});

test.each([
  "mainFrame", "subFrame", "stylesheet", "script", "image", "font", "object", "xhr",
  "ping", "cspReport", "media", "webSocket", "other",
])("blockiert unbekannte LPIS-Routen und Parameter für Ressourcentyp %s", (resourceType) => {
  const origin = new URL(lpisEntry).origin;
  for (const url of [
    root + "WLDEL?SPP=1",
    root + "DLVO?LV=9001",
    root + "?action=anmelden",
    origin + "/static/unbekannt.css",
    origin + "/favicon.ico?x=1",
    lpisEntry + "?x=1",
    origin + "/lpispd?x=1",
  ]) {
    expect(canLoadLoginRequest(url, "GET", resourceType), url).toBe(false);
  }
});

test("erlaubt LPIS-Login-Navigation und das exakte Favicon mit passenden Ressourcentypen", () => {
  const origin = new URL(lpisEntry).origin;
  for (const url of [lpisEntry, origin + "/lpispd", root]) {
    expect(canNavigateLogin(url)).toBe(true);
    expect(canLoadLoginRequest(url, "GET", "mainFrame")).toBe(true);
    expect(canLoadLoginRequest(url, "GET", "subFrame")).toBe(true);
    expect(canLoadLoginRequest(url, "GET", "script")).toBe(false);
    expect(canNavigateLogin(url + "?x=1")).toBe(false);
  }
  const favicon = origin + "/favicon.ico";
  expect(canLoadLoginRequest(favicon, "GET", "image")).toBe(true);
  expect(canLoadLoginRequest(favicon, "GET", "script")).toBe(false);
  expect(canLoadLoginRequest(favicon, "GET", "mainFrame")).toBe(false);
  expect(canLoadLoginRequest(favicon, "POST", "image")).toBe(false);
  expect(canLoadLoginRequest("https://aadcdn.msauth.net/sign-in.css", "GET", "stylesheet")).toBe(true);
});

test("kürzt den User-Agent auf die vorhandene Chromium-Version", () => {
  const prefix = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)";
  const userAgent = `${prefix} Platzhirsch/0.1.0 Chrome/148.0.7778.10 Electron/42.0.0 Safari/537.36`;
  expect(chromeUserAgent(userAgent)).toBe(`${prefix} Chrome/148.0.7778.10 Safari/537.36`);
});

test("behandelt Skript- und Formularmarkup als Text im Template", () => {
  const html = '<script>throw new Error("active")</script><form action="/submit"></form>';
  const source = inspectionScript(html);
  const template = {
    innerHTML: "",
    content: { nodeType: 11, textContent: null, childNodes: [] },
  };
  const output = { childElementCount: 0 };
  const document = { createElement: (tag: string) => tag === "template" ? template : output };
  expect(new Script(source).runInNewContext({ document })).toEqual({ html: null, studyPlan: false, links: [] });
  expect(template.innerHTML).toBe(html);
});

test("der Rundgang sendet nur zugelassene GETs ohne Body und folgt keinem Redirect", async () => {
  const requests: ReadRequest[] = [];
  const inspected: string[] = [];
  const result = await runReadOnlyTour(root, {
    async request(request) {
      requests.push(request);
      if (request.url.endsWith("SPP=900003")) {
        return { status: 303, location: root + "WLDEL?SPP=900003" };
      }
      return { status: 200, html: request.url === root ? fixture : "<p>Beispiel Person h00000001</p>" };
    },
    async collect(html) {
      inspected.push(html);
      return html === fixture ? { ...study, navigation: { ...study.navigation, alertTexts: ["Beispiel Person"], links: [
        { page: "course", href: "DLVO?SPP=900001" },
        { page: "course", href: "DLVO?SPP=900001" },
        { page: "course", href: "DLVO?SPP=900002" },
        { page: "course", href: "DLVO?SPP=900003" },
        { page: "course", href: "DLVO?SPP=900004" },
        { page: "exam", href: "GP?SPP=900001;action=anmelden" },
        { page: "number-entry", href: "Nummerneingabe" },
      ] } } : { navigation: { studyPlan: false, links: [], alertTexts: [] }, structure: emptyStructure };
    },
  });
  expect(requests).toEqual(["", "DLVO?SPP=900001", "DLVO?SPP=900002", "DLVO?SPP=900003", "Nummerneingabe"]
    .map((path) => ({ url: root + path, method: "GET", redirect: "manual" })));
  expect(inspected).toHaveLength(4);
  expect(result.pages).toContainEqual({ page: "exam", result: "blocked" });
  expect(result.pages).toContainEqual({ page: "course", result: "unavailable" });
  expect(result.structures).toHaveLength(4);
  expect(result.structures[0].alerts).toEqual(["UNCLEAR"]);
  expect(JSON.stringify(result)).not.toMatch(/Beispiel|Person|h00000001|900001|DLVO|"href"|alertTexts|navigation/);
});

test("beobachtet einen stillen Re-Login anhand reiner GET-Redirects", async () => {
  const authentication = "https://login.microsoftonline.com/demo";
  const routes = new Map<string, ReadResponse>([
    [lpisEntry, { status: 302, location: authentication }],
    [authentication, { status: 303, location: root }],
    [root, { status: 200, html: fixture }],
  ]);
  const visited: string[] = [];
  const result = await probeSession({
    async request({ url, method }) {
      expect(method).toBe("GET");
      visited.push(url);
      return routes.get(url) ?? { status: 404 };
    },
    async collect(html) {
      expect(html).toBe(fixture);
      return study;
    },
  });
  expect(visited).toEqual([lpisEntry, authentication, root]);
  expect(result).toEqual({ result: "silent", root });
});

test("prüft die bisherige Session ohne erneuten Login", async () => {
  const requests: ReadRequest[] = [];
  const result = await probeIdleSession(root, {
    async request(request) {
      requests.push(request);
      return { status: 302, location: "https://login.microsoftonline.com/demo" };
    },
    async collect() { throw new Error("Unexpected HTML"); },
  });
  expect(requests).toEqual([{ url: root, method: "GET", redirect: "manual" }]);
  expect(result).toBe("expired");
});

describe("LB-46/OR-ERK1 §1–2: OIDC-Rückleitung von Keycloak zu LPIS, eng freigegeben", () => {
  const origin = new URL(lpisEntry).origin;
  const oidc = "code=a.b-c&state=PRIVATE-STATE&session_state=0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b&iss=https%3A%2F%2Fbach-id.wu.ac.at%2Frealms%2Fx";
  const allowed = [
    `${root}?${oidc}`,
    `${origin}/lpis?${oidc}`,
    `${origin}/lpispd?${oidc}`,
    `${origin}/lpispd?state=a&code=b&session_state=c`,
    `${origin}/lpis?code=x&state=y`,
    // T3: OIDC-Fehlerantwort
    `${origin}/lpispd?error=login_required&error_description=Login+required&state=a`,
    `${root}?error=access_denied&error_uri=https%3A%2F%2Fexample.invalid&state=a`,
    // leerer Wert ist kein leerer Schlüssel
    `${origin}/lpispd?code=a&session_state=`,
  ];
  test.each(allowed)("T1/T3: erlaubt GET + mainFrame aus dem Login-Fenster: %s", (url) => {
    // LB-ERK3-N1 F1 (D-211): Auf `/kdcs/` gilt für jede OIDC-Rückleitung die Regel mit Herkunft und Zähler; der Aufrufer
    // bestätigt sie (`returnAllowed`). Ohne Bestätigung bleibt auch der exakte Session-Pfad gesperrt.
    const kdcs = new URL(url).pathname.startsWith("/kdcs/");
    expect(canLoadLoginRequest(url, "GET", "mainFrame", kdcs)).toBe(true);
    expect(canNavigateLogin(url, true, kdcs)).toBe(true);
    if (kdcs) {
      expect(canLoadLoginRequest(url, "GET", "mainFrame")).toBe(false);
      expect(canNavigateLogin(url, true)).toBe(false);
    }
  });

  test.each(allowed)("T2: bleibt gesperrt für POST, subFrame, Ressourcen und ohne Hauptframe: %s", (url) => {
    expect(canLoadLoginRequest(url, "POST", "mainFrame")).toBe(false);
    for (const resourceType of ["subFrame", "image", "script", "stylesheet", "font", "xhr", "other"]) {
      expect(canLoadLoginRequest(url, "GET", resourceType), resourceType).toBe(false);
    }
    // Lese-Transport (canReadHost), Proben und Subframes rufen ohne Hauptframe-Kennung auf.
    expect(canNavigateLogin(url)).toBe(false);
  });

  test.each([
    ["fremder Schlüssel", `${origin}/lpispd?state=a&code=b&x=1`],
    ["nur fremder Schlüssel", `${origin}/lpispd?redirect_uri=https%3A%2F%2Fevil.example`],
    ["WLDEL als Schlüssel", `${origin}/lpispd?code=a&WLDEL=1`],
    ["WLADD als Schlüssel", `${root}?state=a&WLADD_4711=1`],
    ["LVDEL als Schlüssel", `${origin}/lpis?LVDEL=1&code=a`],
    ["code doppelt", `${origin}/lpispd?code=a&code=b`],
    ["error doppelt", `${origin}/lpispd?error=a&error=b`],
    ["leerer Schlüssel", `${origin}/lpispd?code=a&=b`],
    ["leerer Parameter", `${origin}/lpispd?code=a&&state=b`],
    ["Semikolon als Trenner", `${origin}/lpispd?code=a;state=b`],
    ["Query über 4096 Zeichen", `${origin}/lpispd?code=${"a".repeat(4092)}`],
    ["anderer Pfad", `${origin}/lpispd/x?code=a`],
    ["kdcs ohne Session-Teil", `${origin}/kdcs/x/?code=a`],
    ["Aktionsroute", `${root}WLDEL?code=a&state=b`],
    ["Favicon mit OIDC-Query", `${origin}/favicon.ico?code=a`],
    ["Fragment", `${origin}/lpispd?code=a&state=b#x`],
    ["Fragment versteckt fremden Schlüssel", `${origin}/lpispd?code=a#&x=1`],
    ["%-kodierter Schlüssel", `${origin}/lpispd?st%61te=a&code=b`],
    ["%-kodiertes Gleichheitszeichen", `${origin}/lpispd?code%3Da&state=b`],
    ["Großschreibung", `${origin}/lpispd?CODE=a`],
    ["Gleichheitszeichen im Wert", `${origin}/lpispd?code=a=b`],
    ["anderer Host", "https://lpis.wu.ac.at.example.invalid/lpispd?code=a&state=b"],
    ["http", "http://lpis.wu.ac.at/lpispd?code=a&state=b"],
    ["Port", "https://lpis.wu.ac.at:8443/lpispd?code=a&state=b"],
  ])("T2: sperrt %s", (_name, url) => {
    for (const resourceType of ["mainFrame", "subFrame", "image"]) {
      expect(canLoadLoginRequest(url, "GET", resourceType), resourceType).toBe(false);
    }
    expect(canNavigateLogin(url, true)).toBe(false);
  });

  test("T2: Query mit genau 4096 Zeichen ist noch erlaubt, 4097 nicht", () => {
    const query = (length: number) => `?code=${"a".repeat(length - 5)}`;
    expect(query(4096)).toHaveLength(4097);
    expect(isLoginReturnQuery(query(4096))).toBe(true);
    expect(isLoginReturnQuery(query(4097))).toBe(false);
  });

  test("unverändert wie vor LB-46: leere Query und reines Fragment sind der bloße Login-Pfad (nichts davon geht als Query zum Server)", () => {
    for (const url of [`${origin}/lpispd?`, `${origin}/lpispd#?code=a&state=b`]) {
      expect(new URL(url).search, url).toBe("");
      expect(canLoadLoginRequest(url, "GET", "mainFrame"), url).toBe(true);
      expect(canLoadLoginRequest(url, "GET", "image"), url).toBe(false);
    }
  });

  test("Klassen der Rohform für die Diagnose", () => {
    expect(loginReturnQuery("")).toBe("none");
    expect(loginReturnQuery("?code=a&state=b&session_state=c&iss=d")).toBe("oidc-only");
    expect(loginReturnQuery("?error=login_required&state=b")).toBe("oidc-error");
    expect(loginReturnQuery("?code=a&x=1")).toBe("oidc-plus-other");
    expect(loginReturnQuery("?code=a&code=b")).toBe("oidc-plus-other");
    expect(loginReturnQuery("?st%61te=a")).toBe("other");
    expect(loginReturnQuery("?SPP=1")).toBe("other");
  });

  test("T3/T4: loginLandingRoot nimmt Session-Pfad mit reiner OIDC-Query als saubere Wurzel, sonst nichts", () => {
    expect(loginLandingRoot(`${root}?${oidc}`)).toBe(root);
    expect(loginLandingRoot(root)).toBe(root);
    for (const url of [
      `${root}?error=login_required&state=a`, `${root}?code=a&x=1`, `${root}?code=a#x`, `${root}DLVO?SPP=1`,
      `${origin}/lpispd?${oidc}`, `${origin}/lpis?${oidc}`, `${origin}/kdcs/x/?code=a`,
      `https://lpis.wu.ac.at.example.invalid/kdcs/DEMO-INSTANZ/DEMO-SESSION/?code=a`,
    ]) {
      expect(loginLandingRoot(url), url).toBeUndefined();
    }
    // getSessionRoot bleibt streng.
    expect(getSessionRoot(`${root}?${oidc}`)).toBeUndefined();
    expect(getSessionRoot(root)).toBe(root);
  });

  test("Lese-Schranke unverändert: canReadHost-Grundlage nimmt keine Adresse mit OIDC-Query", () => {
    for (const url of allowed) expect(canNavigateLogin(url), url).toBe(false);
    expect(readOnlyUrl(root, `?${oidc}`, "plan")).toBeUndefined();
  });
});

describe("LB-46-N2/OR-ERK2: Probe folgt der Keycloak-Rückleitung", () => {
  const keycloak = "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?client_id=lpis&prompt=none&state=MARKER-STATE";
  const oidc = "code=MARKER-CODE&state=MARKER-STATE&session_state=0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b&iss=https%3A%2F%2Fbach-id.wu.ac.at%2Frealms%2Fwu";
  const back = `${lpisEntry}?${oidc}`;

  /** Fake-Ablauf: Antworten je URL, protokolliert jeden Request mit Kennzeichnung und jede verweigerte Adresse. */
  function fake(routes: Record<string, ReadResponse>) {
    const requests: ReadRequest[] = [];
    const collected: string[] = [];
    const transport = {
      async request(request: ReadRequest) {
        requests.push(request);
        return routes[request.url] ?? { status: 404 };
      },
      async collect(html: string) {
        collected.push(html);
        return study;
      },
    };
    return { transport, requests, collected };
  }
  const flagged = (requests: ReadRequest[]) => requests.filter((request) => request.oidcReturn).map(({ url }) => url);

  test("P1: /lpis → bach-id 302 → /lpis?code&state&session_state&iss → 302 → Session-Wurzel → silent", async () => {
    const { transport, requests, collected } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: back },
      [back]: { status: 302, location: root },
      [root]: { status: 200, html: fixture },
    });
    expect(await probeSession(transport)).toEqual({ result: "silent", root });
    expect(requests.map(({ url }) => url)).toEqual([lpisEntry, keycloak, back, root]);
    expect(flagged(requests)).toEqual([back]);
    expect(collected).toEqual([fixture]);
  });

  test("P2: LPIS antwortet 200 auf dem Session-Pfad mit Query → silent, gelesen wird nur die saubere Wurzel", async () => {
    const landing = `${root}?${oidc}`;
    const { transport, requests, collected } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: landing },
      [landing]: { status: 200, html: "<p>MARKER-HTML</p>" },
      [root]: { status: 200, html: fixture },
    });
    expect(await probeSession(transport)).toEqual({ result: "silent", root });
    expect(requests.map(({ url }) => url)).toEqual([lpisEntry, keycloak, landing, root]);
    // D-236 F1: Auch die bisherige Wurzelform läuft im Probe-Transport über die Kettenregel.
    expect(requests.find(({ url }) => url === landing)).toMatchObject({ loginChain: true });
    // Von der Rückleitung zählen nur Status und Location: ihr Inhalt geht nie in collect.
    expect(collected).toEqual([fixture]);
  });

  test("P3: Fehlerantwort von bach-id → manual-required, kein Request an die LPIS-Fehler-URL", async () => {
    const error = `https://lpis.wu.ac.at/lpispd?error=login_required&error_description=MARKER&state=MARKER-STATE`;
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: error },
    });
    expect(await probeSession(transport)).toEqual({ result: "manual-required" });
    expect(requests.map(({ url }) => url)).toEqual([lpisEntry, keycloak]);
  });

  test.each([
    ["Location von LPIS statt bach-id", { [lpisEntry]: { status: 302, location: back } }, [lpisEntry]],
    ["Location von Microsoft", {
      [lpisEntry]: { status: 302, location: "https://login.microsoftonline.com/common/oauth2/authorize" },
      "https://login.microsoftonline.com/common/oauth2/authorize": { status: 302, location: back },
    }, [lpisEntry, "https://login.microsoftonline.com/common/oauth2/authorize"]],
    ["zweiter OIDC-Sprung", {
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: back },
      [back]: { status: 302, location: `https://lpis.wu.ac.at/lpispd?${oidc}` },
    }, [lpisEntry, keycloak, back]],
    ["fremder Schlüssel", {
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: `${back}&WLDEL=1` },
    }, [lpisEntry, keycloak]],
    ["Fehlerantwort nicht von bach-id", {
      [lpisEntry]: { status: 302, location: "https://lpis.wu.ac.at/lpis?error=login_required" },
    }, [lpisEntry]],
    ["Rückleitung antwortet 200 außerhalb des Session-Pfads", {
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: back },
      [back]: { status: 200, html: "<p>MARKER-HTML</p>" },
    }, [lpisEntry, keycloak, back]],
  ] as const)("P4: %s → unavailable", async (_name, routes, expected) => {
    const { transport, requests, collected } = fake(routes as Record<string, ReadResponse>);
    expect(await probeSession(transport)).toEqual({ result: "unavailable" });
    expect(requests.map(({ url }) => url)).toEqual(expected);
    expect(collected).toEqual([]);
  });

  test("Grenze 9: höchstens 12 Schritte bleiben", async () => {
    const hop = (index: number) => `https://bach-id.wu.ac.at/hop${index}`;
    const routes: Record<string, ReadResponse> = { [lpisEntry]: { status: 302, location: hop(0) } };
    for (let index = 0; index < 20; index++) routes[hop(index)] = { status: 302, location: hop(index + 1) };
    const { transport, requests } = fake(routes);
    expect(await probeSession(transport)).toEqual({ result: "unavailable" });
    expect(requests).toHaveLength(12);
  });

  test("Rundgang und Idle-Probe kennzeichnen nie", async () => {
    const { transport, requests } = fake({ [root]: { status: 200, html: fixture } });
    await runReadOnlyTour(root, transport);
    await probeIdleSession(root, transport);
    expect(flagged(requests)).toEqual([]);
  });

  test("Policy: isOidcReturn nur Erfolg, isOidcErrorReturn nur Fehler, beide nur auf LPIS-Login-Pfaden", () => {
    expect(isOidcReturn(back)).toBe(true);
    expect(isOidcReturn(`${root}?${oidc}`)).toBe(true);
    expect(isOidcReturn(`https://lpis.wu.ac.at/lpis?error=x&state=y`)).toBe(false);
    expect(isOidcErrorReturn(`https://lpis.wu.ac.at/lpis?error=x&state=y`)).toBe(true);
    expect(isOidcErrorReturn(back)).toBe(false);
    for (const url of [`${back}#x`, `${back}&x=1`, `https://lpis.wu.ac.at/x?${oidc}`, `https://bach-id.wu.ac.at/lpis?${oidc}`, "kein url"]) {
      expect(isOidcReturn(url), url).toBe(false);
      expect(isOidcErrorReturn(url), url).toBe(false);
    }
  });
});

describe("LB-46-N3 (GP7): Probe nach dem OIDC-Sprung, Budget, Fragmenttrenner, Lese-Schranke", () => {
  const keycloak = "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?prompt=none&state=MARKER-STATE";
  const oidc = "code=MARKER-CODE&state=MARKER-STATE&session_state=MARKER-SESSION&iss=https%3A%2F%2Fbach-id.wu.ac.at%2Frealms%2Fwu";
  const back = `${lpisEntry}?${oidc}`;
  function fake(routes: Record<string, ReadResponse>) {
    const requests: string[] = [];
    const transport = {
      async request(request: ReadRequest) {
        requests.push(request.url);
        return routes[request.url] ?? { status: 404 };
      },
      async collect() {
        return study;
      },
    };
    return { transport, requests };
  }

  test.each([
    ["weiteres erlaubtes Login-Ziel (bach-id)", "https://bach-id.wu.ac.at/realms/wu/login-actions/x"],
    ["weiteres erlaubtes Login-Ziel (Microsoft)", "https://login.microsoftonline.com/common/oauth2/authorize"],
    ["/lpispd ohne Query", "https://lpis.wu.ac.at/lpispd"],
  ])("F1: nach der Rückleitung nur die saubere Wurzel – %s → unavailable, kein Folge-Request", async (_name, next) => {
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: back },
      [back]: { status: 302, location: next },
      [next]: { status: 302, location: root },
      [root]: { status: 200, html: fixture },
    });
    expect(await probeSession(transport)).toEqual({ result: "unavailable" });
    expect(requests).toEqual([lpisEntry, keycloak, back]);
  });

  test("LB-ERK5 K1 (S-02, D-234): echte Kette /kdcs/<node>/2346?code → …/<sid>/LP → …/<sid>/DSP (200) → silent, Wurzel geprüft", async () => {
    const node = "https://lpis.wu.ac.at/kdcs/DEMO-INSTANZ/";
    const step1 = `${node}2346?${oidc}`;
    const step2 = `${root}LP?R=12345`;
    const step3 = `${root}DSP?ABCD_12=34_56;R=12345`;
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: step1 },
      [step1]: { status: 302, location: step2 },
      [step2]: { status: 302, location: step3 },
      [step3]: { status: 200, html: fixture },
      [root]: { status: 200, html: fixture },
    });
    expect(await probeSession(transport)).toEqual({ result: "silent", root });
    expect(requests).toEqual([lpisEntry, keycloak, step1, step2, step3, root]);
  });

  /** `hops` Keycloak-Schritte nach lpisEntry, dann die Rückleitung `target`: lpisEntry + hops Requests, dann target. */
  function chain(hops: number, target: string, ending: ReadResponse) {
    const hop = (index: number) => `https://bach-id.wu.ac.at/hop${index}`;
    const routes: Record<string, ReadResponse> = { [lpisEntry]: { status: 302, location: hop(0) } };
    for (let index = 0; index < hops; index++) routes[hop(index)] = { status: 302, location: index + 1 < hops ? hop(index + 1) : target };
    routes[target] = ending;
    routes[root] = { status: 200, html: fixture };
    return fake(routes);
  }
  test.each([
    ["200-Landung auf dem Session-Pfad", `${root}?${oidc}`, { status: 200 }],
    ["302 auf die Wurzel", back, { status: 302, location: root }],
  ] as const)("F4: Rückleitung als 12. Request (%s) → keine Wurzelprüfung als 13. Request", async (_name, target, ending) => {
    const { transport, requests } = chain(10, target, ending);
    expect(await probeSession(transport)).toEqual({ result: "unavailable" });
    expect(requests).toHaveLength(12);
    expect(requests.at(-1)).toBe(target);
  });

  test("F4 Gegenstück: mit einem Schritt Luft (11. Request) wird die Wurzel als 12. geprüft → silent", async () => {
    const { transport, requests } = chain(9, back, { status: 302, location: root });
    expect(await probeSession(transport)).toEqual({ result: "silent", root });
    expect(requests).toHaveLength(12);
  });

  test.each([
    ["ausdrücklicher Standardport", root.replace(".ac.at/", ".ac.at:443/")],
    ["Punktsegment in relativer Location", new URL(root).pathname.replace("/kdcs/", "/kdcs/./")],
  ])("LB-ERK5-N1 G1: %s wird vor dem Folge-GET verworfen", async (_label, rawRoot) => {
    const canonical = new URL(rawRoot, back).href;
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: back },
      [back]: { status: 302, location: rawRoot },
      [canonical]: { status: 200, html: fixture },
    });
    expect((await probeSession(transport)).result).toBe("unavailable");
    expect(requests).toHaveLength(3);
  });

  test("LB-ERK5-N1 F1: S-02 gibt keine nach alter Wurzelform erlaubte Rückleitung an die Probe frei", async () => {
    const nodeTooLong = "x".repeat(65);
    const target = new URL(root);
    target.pathname = target.pathname.replace(/(?<=^\/kdcs\/)[^/]+/, nodeTooLong);
    const legacy = `${target.href}?${oidc}`;
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: legacy },
      [legacy]: { status: 200 },
      [target.href]: { status: 200, html: fixture },
    });
    expect((await probeSession(transport)).result).toBe("unavailable");
    expect(requests).toHaveLength(2);
  });

  test("LB-ERK5-N1 F3: 200 am festen Rückleitungsendpunkt liefert keine Session-Wurzel", async () => {
    const endpoint = new URL("../2346", root).href;
    const first = `${endpoint}?${oidc}`;
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: first },
      [first]: { status: 200 },
      [`${endpoint}/`]: { status: 200, html: fixture },
    });
    expect((await probeSession(transport)).result).toBe("unavailable");
    expect(requests).toHaveLength(3);
  });

  test("LB-ERK5-N2 (GP26 F3-Rest): 200 tiefer unter dem festen Endpunkt liefert keine Wurzel, kein GET auf /2346/", async () => {
    const endpoint = new URL("../2346", root).href;
    const first = `${endpoint}?${oidc}`;
    const deeper = `${endpoint}/DSP`;
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: first },
      [first]: { status: 302, location: deeper },
      [deeper]: { status: 200 },
      [`${endpoint}/`]: { status: 200, html: fixture },
    });
    expect((await probeSession(transport)).result).toBe("unavailable");
    expect(requests).not.toContain(`${endpoint}/`);
  });

  test("F5: ungültige Location → unavailable ohne Ausnahme, kein Rohwert", async () => {
    const { transport } = fake({ [lpisEntry]: { status: 302, location: "https://[MARKER-CODE" } });
    await expect(probeSession(transport)).resolves.toEqual({ result: "unavailable" });
  });

  test("F6: leerer Fragmenttrenner erfüllt keine OIDC-Regel und keine Landung", () => {
    expect(isOidcReturn(`${back}#`)).toBe(false);
    expect(isOidcErrorReturn(`${lpisEntry}?error=x&state=y#`)).toBe(false);
    expect(loginLandingRoot(`${root}?${oidc}#`)).toBeUndefined();
    expect(canNavigateLogin(`${back}#`, true)).toBe(false);
    expect(canLoadLoginRequest(`${back}#`, "GET", "mainFrame")).toBe(false);
    expect(readOnlyUrl(root, "DLVO?SPP=1#", "course")).toBeUndefined();
    // Gegenprobe ohne Trenner.
    expect(isOidcReturn(back)).toBe(true);
    expect(canNavigateLogin(back, true)).toBe(true);
  });

  test("F6 in der Probe: Rückleitung mit leerem Trenner → unavailable, nie angefragt", async () => {
    const { transport, requests } = fake({
      [lpisEntry]: { status: 302, location: keycloak },
      [keycloak]: { status: 302, location: `${back}#` },
    });
    expect(await probeSession(transport)).toEqual({ result: "unavailable" });
    expect(requests).toEqual([lpisEntry, keycloak]);
  });

  test("F3: ungekennzeichnet nur Adressen ohne Query oder mit Ansichts-Query (fail closed)", () => {
    for (const url of [root, `${root}DLVO?SPP=900001`, `${root}DLVO?ASPP=12;SPP=900001`, `${root}GP?GP=1`, `${root}Nummerneingabe`, lpisEntry]) {
      expect(isReadableLpisUrl(url), url).toBe(true);
    }
    for (const url of [
      `${root}?%63ode=MARKER-CODE&%73tate=MARKER-STATE`, `${root}?%63ode=MARKER-CODE`, `${root}?code=MARKER-CODE`,
      `${lpisEntry}?error=x`, `${root}DLVO?SPP=1&x=1`, `${root}DLVO?SPP=1#`, `${root}#x`,
      "https://bach-id.wu.ac.at/", "http://lpis.wu.ac.at/lpis", "kein url",
    ]) {
      expect(isReadableLpisUrl(url), url).toBe(false);
    }
  });
});
