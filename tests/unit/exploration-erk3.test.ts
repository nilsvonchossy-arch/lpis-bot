import { describe, expect, test } from "vitest";
import { blockedDiagnosis } from "../../src/main/exploration-anonymizer.js";
import {
  canLoadLoginRequest, canNavigateLogin, getSessionRoot, isLoginOidcError, isLpisReturnPath, isOidcErrorReturn, isOidcReturn, isReadableLpisUrl,
  kdcsShape, loginLandingRoot,
} from "../../src/main/exploration-policy.js";
import { emptyExport, emptyExportV5, parseExport, parseExportV5, schemaWords, upgradeV4, type ExplorationExportV4 } from "../../src/shared/exploration-schema.js";

/** LB-ERK3 (OR-ERK3 §2–§4): Regel `isLpisReturnPath`, Diagnose v5 und Schema v5 auf Funktionsebene. */
const oidc = "code=MARKER-CODE&state=MARKER-STATE&session_state=MARKER-SESSION&iss=https%3A%2F%2Fbach-id.wu.ac.at%2Frealms%2Fx";
const lpis = "https://lpis.wu.ac.at";

describe("isLpisReturnPath (OR-ERK3 §2 Bedingungen 1–4)", () => {
  test.each([
    ["E1 ohne Schrägstrich", `${lpis}/kdcs/a/b?code=x&state=y`, "session-no-slash"],
    ["Session mit Schrägstrich", `${lpis}/kdcs/a/b/?${oidc}`, "session"],
    ["E2 ein Segment mehr", `${lpis}/kdcs/a/b/start?${oidc}`, "one-extra"],
    ["E2 ein Segment mehr mit Schrägstrich", `${lpis}/kdcs/a/b/start/?${oidc}`, "one-extra"],
    ["S mit Punkt und Tilde", `${lpis}/kdcs/a.b/c~d/?${oidc}`, "session"],
    ["E10 Fehlerantwort", `${lpis}/kdcs/a/b/start?error=login_required&state=y`, "one-extra"],
  ] as const)("zugelassen: %s", (_name, url, shape) => {
    expect(isLpisReturnPath(url)).toBe(shape);
  });

  test.each([
    ["E3 WLDEL", `${lpis}/kdcs/a/b/WLDEL?code=x&state=y`, "forbidden-token"],
    ["E3 LVDEL", `${lpis}/kdcs/a/b/LVDEL?code=x&state=y`, "forbidden-token"],
    ["E3 abmelden", `${lpis}/kdcs/a/b/abmelden?code=x&state=y`, "forbidden-token"],
    ["E3 Logout", `${lpis}/kdcs/a/b/Logout?code=x&state=y`, "forbidden-token"],
    ["E3 austragen im Session-Segment", `${lpis}/kdcs/a/Austragen/?code=x&state=y`, "forbidden-token"],
    ["E4 tiefer", `${lpis}/kdcs/a/b/c/d?code=x&state=y`, "deeper"],
    ["E11 Zeichen außerhalb S", `${lpis}/kdcs/a/b%21/?code=x&state=y`, "bad-chars"],
    ["E11 Länge 129", `${lpis}/kdcs/${"a".repeat(129)}/b/?code=x&state=y`, "bad-chars"],
    ["E11 leeres Segment", `${lpis}/kdcs/a//b?code=x&state=y`, "bad-chars"],
    ["E9 oidc-plus-other", `${lpis}/kdcs/a/b?code=x&state=y&SPP=1`, "session-no-slash"],
    ["E9 keine Query", `${lpis}/kdcs/a/b`, "session-no-slash"],
    ["Fragment", `${lpis}/kdcs/a/b?code=x&state=y#`, "session-no-slash"],
    ["fremder Host", `https://lpis.wu.ac.at.example.invalid/kdcs/a/b?code=x&state=y`, null],
    ["Port", `${lpis}:8443/kdcs/a/b?code=x&state=y`, null],
    ["Benutzerteil", `https://u@lpis.wu.ac.at/kdcs/a/b?code=x&state=y`, null],
  ] as const)("gesperrt: %s", (_name, url, shape) => {
    expect(isLpisReturnPath(url)).toBeUndefined();
    if (shape) expect(kdcsShape(new URL(url).pathname)).toBe(shape);
  });

  test("E11: URL-Auflösung entfernt `..`; die Regel sieht nur den aufgelösten Pfad (Segment `..` nie zugelassen)", () => {
    expect(new URL(`${lpis}/kdcs/a/../b?code=x`).pathname).toBe("/kdcs/b");
    expect(isLpisReturnPath(`${lpis}/kdcs/a/../b?code=x&state=y`)).toBeUndefined();
    expect(kdcsShape("/kdcs/a/../b")).toBe("bad-chars");
    expect(kdcsShape("/kdcs/a/./b")).toBe("bad-chars");
    // `.` wird ebenso aufgelöst: /kdcs/a/./b ist dieselbe Adresse wie /kdcs/a/b (kein eigenes Segment `.`).
    expect(new URL(`${lpis}/kdcs/a/./b`).pathname).toBe("/kdcs/a/b");
  });
});

