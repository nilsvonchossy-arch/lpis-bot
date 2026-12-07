import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";
import { courseClickScript, courseScanScript } from "../../src/core/lpis/course-page.js";

/**
 * Statik-Test (LB-22b, D-061 d): L1 „keine selbst gebauten Requests“ und L3 „jede Navigation nur im RequestGate“,
 * am Quelltext von `src/` und an den erzeugten In-Page-Skripten.
 */
const root = new URL("../../", import.meta.url).pathname;
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(?:ts|cts|mts|js)$/.test(name) ? [path] : [];
  });
}
/** Quelltext ohne Kommentare (Zeilen- und Blockkommentare), damit Doku-Erwähnungen nicht zählen. */
const code = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
const sources = files(join(root, "src")).map((path) => ({ path: relative(root, path), text: code(path) }));
const hits = (pattern: RegExp) => sources.flatMap(({ path, text }) => (text.match(new RegExp(pattern, "g")) ?? []).map(() => path));

/**
 * UI-3-ANSCHLUSS (D-244): Die Testhaken der Electron-Specs laufen im Hauptprozess (die App lädt keinen Testcode aus tests/,
 * Riegel R1c), deshalb in `src/testhaken/` mit eigenem Build `dist-test` (GP32 F1), und laufen nur unter dem Testschalter mit `--h6`/`--adapter-vertrag` (`startMode` in `src/main/start-modus.ts`, app-main.test.ts). Nur
 * die folgenden Stellen sind ausgenommen, jede wörtlich geprüft (unten „Testhaken: Ausnahmen genau so“); alles andere
 * in diesen Dateien unterliegt denselben Regeln. Zur Prüfung durch den Prüfer gemeldet (Regel 6, Rückgabe).
 */
const hookExceptions = {
  // Durchreichung im Läufer: dieselbe Zulassung des Gates, nur gezählt (Zeitpunkt, Auftrag). Kein eigener Ladeweg.
  "src/testhaken/test-hooks.ts": [
    "adapter.loadAndScan(url, counted(job.id, admit), limit)",
    "adapter.scan(limit)",
    "adapter.clickAndWait(target, counted(job.id, admit), limit, timing)",
  ],
  // PageAdapter-Vertrag (wie tests/gemeinsam/adapter-vertrag.ts): prüft den Adapter selbst, ohne Gate, gegen den eigenen
  // Loopback-Server; `location.replace` steht nur im HTML der Demo-Seite „self“ (Dokumentwechsel nach dem Laden).
  "src/testhaken/test-hooks-vertrag.ts": [
    ...Array.from({ length: 7 }, () => "tab.adapter.loadAndScan("),
    'location.replace("DLVO?SPP=9")',
  ],
} as const;
const isHookException = (path: string) => Object.hasOwn(hookExceptions, path);
const productHits = (pattern: RegExp) => hits(pattern).filter((path) => !isHookException(path));

