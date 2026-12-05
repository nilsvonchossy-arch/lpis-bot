import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * Importgraph über relative Importe (nur `fs`/`path`), gemeinsam für den Sperrtest (D-069) und die Anschluss-Statik
 * (D-204). Erfasst `import … from`, `export … from`, `import "…"`, `import(…)`, `require(…)`, auch `import type`
 * (bewusst streng); löst `.js`/`.cjs`/`.mjs`, fehlende Endungen und `index` auf `.ts`/`.cts`/`.mts`/`.tsx` auf.
 */
export const sourceExtensions = [".ts", ".cts", ".mts", ".tsx"];

export function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : sourceExtensions.some((ext) => name.endsWith(ext)) ? [path] : [];
  });
}

/** Relativen Spezifizierer auf eine Quelldatei abbilden; null, wenn nichts passt (dann laut im Ergebnis). */
export function resolveSpecifier(from: string, specifier: string): string | null {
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
export function code(path: string): string {
  return readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** Relative Importe einer Datei: `import … from`, `export … from`, `import "…"`, `import(…)`, `require(…)`. */
const importPatterns = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];
export function relativeImports(path: string): string[] {
  const text = code(path);
  return importPatterns
    .flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1] ?? ""))
    .filter((name) => name.startsWith("./") || name.startsWith("../"));
}

/** Namen aller exportierten Deklarationen und Export-Listen einer Datei. */
export function exportedNames(path: string): string[] {
  const text = code(path);
  const declared = [...text.matchAll(/\bexport\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)]
    .map((match) => match[1] ?? "");
  const listed = [...text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)]
    .flatMap((match) => (match[1] ?? "").split(","))
    .map((item) => item.trim().split(/\s+as\s+/).at(-1)?.replace(/^type\s+/, "") ?? "")
    .filter((name) => name.length > 0);
  return [...declared, ...listed];
}


/** Breitensuche ab den Einstiegen: alle erreichbaren Module (relativ zu `root`), Importkette je Modul, Unauflösbares. */
export function reachable(root: string, entries: readonly string[]) {
  const rel = (path: string) => relative(root, path).split(sep).join("/");
  const parent = new Map<string, string | null>(entries.map((entry) => [entry, null]));
  const queue = [...entries];
  const unresolved: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const specifier of relativeImports(current)) {
      const target = resolveSpecifier(current, specifier);
      if (!target) {
        unresolved.push(`${rel(current)} → ${specifier}`);
        continue;
      }
      if (!parent.has(target)) {
        parent.set(target, current);
        queue.push(target);
      }
    }
  }
  const chainOf = (module: string): string[] => {
    const start = [...parent.keys()].find((path) => rel(path) === module);
    const chain: string[] = [];
    for (let at: string | null | undefined = start; at; at = parent.get(at)) {
      chain.unshift(rel(at));
    }
    return chain;
  };
  return { reached: [...parent.keys()].map(rel).sort(), chainOf, unresolved };
}