describe("Guard und Netzfilter (Bedingungen 5–8)", () => {
  const back = `${lpis}/kdcs/a/b/start?${oidc}`;
  test("E1/E2: nur Hauptrahmen und nur mit Bestätigung des Aufrufers (direkt nach bach-id, < 2) – sonst gesperrt", () => {
    expect(canNavigateLogin(back, true, true)).toBe(true);
    expect(canNavigateLogin(back, true, false)).toBe(false);
    expect(canNavigateLogin(back, false, true)).toBe(false);
    expect(canLoadLoginRequest(back, "GET", "mainFrame", true)).toBe(true);
    expect(canLoadLoginRequest(back, "GET", "mainFrame", false)).toBe(false);
  });
  test("E5/E8: POST, subFrame und Lese-Transport bekommen die Rückleitung nie", () => {
    expect(canLoadLoginRequest(back, "POST", "mainFrame", true)).toBe(false);
    expect(canLoadLoginRequest(back, "GET", "subFrame", true)).toBe(false);
    expect(canLoadLoginRequest(back, "GET", "xhr", true)).toBe(false);
    expect(canNavigateLogin(back)).toBe(false);
    expect(isReadableLpisUrl(back)).toBe(false);
  });
  test("Landung: Wurzel aus den ersten beiden Segmenten ohne Query; Rundgang bleibt streng (getSessionRoot)", () => {
    expect(loginLandingRoot(back)).toBe(`${lpis}/kdcs/a/b/`);
    expect(loginLandingRoot(`${lpis}/kdcs/a/b?${oidc}`)).toBe(`${lpis}/kdcs/a/b/`);
    expect(loginLandingRoot(`${lpis}/kdcs/a/b/start?error=x&state=y`)).toBeUndefined();
    expect(loginLandingRoot(`${lpis}/kdcs/a/b/start`)).toBeUndefined();
    expect(getSessionRoot(`${lpis}/kdcs/a/b/start`)).toBeUndefined();
    expect(getSessionRoot(`${lpis}/kdcs/a.b/c/`)).toBeUndefined();
    // LB-ERK3-N1 F2: Die Probe (isOidcReturn) bleibt beim Stand d346ddb; die erweiterten Formen gelten nur im Login-Fenster.
    expect(isOidcReturn(back)).toBe(false);
    expect(isOidcErrorReturn(`${lpis}/kdcs/a/b/start?error=x`)).toBe(false);
    expect(isLoginOidcError(`${lpis}/kdcs/a/b/start?error=x`)).toBe(true);
  });
});

describe("Diagnose v5 (OR-ERK3 §3)", () => {
  test("E13: Guard → method unknown, source guard; Filter → echte Methode; kdcsShape nur bei kdcs-other; after vom Aufrufer", () => {
    expect(blockedDiagnosis(`${lpis}/kdcs/a/b/c/d?${oidc}`, "unknown", "mainFrame", { source: "guard", after: "wu-auth" })).toEqual({
      hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "kdcs-other", kdcsShape: "deeper",
      query: "oidc-only", otherKind: "n-a", after: "wu-auth", host: "n-a",
    });
    expect(blockedDiagnosis(`${lpis}/kdcs/a/b/start?${oidc}`, "POST", "mainFrame", { source: "filter", after: "wu-auth" }))
      .toMatchObject({ method: "POST", source: "filter", kdcsShape: "one-extra" });
    expect(blockedDiagnosis(`${lpis}/kdcs/a.b/c/?x=1`, "GET", "mainFrame", { source: "filter", after: "lpis" }))
      .toMatchObject({ lpisPath: "kdcs-other", kdcsShape: "bad-chars" });
    expect(blockedDiagnosis(`${lpis}/lpispd`, "GET", "mainFrame", { source: "filter", after: "none" })).toMatchObject({ kdcsShape: "n-a" });
    expect(blockedDiagnosis("https://example.invalid/", "PUT", "other", { source: "window-open", after: "none" }))
      .toMatchObject({ method: "other", kdcsShape: "n-a", source: "window-open" });
  });
  test("E12: keine Segment- oder OIDC-Werte in der Diagnose", () => {
    const diagnosis = blockedDiagnosis(`${lpis}/kdcs/MARKER-SEG-A/MARKER-SEG-B/WLDEL?${oidc}`, "unknown", "mainFrame", { source: "guard", after: "wu-auth" });
    expect(JSON.stringify(diagnosis)).not.toMatch(/MARKER|kdcs\/|wu\.ac\.at|code=|state=/);
  });
});

