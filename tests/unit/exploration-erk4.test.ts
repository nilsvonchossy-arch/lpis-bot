import { describe, expect, test } from "vitest";
import { blockedDiagnosisV7 } from "../../src/main/exploration-anonymizer.js";
import {
  canLoadPostReturn, canNavigatePostReturn, isLpisPostReturnRedirect, postReturnRoot, queryDiagnosis, queryHasForbiddenToken,
} from "../../src/main/exploration-policy.js";
import {
  blockedInvariantGaps, emptyExport, emptyExportV5, parseExport, parseExportV5, parseExportV6, schemaWords, upgradeV5,
  type ExplorationExportV5, type ExplorationExportV6,
} from "../../src/shared/exploration-schema.js";

/** LB-ERK4 (OR-ERK4): Regel „LPIS-Weiterleitung nach der Rückleitung“, Query-Diagnose und Schema v6 (G11). */

const lpis = "https://lpis.wu.ac.at";
const oidc = "code=MARKER-CODE&state=MARKER-STATE";
const back = `${lpis}/kdcs/a/b?${oidc}`;

describe("isLpisPostReturnRedirect (OR-ERK4 §1 Bedingungen 2–5)", () => {
  test.each([
    ["ein Segment mehr mit Query", `${lpis}/kdcs/a/b/start?x=1`, "one-extra"],
    ["mit Schrägstrich", `${lpis}/kdcs/a/b/start/`, "one-extra-slash"],
    ["leere Query", `${lpis}/kdcs/a/b/start?`, "one-extra"],
    ["X mit Punkt und Tilde", `${lpis}/kdcs/a/b/x.y~z`, "one-extra"],
    ["8 Schlüssel", `${lpis}/kdcs/a/b/s?${Array.from({ length: 8 }, (_, i) => `k${i}=1`).join("&")}`, "one-extra"],
  ])("zugelassen: %s", (_name, target, shape) => {
    expect(isLpisPostReturnRedirect(back, target)).toBe(shape);
  });

  test.each([
    ["andere Session", `${lpis}/kdcs/a/c/start`],
    ["andere Instanz", `${lpis}/kdcs/z/b/start`],
    ["Session anders geschrieben", `${lpis}/kdcs/A/b/start`],
    ["Präfix großgeschrieben, Session gleich, aber X mit Verbot", `${lpis}/KDCS/a/b/Logout`],
    ["zwei Segmente mehr", `${lpis}/kdcs/a/b/x/y`],
    ["nur die Session", `${lpis}/kdcs/a/b/`],
    ["X = ..", `${lpis}/kdcs/a/b/..`],
    ["kodiertes Punkt-Segment", `${lpis}/kdcs/a/b/%2e%2e`],
    ["Backslash", `${lpis}/kdcs/a/b\\x`],
    ["Tabulator", `${lpis}/kdcs/a/b/x\t`],
    ["X zu lang", `${lpis}/kdcs/a/b/${"x".repeat(129)}`],
    ["X mit fremdem Zeichen", `${lpis}/kdcs/a/b/x%20y`],
    ["Verbot in X", `${lpis}/kdcs/a/b/WLDEL`],
    ["Verbot im Wert", `${lpis}/kdcs/a/b/s?a=austragen`],
    ["Verbot kodiert", `${lpis}/kdcs/a/b/s?a=%6Cogout`],
    ["Verbot im Schlüssel", `${lpis}/kdcs/a/b/s?abmelden=1`],
    ["fehlerhafte Kodierung", `${lpis}/kdcs/a/b/s?a=%E0%A4`],
    ["OIDC-Schlüssel code", `${lpis}/kdcs/a/b/s?code=1`],
    ["OIDC-Schlüssel iss", `${lpis}/kdcs/a/b/s?iss=1`],
    ["Fehlerschlüssel", `${lpis}/kdcs/a/b/s?error_description=1`],
    ["doppelter Schlüssel", `${lpis}/kdcs/a/b/s?x=1&x=2`],
    ["Schlüssel mit Bindestrich", `${lpis}/kdcs/a/b/s?a-b=1`],
    ["Schlüssel zu lang", `${lpis}/kdcs/a/b/s?${"k".repeat(33)}=1`],
    ["leerer Schlüssel", `${lpis}/kdcs/a/b/s?=1`],
    ["9 Schlüssel", `${lpis}/kdcs/a/b/s?${Array.from({ length: 9 }, (_, i) => `k${i}=1`).join("&")}`],
    ["Query über 512 Zeichen", `${lpis}/kdcs/a/b/s?k=${"1".repeat(511)}`],
    ["Fragment", `${lpis}/kdcs/a/b/s#x`],
    ["leerer Fragmenttrenner", `${lpis}/kdcs/a/b/s#`],
    ["Port", "https://lpis.wu.ac.at:444/kdcs/a/b/s"],
    ["Benutzerteil", "https://u@lpis.wu.ac.at/kdcs/a/b/s"],
    ["anderer Host", "https://lpis.wu.ac.at.evil.example/kdcs/a/b/s"],
    ["http", "http://lpis.wu.ac.at/kdcs/a/b/s"],
  ])("gesperrt: %s", (_name, target) => {
    expect(isLpisPostReturnRedirect(back, target)).toBeUndefined();
  });

  test("Grenze 512 Zeichen genau → zugelassen", () => {
    expect(isLpisPostReturnRedirect(back, `${lpis}/kdcs/a/b/s?k=${"1".repeat(510)}`)).toBe("one-extra");
  });

  test("Ausgangspunkt muss eine Rückleitung nach OR-ERK3 sein", () => {
    expect(isLpisPostReturnRedirect(`${lpis}/kdcs/a/b`, `${lpis}/kdcs/a/b/s`)).toBeUndefined();
    expect(isLpisPostReturnRedirect(`${lpis}/kdcs/a/b/WLDEL?${oidc}`, `${lpis}/kdcs/a/b/s`)).toBeUndefined();
    expect(isLpisPostReturnRedirect(`${lpis}/lpis?${oidc}`, `${lpis}/kdcs/a/b/s`)).toBeUndefined();
  });

  test("Bedingung 6/7: nur Hauptrahmen am Guard, nur GET-Hauptrahmen im Filter", () => {
    const target = `${lpis}/kdcs/a/b/start?x=1`;
    expect(canNavigatePostReturn(back, target, true)).toBe(true);
    expect(canNavigatePostReturn(back, target, false)).toBe(false);
    expect(canLoadPostReturn(back, target, "GET", "mainFrame")).toBe(true);
    expect(canLoadPostReturn(back, target, "POST", "mainFrame")).toBe(false);
    expect(canLoadPostReturn(back, target, "GET", "subFrame")).toBe(false);
  });

  test("Landung: Wurzel /kdcs/S1/S2/ ohne Query, Präfix in der Schreibweise der Adresse", () => {
    expect(postReturnRoot(`${lpis}/kdcs/a/b/start?x=1`)).toBe(`${lpis}/kdcs/a/b/`);
    expect(postReturnRoot(`${lpis}/KDCS/a/b/start/`)).toBe(`${lpis}/KDCS/a/b/`);
    expect(postReturnRoot(`${lpis}/lpis`)).toBeUndefined();
  });
});

