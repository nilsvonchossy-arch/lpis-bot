import { expect, test } from "vitest";
import { anonymize, anonymizeHost } from "../../src/main/exploration-anonymizer.js";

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
  ["demo-person.example.invalid", "HOST-MASKIERT"],
  ["demo-person.login.microsoftonline.com", "HOST-MASKIERT"],
  ["login.microsoftonline.com.example.invalid", "HOST-MASKIERT"],
  ["127.0.0.1", "HOST-MASKIERT"],
])("maskiert Hostnamen für S-09 anhand bekannter Diensthosts (%s)", (host, expected) => {
  expect(anonymizeHost(host)).toBe(expected);
});