describe("Schema v5 (E14)", () => {
  const v5 = {
    ...emptyExportV5,
    login: { steps: 2, trail: [{ hostClass: "wu-auth", allowed: true }, { hostClass: "lpis", allowed: false }], truncated: false,
      outcome: "oidc-error", returns: { count: 2, shapes: ["session-no-slash", "one-extra"] } },
    blocked: [
      { hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "kdcs-other", kdcsShape: "deeper",
        query: "oidc-only", otherKind: "n-a", after: "wu-auth", count: 1 },
    ],
  };
  test("gültiger v5-Bericht; geschrieben wird nur v5", () => {
    expect(parseExportV5(v5)).toEqual({ ok: true, value: v5 });
    expect(parseExport(v5).ok).toBe(true);
    expect(parseExportV5({ ...emptyExport, schemaVersion: 4 }).ok).toBe(false);
  });
  test.each([
    ["Zusatzfeld im Eintrag", { blocked: [{ ...v5.blocked[0], host: "x" }] }],
    ["fremde Methode", { blocked: [{ ...v5.blocked[0], method: "PUT" }] }],
    ["fremde Quelle", { blocked: [{ ...v5.blocked[0], source: "network" }] }],
    ["kdcsShape ohne kdcs-other", { blocked: [{ ...v5.blocked[0], lpisPath: "lpis" }] }],
    ["kdcs-other ohne kdcsShape", { blocked: [{ ...v5.blocked[0], kdcsShape: "n-a" }] }],
    ["fremdes after", { blocked: [{ ...v5.blocked[0], after: "lpis.wu.ac.at" }] }],
    ["drei Rückleitungen", { login: { ...v5.login, returns: { count: 3, shapes: ["session"] } } }],
    ["fremde Form", { login: { ...v5.login, returns: { count: 1, shapes: ["deeper"] } } }],
    ["fremdes Ergebnis", { login: { ...v5.login, outcome: "ok" } }],
    ["fehlendes returns", { login: { steps: 0, trail: [], truncated: false } }],
    ["Zusatzfeld oben", { extra: 1 }],
  ] as const)("abgelehnt: %s", (_name, patch) => {
    expect(parseExport({ ...v5, ...patch }).ok).toBe(false);
  });
  test("v4-Bericht bleibt lesbar und wird in v5 überführt (ohne v4-Sperrliste)", () => {
    const v4: ExplorationExportV4 = {
      ...emptyExportV5, schemaVersion: 4, login: { steps: 1, trail: [{ hostClass: "lpis", allowed: false }], truncated: false, outcome: "blocked-redirect" },
      blocked: [{ hostClass: "lpis", resource: "mainFrame", method: "other", lpisPath: "kdcs-other", query: "oidc-only", otherKind: "n-a", count: 4 }],
    };
    const parsed = parseExport(v4);
    expect(parsed).toEqual({ ok: true, value: v4 });
    expect(parseExport({ ...v4, blocked: [{ ...v4.blocked[0], method: "unknown" }] }).ok).toBe(false);
    const upgraded = upgradeV4(v4);
    expect(parseExportV5(upgraded).ok).toBe(true);
    expect(upgraded.login).toEqual({ ...v4.login, returns: { count: 0, shapes: [] } });
    expect(upgraded.blocked).toEqual([]);
  });
  test("neue Vokabeln stehen im Schema (Grundlage der Sichtprüfung D-096)", () => {
    const words = schemaWords();
    for (const word of ["source", "kdcsShape", "after", "returns", "unknown", "guard", "window-open", "oidc-error", "session-root-failed", "one-extra"]) {
      expect(words.has(word), word).toBe(true);
    }
  });
});
