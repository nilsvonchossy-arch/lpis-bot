/**
 * D-250 F2 (OR-ANSCHLUSS): Verbotsliste der Loader-Interna in `src/**`. Ein einfacher Textbann statt Mustererkennung:
 * Ein verschleierter Modulzugriff braucht eine dieser Formen, und die sind außerhalb der Positivliste verboten. Ergänzt
 * den Importgraphen (R5 bleibt wie in 4883281) und den Laufzeit-Nachweis in electron-smoke (`__platzhirschHostLoaded`).
 * Schranke gegen versehentliche Kopplung, keine Angreifergrenze (Restrisiko: docs/architektur/sperrtest.md).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface BannedForm {
  readonly form: string;
  readonly pattern: RegExp;
}

/** Die verbotenen Formen im Wortlaut der Entscheidung; jede hat eine Testvorlage in engine-sperre.test.ts. */
export const bannedLoaderForms: readonly BannedForm[] = [
  { form: "require.cache", pattern: /\brequire\s*\.\s*cache\b/ },
  { form: "require.resolve", pattern: /\brequire\s*\.\s*resolve\b/ },
  { form: "Module._load", pattern: /\bModule\s*\.\s*_load\b/ },
  { form: "_resolveFilename", pattern: /_resolveFilename\b/ },
  { form: "module.constructor", pattern: /\bmodule\s*\.\s*constructor\b/ },
  { form: "process.mainModule", pattern: /\bprocess\s*\.\s*mainModule\b/ },
  { form: "\"module\" als Importziel", pattern: /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*["'](?:node:)?module["']/ },
  { form: "createRequire", pattern: /\bcreateRequire\b/ },
  { form: "require[", pattern: /\brequire\s*\[/ },
  // `import(` mit allem außer genau einem einfachen String-Literal (auch Template-Literale gelten als berechnet).
  { form: "import( mit nicht-literalem Argument", pattern: /\bimport\s*\(\s*(?!["'][^"'\n]*["']\s*[,)])/ },
];

export interface AllowedLoad {
  readonly file: string;
  /** Wörtlicher Ausschnitt; muss genau einmal in der Datei stehen. */
  readonly snippet: string;
  /** Beleg, warum diese Stelle nötig ist (Pflicht, Abnahme F2 (b)). */
  readonly reason: string;
}

/** Positivliste: nur heute belegte Ladestellen, jede mit Begründung. */
export const allowedLoaderUses: readonly AllowedLoad[] = [
  {
    file: "src/main/main.cts",
    snippet: "import(pathToFileURL(join(__dirname, ...testHooksEntry)).href)",
    reason: "Test-Build der Haken (dist-test), nur im Modus test-hooks unter dem Testschalter im Projekt-Checkout (GP32/GP33 F1); berechnet, damit tsconfig.electron.json ihn nie ins Produkt-dist übersetzt.",
  },
];

export interface LoaderBanProblem {
  readonly file: string;
  readonly form: string;
  readonly line: number;
}

const sourceExtensions = /\.(?:[cm]?ts|tsx|[cm]?js)$/;

/** Alle Quelltexte unter `src/` (Pfade mit `/`, relativ zur Wurzel). */
export function readSources(root: string, folder = "src"): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (sourceExtensions.test(name)) files.set(relative(root, path).split(sep).join("/"), readFileSync(path, "utf8"));
    }
  };
  walk(join(root, folder));
  return files;
}

export function loaderBanProblems(files: ReadonlyMap<string, string>, allowed: readonly AllowedLoad[] = allowedLoaderUses): LoaderBanProblem[] {
  const problems: LoaderBanProblem[] = [];
  for (const entry of allowed) {
    const text = files.get(entry.file);
    if (text === undefined || text.split(entry.snippet).length !== 2 || entry.reason.trim() === "") {
      problems.push({ file: entry.file, form: `Positivliste unbelegt: ${entry.snippet}`, line: 0 });
    }
  }
  for (const [file, original] of files) {
    let text = original;
    for (const entry of allowed) {
      // Erlaubte Stelle ausblenden (gleiche Länge, Zeilen bleiben stabil).
      if (entry.file === file && text.split(entry.snippet).length === 2) text = text.replace(entry.snippet, " ".repeat(entry.snippet.length));
    }
    text.split("\n").forEach((content, index) => {
      for (const { form, pattern } of bannedLoaderForms) {
        if (pattern.test(content)) problems.push({ file, form, line: index + 1 });
      }
    });
  }
  return problems;
}
