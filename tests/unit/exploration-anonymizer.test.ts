import { expect, test } from "vitest";
import { anonymize, anonymizeHost, anonymizeLoginUrl, blockedDiagnosis, observeAlert, observeProbe } from "../../src/main/exploration-anonymizer.js";

test("ersetzt Namen, Matrikelnummer, Mailadresse und beide Sessionsegmente", () => {
  const text = '<p>Beispiel Person (h00000001), demo@example.invalid</p><a href="/kdcs/DEMO-INSTANZ/DEMO-SESSION/DLVO?SPP=900001">';
  expect(anonymize(text, ["Beispiel Person"])).toBe(
    '<p>NAME (MATRIKELNUMMER), EMAIL</p><a href="/kdcs/INSTANZ/SESSION/DLVO?SPP=900001">',
  );
});

test("ersetzt sieben- und achtstellige Nummern an Wortgrenzen", () => {
  expect(anonymize("0000002 H00000003 123456789 S900001 9001 16:00")).toBe(
    "MATRIKELNUMMER MATRIKELNUMMER 123456789 S900001 9001 16:00",
  );
});

test("ersetzt Mailadressen in mailto-Links, auch mit kodiertem At-Zeichen", () => {
  expect(anonymize("mailto:demo%40example.invalid demo&#64;example.invalid")).toBe("mailto:EMAIL EMAIL");
});

test("maskiert den Sessionpfad auch ohne abschließenden Schrägstrich", () => {
  expect(anonymize("https://example.invalid/kdcs/TEST-INSTANZ/TEST-SESSION")).toBe(
    "https://example.invalid/kdcs/INSTANZ/SESSION",
  );
});

test("verarbeitet Namensvarianten, Sonderzeichen und HTML-Escaping", () => {
  expect(anonymize("BEISPIEL\nPERSON · Demo (Test) · Test &amp; Probe", [
    "Beispiel Person", "Demo (Test)", "Test & Probe",
  ])).toBe("NAME · NAME · NAME");
});

test("erhält andere Wörter und ersetzt wiederholte Angaben konsistent", () => {
  const result = anonymize("Modellname Demo Demo / 9001", ["Demo", " "]);
  expect(result).toBe("Modellname NAME NAME / 9001");
  expect(anonymize(result, ["Demo"])).toBe(result);
});

test.each([
  ["lpis.wu.ac.at", "lpis.wu.ac.at"],
  ["LOGIN.MICROSOFTONLINE.COM", "login.microsoftonline.com"],
  ["short.wu.ac.at", "short.wu.ac.at"],
  ["logincdn.msauth.net", "logincdn.msauth.net"],
  ["aadcdn.msftauthimages.net", "aadcdn.msftauthimages.net"],
  ["catalog.wu.ac.at", "catalog.wu.ac.at"],
  ["login.demo-person.example.co.uk", "example.co.uk"],
  ["tenant.customer.co.za", "customer.co.za"],
  ["tenant.customer.com.mx", "customer.com.mx"],
  ["tenant.customer.org.au", "customer.org.au"],
  ["tenant.customer.unknown.mx", "unknown.mx"],
  ["co.za", "co.za"],
  ["demo-person.example.invalid", "example.invalid"],
  ["demo-person.login.microsoftonline.com", "microsoftonline.com"],
  ["login.microsoftonline.com.example.invalid", "example.invalid"],
  ["demo-person.sharepoint.com", "sharepoint.com"],
  ["127.0.0.1", "HOST-MASKIERT"],
])("maskiert Hostnamen für S-09 anhand bekannter Diensthosts (%s)", (host, expected) => {
  expect(anonymizeHost(host)).toBe(expected);
});

test("behält Login-Parameternamen und maskiert Tenant, Werte, Pfad, Fragment und Zugangsdaten", () => {
  const guid = "12345678-1234-4000-8000-0123456789ab";
  const url = `https://demo:pass@login.microsoftonline.com/${guid}/oauth2/v2.0/authorize/demo-person?login_hint=NAME%40example.invalid&state=MARKeR&state=2#SECRET`;
  expect(anonymizeLoginUrl(url)).toBe("https://login.microsoftonline.com/TENANT/oauth2/v2.0/authorize/PFAD?login_hint=WERT&state=WERT&state=WERT");
  expect(anonymizeLoginUrl("https://lpis.wu.ac.at/kdcs/PRIVATE-INSTANCE/PRIVATE-SESSION/")).toBe("https://lpis.wu.ac.at/kdcs/INSTANZ/SESSION/");
  expect(anonymizeLoginUrl("data:text/plain,TEST")).toBeUndefined();
});

test("Login-URLs maskieren den Prüfermarker auch als decodierten Query-Schlüssel", () => {
  const url = "https://login.microsoftonline.com/common?Mira.Fiktiv=MARKER&state=MARKER&LV=9001&Mira%2EFiktiv=WERT&Anders=1";
  const sanitized = "https://login.microsoftonline.com/common?k1=WERT&state=WERT&LV=WERT&k1=WERT&k2=WERT";
  expect(anonymizeLoginUrl(url)).toBe(sanitized);
  expect(anonymizeLoginUrl(sanitized)).toBe(sanitized);
});

