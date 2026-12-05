import { allowedLoaderUses, loaderBanProblems, readSources } from "../gemeinsam/loader-bann.js";
import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, test } from "vitest";
import { code, exportedNames, filesUnder, relativeImports, resolveSpecifier } from "../gemeinsam/import-graph.js";
import { riegelProblems, walk as walkRiegel } from "../gemeinsam/riegel-regeln.js";

/**
 * Sperrtest (LB-INT1, D-069 → D-191): Der Riegel D-069 („`src/main/**` erreicht kein Engine-Modul“) ist mit
 * UI-3-ANSCHLUSS kontrolliert gefallen (D-191 a–c, D-244). Es gelten R1–R4 aus `tests/gemeinsam/riegel-regeln.ts`.
 * Der Walker unten (`walk`) bleibt für die alten Gegenproben (fire-loop über zwei Ebenen, Exportname, Electron-Adapter).
 *
 * Der Walker (nur `fs`/`path`; das vorhandene `typescript` 7 hat keine JS-API) verfolgt rekursiv alle relativen Importe (`import … from`, `import(…)`, `require(…)`, `export … from`,
 * auch `import type`, bewusst streng) und löst `.js`/`.cjs`/`.mjs`, fehlende Endungen und `index` auf `.ts`/`.cts`/
 * `.mts`/`.tsx` auf. Die Gegenprobe läuft denselben Walker über einen synthetischen Baum unter
 * `tests/fixtures/engine-sperre/` und belegt, dass er verbotene Module wirklich findet.
 */
const repo = resolve(new URL("../../", import.meta.url).pathname);
const riegel = (name: string) => join(repo, "tests/fixtures/riegel", name);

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

