import { describe, expect, test } from "vitest";
import { hasOidcQuery, isLpisSessionRead } from "../../src/main/exploration-policy.js";

/** LB-ERK6 (D-241, Entscheidung Nils): eine Stelle für Lese-GETs innerhalb der bestätigten Sitzung. */

const lpis = "https://lpis.wu.ac.at";
const root = `${lpis}/kdcs/bach-s12/A1B2C3/`;

describe("isLpisSessionRead · Transport (resource other)", () => {
  test.each([
    ["Wurzel selbst", root],
    ["Seite mit Query", `${root}DSP?ABCD_12=1;R=2`],
    ["tiefer", `${root}a/b/c?x=1`],
    ["Präfix großgeschrieben", `${lpis}/KDCS/bach-s12/A1B2C3/DSP`],
  ])("zugelassen: %s", (_name, url) => {
    expect(isLpisSessionRead(url, root, "transport", "GET", "other")).toBe(true);
  });

  test.each([
    ["andere sid", `${lpis}/kdcs/bach-s12/ZZZZZZ/DSP`],
    ["andere sid mit gleichem Anfang", `${lpis}/kdcs/bach-s12/A1B2C3X/DSP`],
    ["sid in anderer Schreibweise", `${lpis}/kdcs/bach-s12/a1b2c3/DSP`],
    ["anderer node", `${lpis}/kdcs/bach-s13/A1B2C3/DSP`],
    ["Wurzel ohne Schrägstrich", `${lpis}/kdcs/bach-s12/A1B2C3`],
    ["anderer Pfad", `${lpis}/lpis`],
    ["Verbotsmuster im Pfad", `${root}WLDEL`],
    ["Verbotsmuster kodiert in der Query", `${root}DSP?x=%57LDEL`],
    ["Verbotsmuster im Query-Schlüssel", `${root}DSP?abmelden=1`],
    ["kodierter Schrägstrich", `${root}a%2fb`],
    ["kodiertes Punkt-Segment", `${root}x/%2e%2e/DSP`],
    ["Fragment", `${root}DSP#x`],
    ["Port", `${lpis}:8443/kdcs/bach-s12/A1B2C3/DSP`],
    ["Standardport in der Rohform", `${lpis}:443/kdcs/bach-s12/A1B2C3/DSP`],
    ["Benutzerteil", `https://u@lpis.wu.ac.at/kdcs/bach-s12/A1B2C3/DSP`],
    ["http", `http://lpis.wu.ac.at/kdcs/bach-s12/A1B2C3/DSP`],
    ["fremder Host", `https://lpis.wu.ac.at.evil.example/kdcs/bach-s12/A1B2C3/DSP`],
    ["Steuerzeichen", `${root}D\tSP`],
  ])("gesperrt: %s", (_name, url) => {
    expect(isLpisSessionRead(url, root, "transport", "GET", "other")).toBe(false);
  });

  test("nur GET; ohne bestätigte Wurzel oder mit nicht strenger Wurzel nie", () => {
    expect(isLpisSessionRead(`${root}DSP`, root, "transport", "POST", "other")).toBe(false);
    expect(isLpisSessionRead(`${root}DSP`, root, "transport", "HEAD", "other")).toBe(false);
    expect(isLpisSessionRead(`${root}DSP`, undefined, "transport", "GET", "other")).toBe(false);
    expect(isLpisSessionRead(`${root}DSP`, `${root}DSP`, "transport", "GET", "other")).toBe(false);
    expect(isLpisSessionRead(`${root}DSP`, `${root}?x=1`, "transport", "GET", "other")).toBe(false);
    const longRoot = `${lpis}/kdcs/bach-s12/${"a".repeat(129)}/`;
    expect(isLpisSessionRead(`${longRoot}DSP`, longRoot, "transport", "GET", "other")).toBe(false);
  });
});

describe("isLpisSessionRead · Unterressourcen des Rundgang-Fensters", () => {
  test.each(["stylesheet", "image", "font"])("%s auf dem LPIS-Ursprung, beliebiger Pfad → zugelassen", (resource) => {
    expect(isLpisSessionRead(`${lpis}/css/lpis.css?v=3`, root, "window", "GET", resource)).toBe(true);
    expect(isLpisSessionRead(`${lpis}/favicon.ico`, root, "window", "GET", resource)).toBe(true);
  });

  test.each(["script", "xhr", "fetch", "subFrame", "mainFrame", "other", "media", "object"])("%s bleibt gesperrt", (resource) => {
    expect(isLpisSessionRead(`${lpis}/css/lpis.css`, root, "window", "GET", resource)).toBe(false);
  });

  test.each([
    ["Verbotsmuster im Pfad", `${lpis}/img/austragen.gif`],
    ["Verbotsmuster kodiert in der Query", `${lpis}/img/a.gif?x=%4C%56DEL`],
    ["fremder Host", "https://cdn.example/a.css"],
    ["Port", `${lpis}:8443/a.css`],
    ["Fragment", `${lpis}/a.css#x`],
  ])("gesperrt: %s", (_name, url) => {
    expect(isLpisSessionRead(url, root, "window", "GET", "stylesheet")).toBe(false);
  });

  test("nur GET und nur mit bestätigter Wurzel", () => {
    expect(isLpisSessionRead(`${lpis}/a.css`, root, "window", "POST", "stylesheet")).toBe(false);
    expect(isLpisSessionRead(`${lpis}/a.css`, undefined, "window", "GET", "stylesheet")).toBe(false);
  });
});

describe("LB-ERK6-N1 F1/F2", () => {
  test("Transport nur mit dem gemeldeten Typ other", () => {
    for (const type of ["image", "stylesheet", "xhr", "fetch", "mainFrame", "subFrame", "script"]) {
      expect(isLpisSessionRead(`${root}DSP`, root, "transport", "GET", type), type).toBe(false);
    }
  });

  test.each([
    ["code", `${root}DSP?code=x`],
    ["state", `${root}?state=x`],
    ["session_state nach ;", `${root}DSP?R=1;session_state=x`],
    ["iss", `${root}DSP?iss=x`],
    ["error groß", `${root}DSP?ERROR=x`],
    ["kodierter Schlüssel", `${root}DSP?%63ode=x`],
    ["error_description", `${root}DSP?error_description=x`],
  ])("OIDC-Query (%s) → hasOidcQuery, kein Lese-GET (Transport und Fenster)", (_name, url) => {
    expect(hasOidcQuery(url)).toBe(true);
    expect(isLpisSessionRead(url, root, "transport", "GET", "other")).toBe(false);
    expect(isLpisSessionRead(url, root, "window", "GET", "image")).toBe(false);
  });

  test("ohne OIDC-Schlüssel: keine OIDC-Query (auch Werte wie code im Wert)", () => {
    expect(hasOidcQuery(`${root}DSP?R=1;ABCD_12=2`)).toBe(false);
    expect(hasOidcQuery(`${root}DSP?x=code`)).toBe(false);
    expect(hasOidcQuery(root)).toBe(false);
    expect(hasOidcQuery("kaputt")).toBe(true);
  });
});