describe("L1: keine selbst gebauten Requests in src/ (D-061 d)", () => {
  test.each([
    ["fetch(", /\bfetch\s*\(/],
    ["XMLHttpRequest", /XMLHttpRequest/],
    // DOM-Absenden ist verboten; `gate.submit(…)` ist die Methode des RequestGate selbst (echter Klick über den Adapter).
    [".submit(", /(?<!\bgate)\.submit\s*\(/],
    ["requestSubmit(", /requestSubmit\s*\(/],
    ["window.open", /window\.open\b/],
    ["Zuweisung an location", /\blocation\s*=(?!=)|\blocation\.(?:assign|replace)\s*\(/],
    ["Zuweisung an href", /\.href\s*=(?!=)/],
  ] as const)("kein %s", (name, pattern) => {
    // Nur „location“ hat eine Testhaken-Ausnahme (Demo-Seite im Vertragsläufer, wörtlich geprüft unten).
    expect((name === "Zuweisung an location" ? productHits : hits)(pattern)).toEqual([]);
  });

  test("genau ein .click() in src/: im Klickskript von course-page.ts", () => {
    expect(hits(/\.click\s*\(\s*\)/)).toEqual(["src/core/lpis/course-page.ts"]);
  });

  test("die erzeugten In-Page-Skripte bauen keine Requests und enthalten genau einen Klick", () => {
    const click = courseClickScript("9001", "register", "t", "9001/1/input", null);
    const scan = courseScanScript("t");
    for (const script of [click, scan]) {
      expect(script).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|\.submit\s*\(|requestSubmit|window\.open|\blocation\s*=(?!=)|\.href\s*=(?!=)/);
    }
    expect(click.match(/\.click\(\)/g)).toHaveLength(1);
    expect(scan.match(/\.click\(\)/g)).toHaveLength(1);
  });
});

describe("L3: jede Navigation nur im RequestGate (Skizze §3)", () => {
  test("Browser-Navigation nur über Page.navigate im Vorgangsmodul (LB-40e: kein goto, kein zweiter Ladeweg); loadURL nur im Login-Fenster der Erkundung, in den Login-/Session-Fenstern der App und about:blank im Electron-Adapter", () => {
    expect([...new Set(hits(/\.(?:goto|reload|waitForNavigation)\s*\(/))]).toEqual([]);
    expect([...new Set(hits(/["']Page\.navigate["']/))]).toEqual(["src/adapters/cdp-operation.ts"]);
    // Ausnahmen: das Login-Fenster der Nur-Lese-Erkundung (exploration-*, Schreiber worker-1) und die Login- und
    // Session-Fenster der App (UI-3-H2, session-electron.cts); kein Klickpfad.
    expect([...new Set(hits(/\.loadURL\s*\(/))]).toEqual([
      "src/adapters/electron-page-adapter.ts", "src/main/exploration-electron.cts", "src/main/session-electron.cts",
    ]);
    // LB-ESPEC3: Der Electron-Adapter lädt genau einmal das lokale `about:blank` in ein frisches Fenster ohne Dokument
    // (sonst antwortet CDP nicht). Keine Netzanfrage, keine Kursseite; jede andere Adresse dort wäre ein zweiter Ladeweg.
    const adapter = sources.find((entry) => entry.path === "src/adapters/electron-page-adapter.ts")?.text ?? "";
    expect(adapter.match(/\.loadURL\s*\([^)]*\)/g)).toEqual(['.loadURL("about:blank")']);
    // UI-3-H2: Die App-Session lädt nur den festen LPIS-Einstieg, nie eine Kursseite (die lädt nur der Adapter über das Gate).
    const session = sources.find((entry) => entry.path === "src/main/session-electron.cts")?.text ?? "";
    expect(session.match(/\.loadURL\s*\([^)]*\)/g)).toEqual([".loadURL(lpisEntry)", ".loadURL(lpisEntry)"]);
  });

  test("PageAdapter-Methoden (loadAndScan, clickAndWait, scan) werden in src/ nur im RequestGate aufgerufen", () => {
    expect([...new Set(productHits(/\.(?:loadAndScan|clickAndWait)\s*\(/))]).toEqual(["src/core/engine/request-gate.ts"]);
    expect([...new Set(productHits(/\b(?:page|tab|adapter)\.scan\s*\(/))]).toEqual(["src/core/engine/request-gate.ts"]);
  });

  test("Feuer-Schleife und JobRunner kennen keinen PageAdapter-Aufruf, nur das Gate", () => {
    for (const path of ["src/core/engine/fire-loop.ts", "src/core/engine/job-runner.ts"]) {
      const text = sources.find((entry) => entry.path === path)?.text ?? "";
      expect(text).not.toMatch(/\.(?:loadAndScan|clickAndWait)\s*\(|\bpage\.scan\s*\(/);
      expect(text).toMatch(/\bgate\.(?:load|submit)\s*\(/);
    }
  });
});

describe("Testhaken (UI-3-ANSCHLUSS): Ausnahmen genau so, sonst dieselben Regeln", () => {
  test("je Datei genau die benannten Stellen (Adapteraufrufe, Demo-Seite) und sonst keine", () => {
    const found = (path: string) => {
      const text = sources.find((entry) => entry.path === path)?.text ?? "";
      const durchreichung = text.match(/\badapter\.(?:loadAndScan|clickAndWait|scan)\([^;\n]*\)(?=[;,\n])/g) ?? [];
      const vertrag = text.match(/\btab\.adapter\.loadAndScan\(/g) ?? [];
      const location = text.match(/\blocation\.(?:assign|replace)\s*\([^)]*\)|\blocation\s*=(?!=)/g) ?? [];
      return path.endsWith("vertrag.ts") ? [...vertrag, ...location] : [...durchreichung, ...location];
    };
    expect(found("src/testhaken/test-hooks.ts")).toEqual(hookExceptions["src/testhaken/test-hooks.ts"]);
    expect(found("src/testhaken/test-hooks-vertrag.ts")).toEqual(hookExceptions["src/testhaken/test-hooks-vertrag.ts"]);
  });

  test("Testhaken bauen keine Requests (kein fetch, kein XMLHttpRequest) und kein .click()", () => {
    for (const path of Object.keys(hookExceptions)) {
      const text = sources.find((entry) => entry.path === path)?.text ?? "";
      expect(text, path).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|\.click\s*\(\s*\)|\.submit\s*\(|\.loadURL\s*\(/);
    }
  });

  test("Der Vertragsläufer navigiert nur zu seinem eigenen Loopback-Server (server.base)", () => {
    const text = sources.find((entry) => entry.path === "src/testhaken/test-hooks-vertrag.ts")?.text ?? "";
    const targets = text.match(/tab\.adapter\.loadAndScan\(`([^`]*)`/g) ?? [];
    expect(targets).toHaveLength(7);
    expect(targets.every((target) => target.includes("`${server.base}"))).toBe(true);
    expect(text).toMatch(/server\.listen\(0, "127\.0\.0\.1"/);
  });
});
