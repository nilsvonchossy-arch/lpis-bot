import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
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

/**
 * GP32 F2: Ladeformen, die der Walker nicht verfolgen kann, sind im Sperrbereich verboten (laut statt ungeprüft):
 * `import(…)`/`require(…)` ohne einzelnes Stringliteral (berechnet, Variable, Template-Literal) und nichtrelative
 * Spezifizierer, die weder ein Node-Baustein (`node:…` bzw. eingebaut) noch eine Abhängigkeit aus `package.json` sind
 * (interne Aliasse wie `#…`, `src/…`, `@/…`, `~/…`, absolute Pfade). Liefert je Fund die Fundstelle im Quelltext.
 */
export interface LoadProblem {
  readonly kind: "computed" | "alias" | "indirect";
  readonly text: string;
}

const literalCall = /^\(\s*(["'])[^"'`]+\1\s*\)/;

/**
 * GP33 F2: indirekte Ladewege, die der Walker nicht verfolgen kann (laut statt ungeprüft): `createRequire`, `require`
 * als Wert (Alias, `require.resolve`, `require.call`), Methodenaufruf `….require(…)` (`module.require`),
 * `process.mainModule`, `Module._load`, `process.dlopen`, `import.meta.resolve`, `eval(…)`, `new Function(…)`.
 */
const indirectLoaders: readonly RegExp[] = [
  /\bcreateRequire\b/g,
  /(?<![.\w$])require\b(?!\s*\()/g,
  /\.\s*require\s*\(/g,
  /\bprocess\s*\.\s*mainModule\b/g,
  /\bModule\s*\.\s*_load\b/g,
  /\bprocess\s*\.\s*dlopen\b/g,
  /\bimport\s*\.\s*meta\s*\.\s*resolve\b/g,
  /(?<![.\w$])eval\s*\(/g,
  /\bnew\s+Function\s*\(/g,
];

export function loadProblems(path: string, packages: ReadonlySet<string>): LoadProblem[] {
  const text = code(path);
  const problems: LoadProblem[] = [];
  for (const match of text.matchAll(/(?<![.\w$])(import|require)\s*\(/g)) {
    const rest = text.slice((match.index ?? 0) + match[1]!.length);
    if (!literalCall.test(rest)) {
      // Bis zur passenden schließenden Klammer (für eine lesbare, wörtlich vergleichbare Fundstelle).
      let depth = 0;
      let end = 0;
      for (let index = 0; index < rest.length; index++) {
        if (rest[index] === "(") depth += 1;
        if (rest[index] === ")" && --depth === 0) {
          end = index + 1;
          break;
        }
      }
      problems.push({ kind: "computed", text: `${match[1]}${rest.slice(0, end).trim()}` });
    }
  }
  for (const pattern of indirectLoaders) {
    for (const found of text.matchAll(pattern)) problems.push({ kind: "indirect", text: found[0].replace(/\s+/g, "") });
  }
  const specifiers = importPatterns.flatMap((pattern) => [...text.matchAll(pattern)].map((found) => found[1] ?? ""));
  for (const specifier of specifiers) {
    if (specifier.startsWith("./") || specifier.startsWith("../")) continue;
    if (specifier.startsWith("node:") || isBuiltin(specifier)) continue;
    const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0] ?? "";
    if (/^[a-z0-9@][\w.-]*(?:\/[\w.-]+)?$/i.test(name) && !name.startsWith("@/") && packages.has(name)) continue;
    problems.push({ kind: "alias", text: specifier });
  }
  return problems;
}

/** Paketnamen aus `dependencies` und `devDependencies` einer `package.json`. */
export function packageNames(packageJson: string): Set<string> {
  const parsed = JSON.parse(readFileSync(packageJson, "utf8")) as { dependencies?: object; devDependencies?: object };
  return new Set([...Object.keys(parsed.dependencies ?? {}), ...Object.keys(parsed.devDependencies ?? {})]);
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
