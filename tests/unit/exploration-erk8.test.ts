import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { blockedDiagnosisV7 } from "../../src/main/exploration-anonymizer.js";
import { microsoftFamilyKind } from "../../src/shared/navigation-allowlist.js";
import { canLoadLoginRequest, canNavigateLogin } from "../../src/main/exploration-policy.js";
import {
  blockedInvariantGaps, emptyExport, parseExport, parseExportV6, parseExportV7, upgradeV6,
} from "../../src/shared/exploration-schema.js";

const login = "login.microsoftonline.com";
const asset = "aadcdn.msauth.net";
const family = "browser.events.data.microsoft.com";
const subdomain = "device.login.microsoftonline.com";
const load = (host: string, method: string, resource: string) => canLoadLoginRequest(`https://${host}/x`, method, resource);

describe("LB-ERK8 D-364 – Anfragen des Login-Fensters", () => {
  test("1a Asset-GET für alle Unterressourcen", () => {
    for (const resource of ["stylesheet", "script", "image", "font", "xhr", "fetch", "other", "media", "ping"]) {
      expect(load(asset, "GET", resource), resource).toBe(true);
    }
  });
  test("1a Assets bleiben für Frames und andere Methoden gesperrt, auch POST xhr", () => {
    for (const frame of ["mainFrame", "subFrame"]) expect(load(asset, "GET", frame)).toBe(false);
    for (const method of ["POST", "HEAD", "OPTIONS"]) expect(load(asset, method, "xhr")).toBe(false);
  });
  test("1b Login-Host erlaubt HEAD und OPTIONS zusätzlich zu GET und POST", () => {
    for (const method of ["GET", "POST", "HEAD", "OPTIONS"]) {
      for (const resource of ["xhr", "fetch", "script", "other"]) expect(load(login, method, resource)).toBe(true);
    }
  });
  test("1b Login-Frames unverändert, weitere Methoden gesperrt", () => {
    for (const frame of ["mainFrame", "subFrame"]) {
      for (const method of ["GET", "POST"]) expect(load(login, method, frame)).toBe(true);
      for (const method of ["HEAD", "OPTIONS"]) expect(load(login, method, frame)).toBe(false);
    }
    expect(load(login, "PUT", "xhr")).toBe(false);
  });
  test.each([family, subdomain, "office.com"])("1c %s erlaubt die vier Datentypen", (host) => {
    for (const method of ["GET", "POST"]) {
      for (const resource of ["xhr", "fetch", "ping", "other"]) expect(load(host, method, resource)).toBe(true);
    }
  });
  test.each([family, subdomain])("1c %s sperrt Frames, Skripte und sonstige Ressourcen", (host) => {
    for (const resource of ["mainFrame", "subFrame", "script", "stylesheet", "font", "image", "media", "webSocket"]) {
      for (const method of ["GET", "POST"]) expect(load(host, method, resource)).toBe(false);
    }
    for (const method of ["HEAD", "OPTIONS", "PUT"]) expect(load(host, method, "xhr")).toBe(false);
    for (const main of [true, false]) expect(canNavigateLogin(`https://${host}/`, main)).toBe(false);
  });
  test("1d LPIS-Einstieg und WU-Anmeldung bleiben erlaubt", () => {
    expect(canLoadLoginRequest("https://lpis.wu.ac.at/lpis", "GET", "mainFrame")).toBe(true);
    expect(load("bach-id.wu.ac.at", "POST", "mainFrame")).toBe(true);
  });
  test("1d keine Freigabe für fremde Hosts, LPIS-POST, WU-OPTIONS oder unsichere URLs", () => {
    for (const host of ["notmicrosoft.com", `${login}.example.net`, "example.net", "lpis.wu.ac.at"]) {
      for (const method of ["GET", "POST"]) expect(load(host, method, "xhr")).toBe(false);
    }
    expect(load("bach-id.wu.ac.at", "OPTIONS", "xhr")).toBe(false);
    for (const url of [`http://${family}/`, `https://user@${family}/`, `https://${family}:8443/`]) {
      expect(canLoadLoginRequest(url, "POST", "xhr")).toBe(false);
    }
  });
});

const diagnosis = (host: string) => blockedDiagnosisV7(
  `https://PRIVATE:SECRET@${host}:8443/PRIVATE?code=MARKER#SECRET`, "PUT", "xhr", { source: "filter", after: "none" },
);
const report = (host: string) => ({ ...emptyExport, blocked: [{ ...diagnosis(host), count: 1 }] });

