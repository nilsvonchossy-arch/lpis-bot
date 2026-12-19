import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { findUserTexts, readTextSources } from "../../scripts/check-texts.mjs";

const texts = (file, source) => findUserTexts(file, source).map(({ text }) => text);

test("meldet JSX-Textknoten mit Zeilennummer", () => {
  const source = 'export const A = () => (\n  <p>Hallo Welt</p>\n);';
  expect(findUserTexts("a.tsx", source)).toEqual([{ line: 2, text: "Hallo Welt" }]);
});

test("meldet Zeichenketten in Kind-Ausdrücken", () => {
  const source = 'export const A = ({ ok }) => <p>{ok ? "Fertig" : "Fehler"}{ok && `Bitte ${1} warten`}</p>;';
  expect(texts("a.tsx", source)).toEqual(["Fertig", "Fehler", "Bitte", "warten"]);
});

test("meldet Benutzer-Attribute, auch als Ausdruck", () => {
  const source = [
    'export const A = () => <>',
    '  <button title="Speichern" aria-label={"Schließen"} placeholder={`Name`} alt="Bild" label="Wahl" />',
    '</>;',
  ].join("\n");
  expect(texts("a.tsx", source)).toEqual(["Speichern", "Schließen", "Name", "Bild", "Wahl"]);
});

test("erlaubt Klassen, IDs, Rollen und Schlüssel", () => {
  const source = [
    'export const A = ({ tone, id }) => (',
    '  <div className={`card tone-${tone}`} id="main" role="alert" data-testid="x" key={id} type="button">',
    '    {id === "new" ? null : <span className="muted" />}',
    '  </div>',
    ');',
  ].join("\n");
  expect(texts("a.tsx", source)).toEqual([]);
});

test("erlaubt reine Zeichen und Zahlen", () => {
  const source = 'export const A = ({ n }) => <p><b>·</b> {"+"}{n} – 12:30 ({n}%)</p>;';
  expect(texts("a.tsx", source)).toEqual([]);
});

test("erlaubt Texte aus texte.ts", () => {
  const source = 'import { texts } from "./texte.js";\nexport const A = () => <p title={texts.a}>{texts.b}</p>;';
  expect(texts("a.tsx", source)).toEqual([]);
});

test("meldet Dialog- und Benachrichtigungstexte im Hauptprozess", () => {
  const source = [
    'dialog.showMessageBox(win, { type: "warning", title: "Achtung", message: `Fehler ${x}`, buttons: ["OK"], detail: "Mehr" });',
    'dialog.showErrorBox("Titel", "Inhalt");',
    'new Notification({ title: "Neu", body: "Text" });',
  ].join("\n");
  expect(texts("m.ts", source)).toEqual(["Achtung", "Fehler", "Mehr", "Titel", "Inhalt", "Neu", "Text"]);
});

test("erlaubt Dialoge mit Texten aus texte.ts", () => {
  const source = [
    'dialog.showMessageBox(win, { type: "warning", title: texts.halted, message: messages[kind], buttons: [texts.ok] });',
    'const n = new Notification({ title: texts.title, body: texts.body });',
  ].join("\n");
  expect(texts("m.ts", source)).toEqual([]);
});

test("Vergleichswerte und andere Aufrufe sind keine Benutzertexte", () => {
  const source = 'const ok = kind === "blocked-redirect"; log("session.login-halted", { reason: "x" }); other({ title: "Intern" });';
  expect(texts("m.ts", source)).toEqual([]);
});

test("im echten Code steht kein Benutzertext außerhalb von texte.ts", () => {
  const sources = readTextSources();
  expect(sources.length).toBeGreaterThan(20);
  expect(sources.some(({ file }) => file === "src/renderer/texte.ts")).toBe(false);
  const found = sources.flatMap(({ file, path }) => findUserTexts(file, readFileSync(path, "utf8")).map(({ line, text }) => `${file}:${line} ${text}`));
  expect(found).toEqual([]);
});
