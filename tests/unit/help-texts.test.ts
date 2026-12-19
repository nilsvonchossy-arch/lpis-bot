import { expect, test } from "vitest";
import { texts } from "../../src/renderer/texte.js";

const { faq, troubleshooting, glossary } = texts.help;

const noEmpty = (entries: readonly (readonly string[])[]) => {
  for (const entry of entries) for (const value of entry) expect(value.trim().length).toBeGreaterThan(0);
};
const noDuplicates = (keys: readonly string[]) => {
  const normalized = keys.map((key) => key.trim().toLowerCase());
  expect(new Set(normalized).size).toBe(normalized.length);
};

test("AC-22: Hilfe hat FAQ, Fehlerbehebung und Glossar in sinnvoller Menge", () => {
  expect(faq.length).toBeGreaterThanOrEqual(8);
  expect(troubleshooting.length).toBeGreaterThanOrEqual(6);
  expect(glossary.length).toBeGreaterThanOrEqual(10);
});

test("AC-22: keine leeren Einträge in der Hilfe", () => {
  noEmpty(faq.map((entry) => [entry.frage, entry.antwort]));
  noEmpty(troubleshooting.map((entry) => [entry.problem, entry.loesung]));
  noEmpty(glossary.map((entry) => [entry.begriff, entry.erklaerung]));
});

test("AC-22: keine Dubletten in der Hilfe", () => {
  noDuplicates(faq.map((entry) => entry.frage));
  noDuplicates(faq.map((entry) => entry.antwort));
  noDuplicates(troubleshooting.map((entry) => entry.problem));
  noDuplicates(troubleshooting.map((entry) => entry.loesung));
  noDuplicates(glossary.map((entry) => entry.begriff));
  noDuplicates(glossary.map((entry) => entry.erklaerung));
});

test("AC-22: das Glossar erklärt die Pflichtbegriffe", () => {
  const terms = glossary.map((entry) => entry.begriff);
  for (const term of ["Planpunkt", "Wartelistenregel", "Übungs-LPIS", "Prüflauf", "Öffnungszeit", "Session"]) {
    expect(terms).toContain(term);
  }
});

test("AC-22: die Hilfe nennt die Zusagen an die Nutzerin", () => {
  const answers = Object.fromEntries(faq.map((entry) => [entry.frage, entry.antwort]));
  expect(answers["Sieht Platzhirsch mein Passwort?"]).toMatch(/liest nie ein Passwort/);
  expect(answers["Meldet Platzhirsch mich auch von Lehrveranstaltungen ab?"]).toMatch(/meldet dich nie ab/);
  expect(answers["Meldet Platzhirsch mich auch zu Prüfungen an?"]).toMatch(/^Nein\./);
  expect(answers["Wann klickt Platzhirsch wirklich in LPIS?"]).toMatch(/Nur für Lehrveranstaltungen, die du wirklich willst/);
});