describe("Query-Diagnose v6 (OR-ERK4 §2), nur Klassen", () => {
  test.each([
    ["?x=1", { queryKeys: "1", queryKeyShape: "short-alpha", queryValueShape: "digits", queryForbidden: "no" }],
    ["?a=1&bb=2", { queryKeys: "2", queryKeyShape: "short-alpha", queryValueShape: "digits" }],
    ["?abcdefghi=abc", { queryKeys: "1", queryKeyShape: "long-alpha", queryValueShape: "alnum-short" }],
    ["?k1=x&k2=y&k3=z", { queryKeys: "3-8", queryKeyShape: "with-digits", queryValueShape: "alnum-short" }],
    ["?a=abcdefghijklmnopq", { queryValueShape: "alnum-long" }],
    ["?a=%41b", { queryValueShape: "encoded" }],
    ["?a=a.b", { queryValueShape: "other" }],
    ["?a", { queryValueShape: "empty" }],
    ["?a-b=1", { queryKeyShape: "other" }],
    [`?${Array.from({ length: 9 }, (_, i) => `k${i}=1`).join("&")}`, { queryKeys: "more" }],
    ["?aktion=abmelden", { queryForbidden: "yes" }],
  ] as const)("%s", (search, expected) => {
    expect(queryDiagnosis(search)).toMatchObject(expected);
  });

  test("Verbotsmuster nach Dekodierung, auch mit +", () => {
    expect(queryHasForbiddenToken("?a=%61%62%6d%65%6c%64")).toBe(true);
    expect(queryHasForbiddenToken("?a=aus+trag")).toBe(false);
    expect(queryHasForbiddenToken("?a=lv%44EL")).toBe(true);
    expect(queryHasForbiddenToken("?a=model")).toBe(true); // `del` ist bewusst breit (Vorgabe)
    expect(queryHasForbiddenToken("?a=start")).toBe(false);
  });

  test("Diagnose ab v6: sameSession nur bei kdcs-other; keine Werte, Segmente oder Schlüsselnamen", () => {
    const session = ["MARKER-I", "MARKER-S"] as const;
    const same = blockedDiagnosisV7(`${lpis}/kdcs/MARKER-I/MARKER-S/MARKERX?MARKERKEY=MARKERVALUE`, "unknown", "mainFrame",
      { source: "guard", after: "lpis", session });
    expect(same).toMatchObject({ sameSession: "yes", query: "other", queryKeys: "1", queryKeyShape: "long-alpha", queryValueShape: "alnum-short" });
    expect(JSON.stringify(same)).not.toMatch(/MARKER|kdcs\//);
    const other = blockedDiagnosisV7(`${lpis}/kdcs/MARKER-I/OTHER/x`, "GET", "mainFrame", { source: "filter", after: "lpis", session });
    expect(other).toMatchObject({ sameSession: "no", query: "none", queryKeys: "n-a" });
    const noReturn = blockedDiagnosisV7(`${lpis}/kdcs/MARKER-I/OTHER/x`, "GET", "mainFrame", { source: "filter", after: "lpis" });
    expect(noReturn).toMatchObject({ sameSession: "n-a" });
    expect(blockedDiagnosisV7(`${lpis}/lpis?x=1`, "GET", "mainFrame", { source: "filter", after: "none", session })).toMatchObject({ sameSession: "n-a" });
  });
});

describe("G11: Schema v6 geschlossen; v4/v5 weiter gültig", () => {
  const entry = {
    hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "kdcs-other", kdcsShape: "one-extra",
    query: "other", queryKeys: "3-8", queryKeyShape: "short-alpha", queryValueShape: "digits", queryForbidden: "no",
    sameSession: "yes", otherKind: "n-a", after: "lpis", count: 1,
  } as const;
  const v6: ExplorationExportV6 = {
    ...emptyExport, schemaVersion: 6,
    network: [{ hostClass: "lpis", allowed: false, count: 3 }],
    login: { ...emptyExport.login, landing: "post-return", followups: { count: 1, shapes: ["one-extra"] } },
    blocked: [entry],
    blockedDropped: [{ hostClass: "lpis", reason: "checkpoint-old", count: 2 }],
  };
  test("gültiger v6-Bericht; Invariante erfüllt", () => {
    expect(parseExportV6(v6)).toEqual({ ok: true, value: v6 });
    expect(parseExport(v6).ok).toBe(true);
    expect(blockedInvariantGaps(v6)).toEqual({});
    expect(blockedInvariantGaps({ ...v6, blockedDropped: [] })).toEqual({ lpis: 2 });
    expect(parseExportV6(emptyExportV5).ok).toBe(false);
  });
  test.each([
    ["Zusatzfeld im Eintrag", { blocked: [{ ...entry, key: "x" }] }],
    ["fremde Schlüsselzahl", { blocked: [{ ...entry, queryKeys: "9" }] }],
    ["Query-Diagnose ohne query other", { blocked: [{ ...entry, query: "none" }] }],
    ["query other ohne Query-Diagnose", { blocked: [{ ...entry, queryForbidden: "n-a" }] }],
    ["sameSession ohne kdcs-other", { blocked: [{ ...entry, lpisPath: "lpis", kdcsShape: "n-a" }] }],
    ["fremder Grund", { blockedDropped: [{ hostClass: "lpis", reason: "lost", count: 1 }] }],
    ["Grund mit Zähler 0", { blockedDropped: [{ hostClass: "lpis", reason: "limit", count: 0 }] }],
    // LB-ERK5 (D-234): `followups` zählt die Schritte der Login-Kette, höchstens 3 Stellen.
    ["Zähler über 999", { login: { ...v6.login, followups: { count: 1000, shapes: [] } } }],
    ["fremde Form", { login: { ...v6.login, followups: { count: 1, shapes: ["deeper"] } } }],
    ["fremde Landung", { login: { ...v6.login, landing: "kdcs" } }],
    ["fehlendes blockedDropped", { blockedDropped: undefined }],
    ["Zusatzfeld oben", { extra: 1 }],
  ] as const)("abgelehnt: %s", (_name, patch) => {
    expect(parseExport({ ...v6, ...patch }).ok).toBe(false);
  });
  test("v5 bleibt lesbar; v5 → v6 nimmt query-other-Einträge nicht mit und schließt jede Lücke über checkpoint-old", () => {
    const v5: ExplorationExportV5 = {
      ...emptyExportV5,
      network: [{ hostClass: "lpis", allowed: false, count: 5 }, { hostClass: "other", allowed: false, count: 1 }],
      blocked: [
        { hostClass: "lpis", resource: "mainFrame", method: "unknown", source: "guard", lpisPath: "kdcs-other", kdcsShape: "one-extra", query: "other", otherKind: "n-a", after: "lpis", count: 1 },
        { hostClass: "other", resource: "script", method: "GET", source: "filter", lpisPath: "n-a", kdcsShape: "n-a", query: "n-a", otherKind: "none", after: "none", count: 1 },
      ],
    };
    expect(parseExportV5(v5).ok).toBe(true);
    expect(parseExport(v5)).toEqual({ ok: true, value: v5 });
    const upgraded = upgradeV5(v5);
    expect(parseExportV6(upgraded).ok).toBe(true);
    expect(upgraded.blocked).toHaveLength(1);
    expect(upgraded.blocked[0]).toMatchObject({ hostClass: "other", queryKeys: "n-a", sameSession: "n-a" });
    expect(upgraded.blockedDropped).toEqual([{ hostClass: "lpis", reason: "checkpoint-old", count: 5 }]);
    expect(upgraded.login).toMatchObject({ followups: { count: 0, shapes: [] }, landing: "none" });
    expect(blockedInvariantGaps(upgraded)).toEqual({});
  });
  test("neue Vokabeln: Sichtprüfung D-096 (keine Zahl über 3 Stellen, kein Freitext)", () => {
    const words = [...schemaWords()];
    for (const word of ["queryKeys", "queryKeyShape", "queryValueShape", "queryForbidden", "sameSession", "blockedDropped",
      "checkpoint-old", "post-return", "one-extra-slash", "3-8", "followups", "landing"]) expect(words).toContain(word);
    for (const word of words) expect(word).not.toMatch(/\d{2}/);
  });
});
