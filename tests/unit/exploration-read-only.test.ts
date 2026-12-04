import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { expect, test } from "vitest";
import { inspectionScript } from "../../src/core/lpis/exploration-dom.js";
import { createStructureCollector, type CollectedPage } from "../../src/core/lpis/exploration-structure.js";
import { limits, vocabulary } from "../../src/shared/exploration-schema.js";
import {
  canLoadLoginRequest, canNavigateLogin, chromeUserAgent, getSessionRoot, lpisEntry, readOnlyUrl,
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
