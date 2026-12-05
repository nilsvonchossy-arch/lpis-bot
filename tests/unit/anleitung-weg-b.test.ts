import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

/**
 * LB-45b F6 (LB-W1-GP5): Doku-Test der PowerShell-Prüfungen in der Anleitung für Weg B. PowerShell läuft hier nicht;
 * geprüft werden die Struktur der Blöcke und die darin stehenden regulären Ausdrücke (.NET-Syntax hier gleich JS,
 * `-match` ist ohne Groß-/Kleinschreibung → Flag `i`).
 */
const guide = readFileSync(new URL("../../docs/anleitungen/erkundung-ohne-installer.md", import.meta.url), "utf8");
const blocks = [...guide.matchAll(/```powershell\n([\s\S]*?)```/g)].map(([, code]) => code);
const bundleBlock = blocks.find((code) => code.includes("SHA256SUMS.txt")) ?? "";
const zipBlock = blocks.find((code) => code.includes("SHASUMS256.txt")) ?? "";

/** Strukturmängel eines Prüfblocks; leer heißt bestanden. */
function problems(code: string, emptyCheck: boolean): string[] {
  const found: string[] = [];
  for (const line of code.split("\n")) {
    if (/\b(?:Get-Content|Get-FileHash|Test-Path|Get-ChildItem)\b/.test(line) && !line.includes("-LiteralPath")) found.push(`ohne -LiteralPath: ${line.trim()}`);
  }
  if (!code.includes("$ErrorActionPreference = 'Stop'")) found.push("Lesefehler brechen nicht ab");
  if ((code.match(/^\s*"OK: [^"]*"\s*$/gm) ?? []).length !== 1) found.push("nicht genau eine OK-Zeile");
  if (!/catch \{ "FEHLER: \$\(\$_\.Exception\.Message\)" \}/.test(code)) found.push("keine einzeilige FEHLER-Ausgabe");
  if (emptyCheck && !/\$zeilen\.Count -eq 0\) \{ throw/.test(code)) found.push("leere Liste nicht abgefangen");
  if (emptyCheck && !/zusätzliche Datei/.test(code)) found.push("zusätzliche Dateien nicht erkannt");
  if (emptyCheck && !/fehlende Datei/.test(code)) found.push("fehlende Dateien nicht erkannt");
  return found;
}

const regexIn = (code: string, marker: RegExp) => {
  const source = marker.exec(code)?.[1];
  if (!source) throw new Error(`Regex fehlt: ${marker}`);
  return new RegExp(source, "i");
};

describe("F6: Prüfung des App-Bündels", () => {
  test("Block bricht bei Lesefehler, leerer Liste, ungültiger Zeile, fehlender und zusätzlicher Datei ab; genau eine Ergebniszeile", () => {
    expect(blocks).toHaveLength(3);
    expect(problems(bundleBlock, true)).toEqual([]);
  });

  test("Gegenprobe: der alte Block (bis ee9e75a) fällt durch", () => {
    const old = "cd C:\\Platzhirsch-B\\app-bundle\nGet-Content SHA256SUMS.txt | ForEach-Object { $h, $p = $_ -split '  ', 2; if ((Get-FileHash $p -Algorithm SHA256).Hash -ne $h) { \"FEHLER: $p\" } }\n";
    expect(problems(old, true)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^ohne -LiteralPath/), "Lesefehler brechen nicht ab", "nicht genau eine OK-Zeile", "leere Liste nicht abgefangen",
    ]));
  });

  const line = regexIn(bundleBlock, /-notmatch '([^']+)'/);
  const traversal = regexIn(bundleBlock, /\$pfad -match '([^']+)'/);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const accepted = (entry: string) => {
    const match = line.exec(entry);
    return match !== null && !traversal.test(match[2]);
  };

  test("Zeilen im Format von scripts/app-bundle.mjs werden angenommen", () => {
    for (const path of ["package.json", "dist/main/main.cjs", "dist/renderer/assets/index-Bh9UxSVz.js", "dist/core/lpis/exploration-structure.js.map"]) {
      expect(accepted(`${hash(path)}  ${path}`), path).toBe(true);
    }
  });

  test.each([
    ["leere Zeile", ""],
    ["ein Leerzeichen", `${hash("a")} package.json`],
    ["kurzer Hash", `${hash("a").slice(1)}  package.json`],
    ["kein Hex", `${"g".repeat(64)}  package.json`],
    ["Elternordner", `${hash("a")}  dist/../../x`],
    ["Punktsegment", `${hash("a")}  dist/./x`],
    ["absoluter Pfad", `${hash("a")}  /etc/passwd`],
    ["Laufwerk", `${hash("a")}  C:/x`],
    ["Backslash", `${hash("a")}  dist\\x`],
    ["doppelter Schrägstrich", `${hash("a")}  dist//x`],
    ["PowerShell-Platzhalter *", `${hash("a")}  dist/*.js`],
    ["PowerShell-Platzhalter []", `${hash("a")}  dist/[ab].js`],
    ["Dot-Datei", `${hash("a")}  .npmrc`],
    ["Leerzeichen im Pfad", `${hash("a")}  dist/a b.js`],
    ["Zusatz am Ende", `${hash("a")}  package.json x`],
  ])("ungültige Zeile wird abgewiesen: %s", (_name, entry) => {
    expect(accepted(entry)).toBe(false);
  });
});

describe("Prüfung des Electron-ZIP (GP5: genau eine vollständige Dateinamen-Zeile)", () => {
  test("Block hat dieselbe Struktur", () => {
    expect(problems(zipBlock, false)).toEqual([]);
    expect(zipBlock).toMatch(/\$treffer\.Count -ne 1\) \{ throw/);
  });

  const entry = regexIn(zipBlock, /-match '([^']+)'/);
  test.each([
    [`${"a".repeat(64)} *electron-v42.11.18-win32-x64.zip`, true],
    [`${"a".repeat(64)}  electron-v42.11.18-win32-x64.zip`, true],
    [`${"a".repeat(64)} *electron-v42.11.18-win32-x64-symbols.zip`, false],
    [`${"a".repeat(64)} *electron-v42.11.18-win32-ia32.zip`, false],
    [`${"a".repeat(64)} *xelectron-v42.11.18-win32-x64.zip`, false],
    [`${"a".repeat(64)} *electron-v42x11x18-win32-x64.zip`, false],
  ])("%s → %s", (text, expected) => {
    expect(entry.test(text)).toBe(expected);
  });
});
