import { existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { exportedNames, filesUnder, loadProblems, packageNames, relativeImports, resolveSpecifier } from "./import-graph.js";

/**
 * Riegel nach D-191 (c), Nachfolger von D-069 (UI-3-ANSCHLUSS). Der Electron-Einstieg darf den Engine-Host laden, aber
 * nur auf genau einem Weg:
 *
 * - **R1** Erkundungspfad, Preload und Oberfläche (`src/main/**` außer `main.cts`, `src/preload/**`, `src/renderer/**`)
 *   erreichen nie `src/host/**` und nie ein Engine-Modul.
 * - **R1b** `main.cts` erreicht Engine-Module nur über `src/host/**` (ohne den Host-Teilbaum: kein Engine-Modul).
 * - **R1c** Der ganze Graph ab allen App-Einstiegen (`src/main/**` inkl. `main.cts` durch den Host hindurch,
 *   `src/preload/**`, `src/renderer/**`) erreicht nie Test- oder Fake-Code (Playwright-Adapter, `src/testhaken/`,
 *   `tests/`, `fakelpis/`): nichts davon darf in die App (GP32 F1/F2).
 * - **R2** Nur `src/main/main.cts` importiert `src/host/**` direkt; jede andere Datei außerhalb von `src/host` nicht.
 * - **R3** Der Import steht erst im Anschluss-Commit (Prozessregel; Marke `hostWired` + `anschluss-status.test.ts`).
 * - **R4** Gegenproben: `tests/fixtures/riegel/` verletzt jede Regel einzeln, der Walker muss jede finden.
 * - **R5** (GP32 F2) Geschlossener Graph: In jedem Modul des Sperrbereichs (alles, was die Walker oben erreichen) sind
 *   Ladeformen verboten, die der Walker nicht verfolgen kann: berechnete Spezifizierer, Template-Literale, `require` mit
 *   Variablen, nichtrelative interne Aliasse, indirekte Loader (GP33: `createRequire`, `require` als Wert,
 *   `module.require`, `process.mainModule`, `Module._load`, `eval`, `new Function` …). Einzige Ausnahme, wörtlich: der Testhaken-Loader in `main.cts`
 *   (`allowedComputedLoads`), der nur den getrennten Test-Build `dist-test` lädt.
 *
 * Gleicher Walker wie bisher (nur `fs`/`path`, rekursiv über `import`, `import(…)`, `require(…)`, `export … from`, auch
 * `import type`, bewusst streng).
 */
export const engineModules = [
  "src/core/engine/job-runner",
  "src/core/engine/fire-loop",
  "src/core/engine/request-gate",
  "src/core/engine/session-brake",
  "src/core/engine/scheduler",
  "src/core/engine/fire-gate",
  "src/adapters/playwright-page-adapter",
  "src/adapters/electron-page-adapter",
  "src/adapters/cdp-operation",
] as const;

/** Nie in der App, auch nicht über den Host (R1c). */
const testOnlyModules = ["src/adapters/playwright-page-adapter"] as const;

/** R5: einzige berechnete Ladestelle im Sperrbereich, je Modul wörtlich und genau einmal (GP32 F1). */
export const allowedComputedLoads: Readonly<Record<string, readonly string[]>> = {
  "src/main/main.cts": ["import(pathToFileURL(join(__dirname, ...testHooksEntry)).href)"],
};

export interface Violation {
  readonly rule: "R1" | "R1b" | "R1c" | "R2" | "R5";
  readonly module: string;
  readonly reason: string;
  readonly chain: readonly string[];
}

const stemOf = (module: string) => module.replace(/\.(?:c|m)?tsx?$/, "").replace(/\/index$/, "");

/** Verbotenes Engine-Modul oder Klickskript (Pfad oder Exportname), sonst `undefined`. */
function engineReason(path: string, module: string): string | undefined {
  const stem = stemOf(module);
  const byPath = engineModules.find((forbidden) => stem === forbidden) ?? (/click-?script/i.test(module) ? "click-script" : undefined);
  if (byPath) return `Pfad ${byPath}`;
  const byExport = exportedNames(path).find((name) => /clickScript/i.test(name));
  return byExport ? `Export ${byExport}` : undefined;
}

interface WalkOptions {
  /** Teilbaum nicht betreten (R1b: `src/host/`). */
  readonly skip?: (module: string) => boolean;
}

/** Breitensuche ab den Einstiegen; erreichbare Module mit Kette und Unauflösbares. */
export function walk(root: string, entries: readonly string[], options: WalkOptions = {}) {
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
      if (parent.has(target) || options.skip?.(rel(target))) continue;
      parent.set(target, current);
      queue.push(target);
    }
  }
  const chainOf = (path: string) => {
    const chain: string[] = [];
    for (let at: string | null | undefined = path; at; at = parent.get(at)) chain.unshift(rel(at));
    return chain;
  };
  return { paths: [...parent.keys()], rel, chainOf, reached: [...parent.keys()].map(rel).sort(), unresolved };
}

