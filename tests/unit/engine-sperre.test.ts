import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, test } from "vitest";

/**
 * Sperrtest (LB-INT1, D-069): Vom Electron-Einstieg (`src/main/**`) aus darf kein Modul der Anmelde-Engine erreichbar
 * sein – weder JobRunner, Feuer-Schleife, RequestGate, Session-Bremse, Playwright-Adapter noch ein Klickskript.
 * Riegel bis K1 abgenommen ist (E-013/LB-28, D-069).
 *
 * Der Walker (nur `fs`/`path`; das vorhandene `typescript` 7 hat keine JS-API) verfolgt rekursiv alle relativen Importe (`import … from`, `import(…)`, `require(…)`, `export … from`,
 * auch `import type`, bewusst streng) und löst `.js`/`.cjs`/`.mjs`, fehlende Endungen und `index` auf `.ts`/`.cts`/
 * `.mts`/`.tsx` auf. Die Gegenprobe läuft denselben Walker über einen synthetischen Baum unter
 * `tests/fixtures/engine-sperre/` und belegt, dass er verbotene Module wirklich findet.
 */
const repo = resolve(new URL("../../", import.meta.url).pathname);

const forbiddenPaths = [
  "src/core/engine/job-runner",
  "src/core/engine/fire-loop",
  "src/core/engine/request-gate",
  "src/core/engine/session-brake",
  "src/adapters/playwright-page-adapter",
  // UI-3-H1 (D-191 c): Electron-Adapter und Vorgangsmodell erst über src/host, nie vom Electron-Einstieg/Erkundungspfad.
  "src/adapters/electron-page-adapter",
  "src/adapters/cdp-operation",
];
const sourceExtensions = [".ts", ".cts", ".mts", ".tsx"];

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : sourceExtensions.some((ext) => name.endsWith(ext)) ? [path] : [];
  });
}

/** Relativen Spezifizierer auf eine Quelldatei abbilden; null, wenn nichts passt (dann laut im Ergebnis). */
function resolveSpecifier(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  const stem = base.replace(/\.(?:c|m)?js$/, "");
  const candidates = [
    base,
    ...sourceExtensions.map((ext) => stem + ext),
    ...sourceExtensions.map((ext) => join(base, `index${ext}`)),
  ];
  return candidates.find((path) => existsSync(path) && statSync(path).isFile()) ?? null;
}

/** Quelltext ohne Kommentare, damit Doku-Erwähnungen von Importen nicht zählen (wie im Statik-Test aus LB-22b). */
function code(path: string): string {
  return readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** Relative Importe einer Datei: `import … from`, `export … from`, `import "…"`, `import(…)`, `require(…)`. */
const importPatterns = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];
function relativeImports(path: string): string[] {
  const text = code(path);
  return importPatterns
    .flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1] ?? ""))
    .filter((name) => name.startsWith("./") || name.startsWith("../"));
}

/** Namen aller exportierten Deklarationen und Export-Listen einer Datei. */
function exportedNames(path: string): string[] {
  const text = code(path);
  const declared = [...text.matchAll(/\bexport\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)]
    .map((match) => match[1] ?? "");
  const listed = [...text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)]
    .flatMap((match) => (match[1] ?? "").split(","))
    .map((item) => item.trim().split(/\s+as\s+/).at(-1)?.replace(/^type\s+/, "") ?? "")
    .filter((name) => name.length > 0);
  return [...declared, ...listed];
}

interface Violation {
  readonly module: string;
  readonly reason: string;
  readonly chain: readonly string[];
}

/** Breitensuche ab den Einstiegen; liefert alle erreichbaren Module, Verstöße mit Importkette und Unauflösbares. */
function walk(root: string, entries: readonly string[]) {
  const rel = (path: string) => relative(root, path).split(sep).join("/");
  const parent = new Map<string, string | null>(entries.map((entry) => [entry, null]));
  const queue = [...entries];
  const unresolved: string[] = [];
  const violations: Violation[] = [];
  const chainOf = (path: string) => {
    const chain: string[] = [];
    for (let at: string | null | undefined = path; at; at = parent.get(at)) {
      chain.unshift(rel(at));
    }
    return chain;
  };
  while (queue.length > 0) {
    const current = queue.shift() as string;
    const module = rel(current);
    const stem = module.replace(/\.(?:c|m)?tsx?$/, "").replace(/\/index$/, "");
    const byPath = forbiddenPaths.find((forbidden) => stem === forbidden) ?? (/click-?script/i.test(module) ? "click-script" : undefined);
    const byExport = exportedNames(current).find((name) => /clickScript/i.test(name));
    if (byPath || byExport) {
      violations.push({ module, reason: byPath ? `Pfad ${byPath}` : `Export ${byExport ?? ""}`, chain: chainOf(current) });
    }
    for (const specifier of relativeImports(current)) {
      const target = resolveSpecifier(current, specifier);
      if (!target) {
        unresolved.push(`${module} → ${specifier}`);
        continue;
      }
      if (!parent.has(target)) {
        parent.set(target, current);
        queue.push(target);
      }
    }
  }
  return { reached: [...parent.keys()].map(rel).sort(), violations, unresolved };
}

describe("Sperrtest: Engine aus dem Electron-Einstieg nicht erreichbar (D-069)", () => {
  test("src/main/** erreicht kein Engine-Modul und kein Klickskript", () => {
    const entries = [join(repo, "src/main/exploration-electron.cts"), ...filesUnder(join(repo, "src/main"))];
    const result = walk(repo, [...new Set(entries)]);
    expect(result.unresolved).toEqual([]);
    // Plausibilität: der Walker ist tatsächlich über src/main hinaus gelaufen (Erkundung in src/core/lpis).
    expect(result.reached).toContain("src/core/lpis/exploration-projection.ts");
    expect(result.violations).toEqual([]);
  });

  test("Gegenprobe: synthetischer Baum erreicht fire-loop über zwei Ebenen → gefunden", () => {
    const root = join(repo, "tests/fixtures/engine-sperre");
    const result = walk(root, [join(root, "src/main/entry.ts")]);
    expect(result.unresolved).toEqual([]);
    expect(result.violations).toEqual([
      { module: "src/core/engine/fire-loop.ts", reason: "Pfad src/core/engine/fire-loop", chain: ["src/main/entry.ts", "src/main/helper.ts", "src/core/engine/fire-loop.ts"] },
    ]);
  });

  test("Gegenprobe (UI-3-H1): Einstieg erreicht den Electron-Adapter → gefunden", () => {
    const root = join(repo, "tests/fixtures/engine-sperre");
    const result = walk(root, [join(root, "src/main/electron-entry.ts")]);
    expect(result.violations.map(({ module, reason }) => ({ module, reason }))).toEqual([
      { module: "src/adapters/electron-page-adapter.ts", reason: "Pfad src/adapters/electron-page-adapter" },
    ]);
  });

  test("Gegenprobe: verbotener Exportname (…ClickScript) über require → gefunden; sauberer Baum → leer", () => {
    const root = join(repo, "tests/fixtures/engine-sperre");
    const byExport = walk(root, [join(root, "src/main/by-export.cts")]);
    expect(byExport.violations.map(({ module, reason }) => ({ module, reason }))).toEqual([
      { module: "src/core/lpis/renamed.cts", reason: "Export demoClickScript" },
    ]);
    const clean = walk(root, [join(root, "src/main/clean.ts")]);
    expect(clean.reached).toEqual(["src/core/lpis/harmless.ts", "src/main/clean.ts"]);
    expect(clean.violations).toEqual([]);
  });
});