test("Proben geben Start und Dauer relativ aus und prüfen den Wechsel nur bei zwei bekannten Pfaden", () => {
  const result = observeProbe("silent", 1_000_000, 1_135_000, 10.6, "old", "new");
  expect(result).toEqual({ result: "silent", minutesSinceLogin: 2.25, durationS: 0, sessionPathChanged: true });
  // K1 (D-105): ganze Sekunden, kaufmännisch gerundet.
  expect(observeProbe("direct", 0, 0, 2_300, undefined, undefined).durationS).toBe(2);
  expect(observeProbe("direct", 0, 0, 2_500, undefined, undefined).durationS).toBe(3);
  expect(observeProbe("direct", 0, 0, 1, "same", "same").sessionPathChanged).toBe(false);
  expect(observeProbe("expired", 0, 0, 1, "old", undefined).sessionPathChanged).toBe(false);
});

test("passive Alerts enthalten nur die Kategorie und die Regel-ID", () => {
  expect(observeAlert("Auf der Warteliste. DEMO-ALERT")).toEqual({ category: "WAITLISTED", ruleId: "alert-waitlist" });
  expect(observeAlert("DEMO-ALERT")).toEqual({ category: "UNCLEAR", ruleId: "alert-insufficient-evidence" });
});

const lpisDiag = (lpisPath: string, query: string) => ({ lpisPath, query, otherKind: "n-a" });
const otherDiag = (otherKind: string) => ({ hostClass: "other", lpisPath: "n-a", query: "n-a", otherKind });
test.each([
  ["https://lpis.wu.ac.at/lpispd?state=PRIVATE-STATE&code=PRIVATE-CODE&session_state=c", "GET", "subFrame",
    { hostClass: "lpis", resource: "subFrame", method: "GET", ...lpisDiag("lpispd", "oidc-only") }],
  ["https://lpis.wu.ac.at/lpis?error=login_required&state=PRIVATE-STATE", "POST", "mainFrame",
    { hostClass: "lpis", resource: "mainFrame", method: "POST", ...lpisDiag("lpis", "oidc-error") }],
  ["https://lpis.wu.ac.at/lpispd?code=PRIVATE-CODE&redirect=x", "GET", "mainFrame",
    { hostClass: "lpis", resource: "mainFrame", method: "GET", ...lpisDiag("lpispd", "oidc-plus-other") }],
  ["https://lpis.wu.ac.at/kdcs/PRIVATE-I/PRIVATE-S/", "POST", "mainFrame",
    { hostClass: "lpis", resource: "mainFrame", method: "POST", ...lpisDiag("session", "none") }],
  ["https://lpis.wu.ac.at/kdcs/PRIVATE-CALLBACK/", "GET", "mainFrame",
    { hostClass: "lpis", resource: "mainFrame", method: "GET", ...lpisDiag("kdcs-other", "none") }],
  ["https://lpis.wu.ac.at/favicon.ico?v=2", "GET", "image", { hostClass: "lpis", resource: "image", method: "GET", ...lpisDiag("favicon", "other") }],
  ["https://lpis.wu.ac.at/kdcs/PRIVATE-I/PRIVATE-S/WLDEL?SPP=1", "GET", "ping",
    { hostClass: "lpis", resource: "other", method: "GET", ...lpisDiag("kdcs-other", "other") }],
  ["https://lpis.wu.ac.at/static/x.css", "GET", "stylesheet", { hostClass: "lpis", resource: "stylesheet", method: "GET", ...lpisDiag("other", "none") }],
  ["https://device.login.microsoftonline.com/PRIVATE", "GET", "subFrame", { resource: "subFrame", method: "GET", ...otherDiag("ms-login-subdomain") }],
  ["https://browser.events.data.microsoft.com/OneCollector", "POST", "xhr", { resource: "xhr", method: "POST", ...otherDiag("ms-family") }],
  ["https://autologon.microsoftazuread-sso.com/x", "GET", "subFrame", { resource: "subFrame", method: "GET", ...otherDiag("ms-family") }],
  ["https://notmicrosoft.com/x", "PUT", "webSocket", { resource: "other", method: "other", ...otherDiag("none") }],
  ["https://login.microsoftonline.com/common", "GET", "font",
    { hostClass: "microsoft-login", resource: "font", method: "GET", lpisPath: "n-a", query: "n-a", otherKind: "n-a" }],
] as const)("OR-ERK1 §4 Diagnose gesperrter Anfrage %s", (url, method, resourceType, expected) => {
  // LB-ERK3 (v5): Quelle, Form und Vorschritt kommen vom Aufrufer bzw. aus der Form; der v4-Teil bleibt gleich.
  const diagnosis = blockedDiagnosis(url, method, resourceType, { source: "filter", after: "none" });
  const { source, kdcsShape, after, host, ...v4 } = diagnosis!;
  expect(v4).toEqual(expected);
  expect({ source, after }).toEqual({ source: "filter", after: "none" });
  expect(kdcsShape).toEqual(expected.lpisPath === "kdcs-other" ? expect.any(String) : "n-a");
  // D-364: Nur host darf den öffentlichen Microsoft-Host bzw. die letzten zwei Labels enthalten.
  expect(host).toBe(expected.hostClass === "lpis" ? "n-a" : new URL(url).hostname);
  expect(JSON.stringify(v4)).not.toMatch(/wu\.ac\.at|microsoft\.com|microsoftonline|PRIVATE|state=|SPP|OneCollector|sso|device/);
});

test("LB-46 Diagnose: ungültige Adresse liefert nichts", () => {
  expect(blockedDiagnosis("not a url", "GET", "mainFrame", { source: "filter", after: "none" })).toBeUndefined();
});