describe("LB-ERK8 – Hostdiagnose und Schema v7", () => {
  test.each([
    [login, login], [asset, asset], [family, family], [subdomain, subdomain],
    ["privat.sub.beispiel.net", "beispiel.net"], ["login.microsoft.com.beispiel.net", "beispiel.net"],
    ["lpis.wu.ac.at", "n-a"], ["bach-id.wu.ac.at", "n-a"], ["short.wu.ac.at", "n-a"], ["privat.wu.ac.at", "n-a"],
    ["localhost", "n-a"], ["127.0.0.1", "n-a"], ["[::1]", "n-a"], ["bad_label.microsoft.com", "n-a"],
  ])("%s enthält nur den zulässigen Hostanteil", (host, expected) => {
    const value = report(host);
    expect(value.blocked[0].host).toBe(expected);
    expect(JSON.stringify(value)).not.toMatch(/PRIVATE|SECRET|MARKER|8443|privat|code=/);
    expect(parseExportV7(value)).toEqual({ ok: true, value });
    expect(parseExport(value).ok).toBe(true);
    expect(parseExportV6(value).ok).toBe(false);
  });
  test("genau 253 Zeichen möglich, längere Hosts fallen auf n-a zurück", () => {
    const host = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(47), "microsoft.com"].join(".");
    expect(host).toHaveLength(253);
    expect(diagnosis(host)?.host).toBe(host);
    expect(parseExport(report(host)).ok).toBe(true);
    expect(diagnosis("d" + host)?.host).toBe("n-a");
  });
  test("Host ist Pflicht, auf Klasse, Zeichensatz und Länge beschränkt", () => {
    for (const [original, invalid] of [
      [login, "evil.example"], [asset, login], [family, login], [subdomain, family], ["lpis.wu.ac.at", login],
      ["bach.wu.ac.at", "bach.wu.ac.at"], ["example.net", "privat.example.net"], ["example.net", "example.net:443"],
      ["example.net", "a/b.net"], ["example.net", "a?b.net"], ["example.net", "a@b.net"], ["example.net", "A.net"],
      ["example.net", ""], ["example.net", "a".repeat(250) + ".net"], [family, "a_b.microsoft.com"],
    ]) {
      const entry = report(original).blocked[0];
      expect(parseExport({ ...emptyExport, blocked: [{ ...entry, host: invalid }] }).ok, invalid).toBe(false);
    }
    const { host, ...incomplete } = report(login).blocked[0];
    expect(parseExport({ ...emptyExport, blocked: [incomplete] }).ok).toBe(false);
  });
  test.each(["r6", "r7"])("unveränderter Bericht %s bleibt lesbar und als Zwischenstand überführbar", (name) => {
    const raw: unknown = JSON.parse(readFileSync(new URL(`../fixtures/exploration/${name}.json`, import.meta.url), "utf8"));
    expect(parseExport(raw)).toEqual({ ok: true, value: raw });
    expect(parseExportV7(raw).ok).toBe(false);
    const parsed = parseExportV6(raw);
    if (!parsed.ok) throw new Error(parsed.path);
    const upgraded = upgradeV6(parsed.value);
    expect(upgraded.blocked).toEqual(parsed.value.blocked.map(entry => ({ ...entry, host: "n-a" })));
    expect(parseExportV7(upgraded).ok).toBe(true);
    expect(blockedInvariantGaps(upgraded)).toEqual({});
  });
});

describe("LB-ERK8b D-364 – Login- und MFA-Domains der Microsoft-Familie", () => {
  const newHosts = [
    "login.microsoftonline-p.com", "adminwebservice.microsoftonline-p.net", "device.msftidentity.com",
    "adnotifications.phonefactor.net", "ajax.aspnetcdn.msecnd.net",
  ];
  test.each(newHosts)("%s gilt als ms-family, Diagnose mit exaktem Host, xhr erlaubt", (host) => {
    expect(microsoftFamilyKind(host)).toBe("ms-family");
    expect(diagnosis(host)?.host).toBe(host);
    for (const method of ["GET", "POST"]) {
      for (const resource of ["xhr", "fetch", "ping", "other"]) expect(load(host, method, resource), resource).toBe(true);
    }
  });
  test.each(newHosts)("%s sperrt Frames, Skripte und Navigation", (host) => {
    for (const resource of ["mainFrame", "subFrame", "script", "stylesheet", "font", "image", "media", "webSocket"]) {
      for (const method of ["GET", "POST"]) expect(load(host, method, resource), resource).toBe(false);
    }
    for (const main of [true, false]) expect(canNavigateLogin(`https://${host}/`, main)).toBe(false);
  });
  test.each(["office.net", "msocdn.com", "o365weve.com", "aka.ms"])("%s bleibt außerhalb der Familie und gesperrt", (host) => {
    expect(microsoftFamilyKind(host)).toBe("none");
    for (const resource of ["xhr", "fetch", "ping", "other"]) expect(load(host, "GET", resource), resource).toBe(false);
  });
  test.each(["microsoftonline-p.com.evil.example", "phonefactor.net.evil.example", "notmsecnd.net", "xmsftidentity.com"])(
    "Täuschung %s bleibt gesperrt", (host) => {
      for (const resource of ["xhr", "fetch", "ping", "other"]) expect(load(host, "GET", resource), resource).toBe(false);
    });
});
