import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync, Visitor } from "vite";

// AC-22: Keine Benutzertexte außerhalb von src/renderer/texte.ts.
// Ein Fund ist ein Text mit mindestens einem Buchstaben an einer Stelle, die ein Mensch liest:
// JSX-Textknoten, Benutzer-Attribute und Dialog-/Benachrichtigungs-Optionen im Hauptprozess.
// Reine Zeichen wie „·“, „+“ oder Zahlen (ohne Buchstaben) sind technisch und erlaubt.

const sourceRoot = resolve(import.meta.dirname, "../src");
const textsFile = "src/renderer/texte.ts";

/** Attribute, die Menschen lesen (Tooltip, Vorlesen, Platzhalter, Bildtext, Beschriftung). */
const userAttributes = new Set(["title", "aria-label", "placeholder", "alt", "label"]);
/** Aufrufe im Hauptprozess, deren Optionen oder Argumente Menschen lesen. */
const dialogCallees = new Set(["showMessageBox", "showMessageBoxSync", "showErrorBox", "Notification", "createNotification"]);
const dialogKeys = new Set(["title", "message", "detail", "body", "subtitle", "checkboxLabel"]);

/**
 * Begründete Ausnahmen: { file: relativer Pfad, text: genauer Text, reason: Begründung }.
 * Aktuell ist keine nötig; jede neue Ausnahme braucht einen Grund.
 */
export const allowList = [];

const hasLetter = (text) => /\p{L}/u.test(text);

/** Sammelt Zeichenketten, die direkt als Wert erscheinen (Literal, Schablone, ?:, &&, ||, ??), ohne Vergleiche und Aufrufe. */
function collectStrings(node, out) {
  if (!node) return;
  switch (node.type) {
    case "Literal":
      if (typeof node.value === "string") out.push({ text: node.value, start: node.start });
      break;
    case "TemplateLiteral":
      for (const quasi of node.quasis) out.push({ text: quasi.value.cooked ?? quasi.value.raw, start: quasi.start });
      break;
    case "ConditionalExpression":
      collectStrings(node.consequent, out);
      collectStrings(node.alternate, out);
      break;
    case "LogicalExpression":
      collectStrings(node.left, out);
      collectStrings(node.right, out);
      break;
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      collectStrings(node.expression, out);
      break;
    default:
      break;
  }
}

function calleeName(callee) {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") return callee.property.name;
  return undefined;
}

/** Liefert Funde als `{ line, text }` für eine Quelle. */
export function findUserTexts(file, source) {
  const { errors, program } = parseSync(file, source);
  if (errors.length > 0) {
    throw new Error(`${file}: ${errors.map((error) => error.message).join(", ")}`);
  }
  const found = [];
  const attributeContainers = new WeakSet();
  const report = (strings) => {
    for (const { text, start } of strings) {
      if (hasLetter(text)) found.push({ line: source.slice(0, start).split("\n").length, text: text.trim() });
    }
  };
  const checkDialogArgument = (argument) => {
    if (!argument) return;
    if (argument.type === "ObjectExpression") {
      for (const property of argument.properties) {
        if (property.type !== "Property" || property.computed) continue;
        const key = property.key.type === "Identifier" ? property.key.name : property.key.value;
        if (dialogKeys.has(key)) {
          const strings = [];
          collectStrings(property.value, strings);
          report(strings);
        }
      }
    } else {
      const strings = [];
      collectStrings(argument, strings);
      report(strings);
    }
  };
  new Visitor({
    JSXText: (node) => report([{ text: node.value, start: node.start }]),
    JSXExpressionContainer: (node) => {
      // Kinder `{…}`; Attributwerte `title={…}` prüft JSXAttribute (zuerst besucht, merkt sich den Container).
      if (attributeContainers.has(node)) return;
      const strings = [];
      collectStrings(node.expression, strings);
      report(strings);
    },
    JSXAttribute: (node) => {
      if (node.value?.type === "JSXExpressionContainer") attributeContainers.add(node.value);
      if (node.name.type !== "JSXIdentifier" || !userAttributes.has(node.name.name) || !node.value) return;
      const strings = [];
      if (node.value.type === "JSXExpressionContainer") collectStrings(node.value.expression, strings);
      else collectStrings(node.value, strings);
      report(strings);
    },
    CallExpression: (node) => {
      const name = calleeName(node.callee);
      if (name && dialogCallees.has(name)) node.arguments.forEach(checkDialogArgument);
    },
    NewExpression: (node) => {
      const name = calleeName(node.callee);
      if (name && dialogCallees.has(name)) node.arguments.forEach(checkDialogArgument);
    },
  }).visit(program);
  return found.filter(({ text }) => !allowList.some((entry) => entry.text === text && entry.file === file));
}

export function readTextSources() {
  return readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:[cm]?ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts"))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ file: relative(resolve(sourceRoot, ".."), path).split("\\").join("/"), path }))
    .filter(({ file }) => file !== textsFile);
}

if (import.meta.main) {
  const files = readTextSources();
  const matches = files.flatMap(({ file, path }) =>
    findUserTexts(file, readFileSync(path, "utf8")).map(({ line, text }) => `${file}:${line}  ${JSON.stringify(text)}`),
  );
  console.log(`${matches.length} Benutzertexte außerhalb von texte.ts in ${files.length} Dateien`);
  if (matches.length > 0) {
    console.error(matches.join("\n"));
    process.exitCode = 1;
  }
}