const existing = (root: string, dir: string) => {
  try {
    return filesUnder(join(root, dir));
  } catch {
    return [];
  }
};

const repoRoot = join(new URL(".", import.meta.url).pathname, "..", "..");

/** Alle Regeln R1–R2 über einen Baum (`root` = Repo oder Fixture). Leere Verstoßliste = Riegel stimmt. */
export function riegelProblems(root: string, main = "src/main/main.cts") {
  const mainPath = join(root, main);
  const isHost = (module: string) => module.startsWith("src/host/");
  const violations: Violation[] = [];
  const unresolved: string[] = [];

  // R1: Erkundungspfad, Preload, Oberfläche.
  const r1Entries = [...existing(root, "src/main"), ...existing(root, "src/preload"), ...existing(root, "src/renderer")]
    .filter((path) => path !== mainPath);
  const r1 = walk(root, r1Entries);
  unresolved.push(...r1.unresolved);
  for (const path of r1.paths) {
    const module = r1.rel(path);
    const reason = isHost(module) ? "Host src/host/" : engineReason(path, module);
    if (reason) violations.push({ rule: "R1", module, reason, chain: r1.chainOf(path) });
  }

  // R1b: main.cts ohne den Host-Teilbaum erreicht kein Engine-Modul.
  const r1b = walk(root, [mainPath], { skip: isHost });
  unresolved.push(...r1b.unresolved);
  for (const path of r1b.paths) {
    const module = r1b.rel(path);
    const reason = engineReason(path, module);
    if (reason) violations.push({ rule: "R1b", module, reason, chain: r1b.chainOf(path) });
  }

  // R1c: ganzer Graph ab allen App-Einstiegen (main.cts zuerst, dann Erkundung, Preload, Oberfläche) ohne Test- und
  // Fake-Code (GP32 F2: auch ab dem Preload).
  const all = walk(root, [mainPath]);
  const app = walk(root, [mainPath, ...r1Entries]);
  unresolved.push(...app.unresolved);
  for (const path of app.paths) {
    const module = app.rel(path);
    const stem = stemOf(module);
    const testOnly = testOnlyModules.find((forbidden) => stem === forbidden) ??
      (module.startsWith("src/testhaken/") || module.startsWith("tests/") || module.startsWith("fakelpis/") || module.startsWith("../") ? module : undefined);
    if (testOnly) violations.push({ rule: "R1c", module, reason: `Testcode ${testOnly}`, chain: app.chainOf(path) });
  }

  // R5: geschlossener Graph über den ganzen Sperrbereich (alle von den App-Einstiegen erreichten Module).
  const packages = packageNames(existsSync(join(root, "package.json")) ? join(root, "package.json") : join(repoRoot, "package.json"));
  for (const path of app.paths) {
    const module = app.rel(path);
    const allowed = [...(allowedComputedLoads[module] ?? [])];
    for (const problem of loadProblems(path, packages)) {
      const at = problem.kind === "computed" ? allowed.indexOf(problem.text) : -1;
      if (at >= 0) {
        allowed.splice(at, 1);
        continue;
      }
      violations.push({
        rule: "R5", module,
        reason: problem.kind === "computed" ? `berechneter Ladeweg ${problem.text}`
          : problem.kind === "indirect" ? `indirekter Ladeweg ${problem.text}` : `nichtrelativer Spezifizierer ${problem.text}`,
        chain: app.chainOf(path),
      });
    }
  }

  // R2: direkte Importe von src/host nur aus main.cts.
  const sources = existing(root, "src").filter((path) => !isHost(relative(root, path).split(sep).join("/")));
  for (const path of sources) {
    const module = relative(root, path).split(sep).join("/");
    for (const specifier of relativeImports(path)) {
      const target = resolveSpecifier(path, specifier);
      if (!target) continue;
      const targetModule = relative(root, target).split(sep).join("/");
      if (isHost(targetModule) && path !== mainPath) {
        violations.push({ rule: "R2", module, reason: `importiert ${targetModule}`, chain: [module, targetModule] });
      }
    }
  }

  return { violations, unresolved: [...new Set(unresolved)], reachedFromMain: all.reached };
}
