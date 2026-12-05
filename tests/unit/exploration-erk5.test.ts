import { describe, expect, test } from "vitest";
import {
  canLoadLoginChain, canLoadLoginRequest, canNavigateLogin, canNavigateLoginChain, getSessionRoot, isLpisLoginChain,
  isReadableLpisUrl, loginChainRoot,
} from "../../src/main/exploration-policy.js";

/**
 * LB-ERK5 (OR-ERK5, D-234 – Entscheidung Nils): eine Regel `isLpisLoginChain` für die ganze Login-Kette
 * (`/kdcs/<node>/2346?code…` → `/kdcs/<node>/<sid>/LP?R=<n>` → `/kdcs/<node>/<sid>/DSP?…;R=<n>`). Nur Platzhalter.
 */
const lpis = "https://lpis.wu.ac.at";
const chainOf = (node: string, sid = "12345") => [
  `${lpis}/kdcs/${node}/2346?state=${node}_s&session_state=MARKER-SESSION-STATE&code=MARKER-CODE`,
  `${lpis}/kdcs/${node}/${sid}/LP?R=67890`,
  `${lpis}/kdcs/${node}/${sid}/DSP?ABCD_12=34_56;R=67890`,
] as const;

describe("K1/K2: ganze Kette, Node wechselt zwischen Läufen", () => {
  test.each(["bach-s131", "bach-s138"])("Node %s: alle drei Schritte zugelassen (Guard und GET-Filter), Landung nur auf DSP", (node) => {
    const steps = chainOf(node);
    for (const step of steps) {
      expect(isLpisLoginChain(step)).toBe(true);
      expect(canNavigateLoginChain(step, true, true)).toBe(true);
      expect(canLoadLoginChain(step, "GET", "mainFrame", true)).toBe(true);
    }
    expect(steps.map((step) => loginChainRoot(step))).toEqual([undefined, `${lpis}/kdcs/${node}/12345/`, `${lpis}/kdcs/${node}/12345/`]);
    // Die Wurzel taugt für den strengen Rundgang.
    expect(getSessionRoot(loginChainRoot(steps[2])!)).toBe(`${lpis}/kdcs/${node}/12345/`);
  });

  test("Präfix /kdcs/ in beliebiger Schreibweise; Wurzel behält die Schreibweise", () => {
    expect(isLpisLoginChain(`${lpis}/KDCS/bach-s131/12345/DSP?R=1`)).toBe(true);
    expect(loginChainRoot(`${lpis}/Kdcs/bach-s131/12345/DSP?R=1`)).toBe(`${lpis}/Kdcs/bach-s131/12345/`);
  });
});

describe("K3/K4/K5: Grenzen der Regel", () => {
  test.each([
    ["fremder Host", "https://lpis.example.org/kdcs/bach-s131/12345/LP?R=1"],
    ["Subdomain", "https://x.lpis.wu.ac.at/kdcs/bach-s131/12345/LP?R=1"],
    ["http", "http://lpis.wu.ac.at/kdcs/bach-s131/12345/LP?R=1"],
    ["Port", "https://lpis.wu.ac.at:8443/kdcs/bach-s131/12345/LP?R=1"],
    ["Benutzerteil", "https://u@lpis.wu.ac.at/kdcs/bach-s131/12345/LP?R=1"],
    ["Fragment", "https://lpis.wu.ac.at/kdcs/bach-s131/12345/LP?R=1#x"],
    ["Node mit Punkt", "https://lpis.wu.ac.at/kdcs/bach.s131/12345/LP?R=1"],
    ["Node zu lang", `https://lpis.wu.ac.at/kdcs/${"a".repeat(65)}/12345/LP?R=1`],
    ["nur /kdcs/<node>", "https://lpis.wu.ac.at/kdcs/bach-s131"],
    ["anderer Pfad", "https://lpis.wu.ac.at/other/bach-s131/12345/"],
    ["Punktsegment roh", "https://lpis.wu.ac.at/kdcs/bach-s131/../x/LP"],
  ])("K3 %s → nicht Teil der Kette", (_name, url) => {
    expect(isLpisLoginChain(url)).toBe(false);
  });

  test("K3 Unterrahmen (Guard) und Nicht-Hauptrahmen (Filter) → gesperrt", () => {
    const [, step] = chainOf("bach-s131");
    expect(canNavigateLoginChain(step, false, true)).toBe(false);
    expect(canLoadLoginChain(step, "GET", "subFrame", true)).toBe(false);
    expect(canLoadLoginChain(step, "GET", "xhr", true)).toBe(false);
  });

  test("K4 POST auf /kdcs/<node>/… → im Netzfilter gesperrt (der Guard kennt die Methode nicht)", () => {
    const [, step] = chainOf("bach-s131");
    expect(canLoadLoginChain(step, "POST", "mainFrame", true)).toBe(false);
    expect(canNavigateLoginChain(step, true, true)).toBe(true);
  });

  test("K5 Login läuft nicht (nach Landung, Schließen, blocked-redirect) → gesperrt", () => {
    for (const step of chainOf("bach-s131")) {
      expect(canNavigateLoginChain(step, true, false)).toBe(false);
      expect(canLoadLoginChain(step, "GET", "mainFrame", false)).toBe(false);
    }
  });
});

describe("K6: Verbotsmuster bleiben (P-002 L2)", () => {
  test.each([
    "/kdcs/bach-s131/12345/WLDEL", "/kdcs/bach-s131/12345/lvdel", "/kdcs/bach-s131/12345/Abmelden", "/kdcs/bach-s131/12345/austragen",
    "/kdcs/bach-s131/12345/LOGOUT", "/kdcs/bach-s131/12345/x?aktion=abmelden", "/kdcs/bach-s131/12345/x?WLDEL=1",
    "/kdcs/bach-s131/12345/x?a=%61bmelden", "/kdcs/bach-s131/12345/%57LDEL", "/kdcs/bach-s131/12345/x?a=%E0%A4%A",
  ])("%s → gesperrt", (path) => {
    expect(isLpisLoginChain(`${lpis}${path}`)).toBe(false);
  });

  test("ohne `del` allein: harmloser Schlüssel mit DEL bleibt zugelassen", () => {
    expect(isLpisLoginChain(`${lpis}/kdcs/bach-s131/12345/DSP?MODEL=1`)).toBe(true);
  });
});

describe("K7: Engine, Kurs-Tabs und Lese-Transport bleiben streng", () => {
  test("Kettenschritte sind weder Session-Wurzel noch lesbare Adresse noch Login-Ziel der alten Regel", () => {
    for (const step of chainOf("bach-s131")) {
      expect(getSessionRoot(step)).toBeUndefined();
      expect(isReadableLpisUrl(step)).toBe(false);
      expect(canNavigateLogin(step)).toBe(false);
      expect(canLoadLoginRequest(step, "GET", "mainFrame")).toBe(false);
    }
  });
});

describe("K9: Semikolon in der Query", () => {
  test("`;R=<n>` ist kein Fehler: zugelassen und Landung", () => {
    const step = `${lpis}/kdcs/bach-s131/12345/DSP?ABCD_12=34_56;R=67890`;
    expect(isLpisLoginChain(step)).toBe(true);
    expect(loginChainRoot(step)).toBe(`${lpis}/kdcs/bach-s131/12345/`);
  });
  test("OIDC-Fehlerantwort auf einem Kettenschritt ist nie eine Landung", () => {
    expect(loginChainRoot(`${lpis}/kdcs/bach-s131/12345/DSP?error=login_required&state=x`)).toBeUndefined();
  });
});