describe("Riegel D-191 (Nachfolger D-069): Engine nur über main.cts → src/host", () => {
  /**
   * Bis UI-3-ANSCHLUSS galt D-069: `src/main/**` erreicht kein Engine-Modul. D-191 (c) ersetzt das ausdrücklich durch
   * R1–R4 (`tests/gemeinsam/riegel-regeln.ts`): Der Einstieg lädt den Host, Erkundungspfad/Preload/Oberfläche nie
   * (Erwartung bewusst geändert, Regel 6, D-191/D-244).
   */
  test("Repo: R1 (Erkundung, Preload, Oberfläche ohne Host/Engine), R1b (Engine nur über src/host), R1c (kein Testcode in der App), R2 (nur main.cts importiert src/host)", () => {
    const result = riegelProblems(repo);
    expect(result.unresolved).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  test("Plausibilität: der Walker läuft über src/main hinaus (Erkundung in src/core/lpis)", () => {
    const exploration = walkRiegel(repo, [join(repo, "src/main/exploration-electron.cts")]);
    expect(exploration.reached).toContain("src/core/lpis/exploration-projection.ts");
  });

  test("Gegenprobe R4: sauberer Anschluss-Baum → keine Verstöße; Host erreicht scheduler", () => {
    const result = riegelProblems(riegel("ok"));
    expect(result.violations).toEqual([]);
    expect(result.reachedFromMain).toContain("src/core/engine/scheduler.ts");
  });

  test("Gegenprobe R4 · R1: Erkundungspfad erreicht fire-gate über zwei Ebenen → gefunden, mit Kette", () => {
    // Jede Datei in src/main ist Einstieg (helper.ts auch); main.cts erreicht es über die Erkundung zusätzlich am Host vorbei.
    expect(riegelProblems(riegel("r1")).violations.map(({ rule, module, reason, chain }) => ({ rule, module, reason, chain }))).toEqual([
      { rule: "R1", module: "src/core/engine/fire-gate.ts", reason: "Pfad src/core/engine/fire-gate", chain: ["src/main/helper.ts", "src/core/engine/fire-gate.ts"] },
      {
        rule: "R1b", module: "src/core/engine/fire-gate.ts", reason: "Pfad src/core/engine/fire-gate",
        chain: ["src/main/main.cts", "src/main/exploration-electron.cts", "src/main/helper.ts", "src/core/engine/fire-gate.ts"],
      },
    ]);
  });

  test("Gegenprobe R4 · R1b: main.cts erreicht scheduler am Host vorbei → gefunden", () => {
    expect(riegelProblems(riegel("r1b")).violations.map(({ rule, module }) => ({ rule, module }))).toEqual([
      { rule: "R1b", module: "src/core/engine/scheduler.ts" },
    ]);
  });

  test("Gegenprobe R4 · R1c: Host zieht den Playwright-Adapter in die App → gefunden", () => {
    expect(riegelProblems(riegel("r1c")).violations.map(({ rule, module }) => ({ rule, module }))).toEqual([
      { rule: "R1c", module: "src/adapters/playwright-page-adapter.ts" },
    ]);
  });

  test("Gegenprobe R5 (GP32 F2): berechneter Spezifizierer (Variable) → gefunden", () => {
    expect(riegelProblems(riegel("r5-berechnet")).violations.map(({ rule, module, reason }) => ({ rule, module, reason }))).toEqual([
      { rule: "R5", module: "src/main/main.cts", reason: "berechneter Ladeweg import(target)" },
    ]);
  });

  test("Gegenprobe R5 (GP32 F2): Template-Literal → gefunden", () => {
    expect(riegelProblems(riegel("r5-template")).violations.map(({ rule, module, reason }) => ({ rule, module, reason }))).toEqual([
      { rule: "R5", module: "src/main/main.cts", reason: "berechneter Ladeweg import(`../host/${name}.js`)" },
    ]);
  });

  test("Gegenprobe R5 (GP32 F2): require mit Variable im Erkundungspfad → gefunden", () => {
    expect(riegelProblems(riegel("r5-require")).violations.map(({ rule, module, reason }) => ({ rule, module, reason }))).toEqual([
      { rule: "R5", module: "src/main/exploration-electron.cts", reason: "berechneter Ladeweg require(modul)" },
    ]);
  });

  test("Gegenprobe R5 (GP32 F2): nichtrelativer interner Alias → gefunden", () => {
    expect(riegelProblems(riegel("r5-alias")).violations.map(({ rule, module, reason }) => ({ rule, module, reason }))).toEqual([
      { rule: "R5", module: "src/main/exploration-electron.cts", reason: "nichtrelativer Spezifizierer #engine/scheduler" },
    ]);
  });

  test.each([
    ["r5-createrequire", ["indirekter Ladeweg createRequire", "indirekter Ladeweg createRequire"]],
    ["r5-requirealias", ["indirekter Ladeweg require"]],
    ["r5-modulerequire", ["indirekter Ladeweg .require("]],
    ["r5-mainmodule", ["indirekter Ladeweg process.mainModule"]],
  ] as const)("Gegenprobe R5 (GP33 F2): indirekter Loader %s → gefunden", (fixture, reasons) => {
    expect(riegelProblems(riegel(fixture)).violations.map(({ rule, module, reason }) => ({ rule, module, reason }))).toEqual(
      reasons.map((reason) => ({ rule: "R5", module: "src/main/exploration-electron.cts", reason })),
    );
  });

  test("Gegenprobe R5 (GP32 F1): die erlaubte Testhaken-Ladestelle gilt genau einmal; die zweite Kopie → gefunden", () => {
    expect(riegelProblems(riegel("r5-zweimal")).violations.map(({ rule, module, reason }) => ({ rule, module, reason }))).toEqual([
      { rule: "R5", module: "src/main/main.cts", reason: "berechneter Ladeweg import(pathToFileURL(join(__dirname, ...testHooksEntry)).href)" },
    ]);
  });

  test("Gegenprobe R1c (GP32 F2): der Preload zieht src/testhaken → gefunden, mit Kette ab dem Preload", () => {
    expect(riegelProblems(riegel("r1c-preload")).violations).toEqual([
      { rule: "R1c", module: "src/testhaken/haken.ts", reason: "Testcode src/testhaken/haken.ts", chain: ["src/preload/preload.cts", "src/testhaken/haken.ts"] },
    ]);
  });

  test("GP32 F1: main.cts lädt den Host nur dynamisch im Modus host, die Testhaken nur im Modus test-hooks; kein statischer Host-Import", () => {
    const main = code(join(repo, "src/main/main.cts"));
    expect(main).not.toMatch(/\bfrom\s*["']\.\.\/host\//);
    expect(main).not.toMatch(/\bimport\s*["']\.\.\/host\//);
    expect(main.match(/import\(\s*["']\.\.\/host\/[^"']+["']\s*\)/g)).toEqual(['import("../host/app-main.js")']);
    // Lexikalisch: der Host-Import steht im Zweig `mode === "host"`, der Haken-Loader im Zweig `mode === "test-hooks"`.
    const hostBranch = main.indexOf('if (mode === "host") {');
    const hooksBranch = main.indexOf('if (mode === "test-hooks") {');
    expect(hostBranch).toBeGreaterThan(0);
    expect(hooksBranch).toBeGreaterThan(hostBranch);
    const hostImport = main.indexOf('import("../host/app-main.js")');
    expect(hostImport).toBeGreaterThan(hostBranch);
    expect(hostImport).toBeLessThan(hooksBranch);
    expect(main.indexOf("import(pathToFileURL(join(__dirname, ...testHooksEntry)).href)")).toBeGreaterThan(hooksBranch);
    // Die Moduswahl steht vor dem ersten Laden und entscheidet „--erkundung“ zuerst (start-modus.ts).
    expect(main.indexOf("const mode = startMode(process.argv, underTest, ")).toBeGreaterThan(0);
    expect(main.indexOf("const mode = startMode(process.argv, underTest, ")).toBeLessThan(hostBranch);
    // GP33 N1: die Oberfläche lädt nur über loadRenderer, und der Start läuft über bootSequence (Fenster → wire → laden).
    expect(main.match(/\.loadFile\(/g)).toHaveLength(1);
    expect(main).toMatch(/function loadRenderer\(window: BrowserWindow\): Promise<void> \{\s*return window\.loadFile\(/);
    expect(main).toMatch(/createBoot\(mode, \{ openWindow, wire, load: loadRenderer, alive: /);
    // GP36 N1: Start und macOS-activate laufen beide über dieselbe Schranke; loadRenderer wird nie direkt aufgerufen.
    expect(main).toMatch(/boot\.start\(\)/);
    expect(main).toMatch(/app\.on\("activate"[\s\S]*?boot\.reopen\(\)/);
    expect(main.match(/loadRenderer\(/g)).toHaveLength(1);
    expect(main).not.toMatch(/\bwire\(\)\.catch/);
  });

  test("GP32 F1: Produkt-Build (tsconfig.electron.json: src/main, src/preload) erreicht keine Testhaken; der Test-Build ist getrennt", () => {
    const entries = [...filesUnder(join(repo, "src/main")), ...filesUnder(join(repo, "src/preload"))];
    const product = walkRiegel(repo, entries);
    expect(product.reached.filter((module) => module.startsWith("src/testhaken/"))).toEqual([]);
    expect(product.reached).toContain("src/host/app-main.ts");
    const electronConfig = JSON.parse(readFileSync(join(repo, "tsconfig.electron.json"), "utf8")) as { include: string[]; compilerOptions: { outDir: string } };
    const testConfig = JSON.parse(readFileSync(join(repo, "tsconfig.electron-test.json"), "utf8")) as { include: string[]; compilerOptions: { outDir: string } };
    expect(electronConfig.include).toEqual(["src/main", "src/preload"]);
    expect(electronConfig.compilerOptions.outDir).toBe("dist");
    expect(testConfig.include).toEqual(["src/testhaken"]);
    expect(testConfig.compilerOptions.outDir).toBe("dist-test");
    // Das Produktartefakt packt nur dist (Installer und Weg-B-Bündel).
    // GP33 F1: Installer-Inventar = dist ohne Testhaken (auch keine Altdateien), nichts sonst.
    const builder = readFileSync(join(repo, "build/electron-builder.yml"), "utf8");
    const files = /\nfiles:\n((?: {2}(?:#.*|- .*)\n)+)/.exec(builder)?.[1] ?? "";
    expect(files.split("\n").filter((line) => line.startsWith("  - ")).map((line) => line.slice(4))).toEqual([
      "dist/**/*", '"!dist/**/test-hooks*"', '"!dist/**/testhaken/**"',
    ]);
    expect(electronConfig.include).not.toContain("src/testhaken");
  });

  test("Gegenprobe R4 · R2: zweite Datei importiert src/host (auch nur als Typ) → gefunden", () => {
    expect(riegelProblems(riegel("r2")).violations).toEqual([
      { rule: "R2", module: "src/shared/bridge.ts", reason: "importiert src/host/engine-host.ts", chain: ["src/shared/bridge.ts", "src/host/engine-host.ts"] },
    ]);
  });
});

describe("Walker-Gegenproben (LB-INT1, UI-3-H1)", () => {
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

describe("D-250 F2 (OR-ANSCHLUSS): Verbotsliste der Loader-Interna in src/** und Laufzeit-Marker", () => {
  test("Repo: keine verbotene Form außerhalb der Positivliste; jede Positivstelle belegt und begründet", () => {
    const files = readSources(repo);
    expect(files.size).toBeGreaterThan(50);
    expect(loaderBanProblems(files)).toEqual([]);
    for (const entry of allowedLoaderUses) {
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(files.get(entry.file)?.split(entry.snippet)).toHaveLength(2);
    }
  });

  test("Gegenprobe: ohne Positivliste wird der Haken-Import in main.cts gefunden", () => {
    expect(loaderBanProblems(readSources(repo), [])).toEqual([
      expect.objectContaining({ file: "src/main/main.cts", form: "import( mit nicht-literalem Argument" }),
    ]);
  });

  // Synthetischer Baum wie R4: je verbotener Form eine Vorlage, die genau diese Form findet.
  const samples: readonly (readonly [string, string])[] = [
    ["require.cache", "delete require.cache[key];"],
    ["require.resolve", "const where = require . resolve(name);"],
    ["Module._load", "const host = Module._load(name, null, false);"],
    ["_resolveFilename", "const file = loader._resolveFilename(name, parent);"],
    ["module.constructor", "const Loader = module.constructor;"],
    ["process.mainModule", "const top = process.mainModule;"],
    ["\"module\" als Importziel", "import Module from \"node:module\";"],
    ["\"module\" als Importziel", "const Module = require('module');"],
    ["createRequire", "const load = createRequire(import.meta.url);"],
    ["require[", "const load = globalThis.require[\"resolve\"];"],
    ["import( mit nicht-literalem Argument", "const host = await import(name);"],
    ["import( mit nicht-literalem Argument", "const host = await import(`../host/${name}.js`);"],
    ["import( mit nicht-literalem Argument", "const host = await import(\"../host/\" + name);"],
  ];
  test.each(samples)("Gegenprobe Form %s: %s → gefunden", (form, code) => {
    const found = loaderBanProblems(new Map([["src/main/exploration-electron.cts", `// Vorlage\n${code}\n`]]), []);
    expect(found.map((problem) => problem.form)).toContain(form);
    expect(found.every((problem) => problem.line === 2)).toBe(true);
  });

  test("Literaler dynamischer Import (Host in main.cts) und Typ-Importe sind erlaubt", () => {
    const code = "const { startHost } = await import(\"../host/app-main.js\");\ntype T = import(\"electron\").Session;\n";
    expect(loaderBanProblems(new Map([["src/main/x.cts", code]]), [])).toEqual([]);
  });

  test("Positivliste mit veraltetem Ausschnitt oder ohne Begründung → rot", () => {
    const files = new Map([["src/main/main.cts", "const x = 1;\n"]]);
    expect(loaderBanProblems(files, [{ file: "src/main/main.cts", snippet: "import(a)", reason: "Begründung lang genug, aber Ausschnitt fehlt." }]))
      .toEqual([expect.objectContaining({ form: "Positivliste unbelegt: import(a)" })]);
  });

  test("Marker: das Host-Modul setzt __platzhirschHostLoaded bei der Auswertung (auf oberster Ebene, nur ein Boolean)", () => {
    const host = readFileSync(join(repo, "src/host/app-main.ts"), "utf8");
    expect(host).toMatch(/^globalThis\.__platzhirschHostLoaded = true;$/m);
    // Sonst setzt niemand den Marker.
    const setters = [...readSources(repo)].filter(([, text]) => /__platzhirschHostLoaded\s*=/.test(text)).map(([file]) => file);
    expect(setters).toEqual(["src/host/app-main.ts"]);
  });
});

describe("D-250 F5 A7: Bestätigungsdialoge nur im Hauptprozess", () => {
  test("showMessageBox nur in src/main/**; die Auftragsdialoge nur in confirm-dialogs.ts; Renderer ohne eigenen Bestätigungsdialog", () => {
    const files = readSources(repo);
    const users = [...files].filter(([, text]) => /showMessageBox\s*\(/.test(text)).map(([file]) => file).sort();
    expect(users.every((file) => file.startsWith("src/main/"))).toBe(true);
    expect(users).toEqual(["src/main/confirm-dialogs.ts", "src/main/exploration-electron.cts", "src/main/session-electron.cts"]);
    const dialogs = files.get("src/main/confirm-dialogs.ts") ?? "";
    expect(dialogs).toMatch(/texts\.app\.jobs\.syntheticConfirm/);
    // Kein Renderer-Code kennt die Bestätigung oder ein Token.
    const renderer = [...files].filter(([file]) => file.startsWith("src/renderer/") || file.startsWith("src/preload/"));
    expect(renderer.filter(([, text]) => /confirmSynthetic|confirm-required/.test(text)).map(([file]) => file)).toEqual([]);
  });
});
