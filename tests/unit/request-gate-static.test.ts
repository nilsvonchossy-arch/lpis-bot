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
  ] as const)("kein %s", (_name, pattern) => {
    expect(hits(pattern)).toEqual([]);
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
  test("Browser-Navigation nur über Page.navigate im Vorgangsmodul (LB-40e: kein goto, kein zweiter Ladeweg); loadURL nur im Login-Fenster der Erkundung und in den Login-/Session-Fenstern der App", () => {
    expect([...new Set(hits(/\.(?:goto|reload|waitForNavigation)\s*\(/))]).toEqual([]);
    expect([...new Set(hits(/["']Page\.navigate["']/))]).toEqual(["src/adapters/cdp-operation.ts"]);
    // Ausnahmen: das Login-Fenster der Nur-Lese-Erkundung (exploration-*, Schreiber worker-1) und die Login- und
    // Session-Fenster der App (UI-3-H2, session-electron.cts); kein Klickpfad.
    expect([...new Set(hits(/\.loadURL\s*\(/))]).toEqual(["src/main/exploration-electron.cts", "src/main/session-electron.cts"]);
    // UI-3-H2: Die App-Session lädt nur den festen LPIS-Einstieg, nie eine Kursseite (die lädt nur der Adapter über das Gate).
    const session = sources.find((entry) => entry.path === "src/main/session-electron.cts")?.text ?? "";
    expect(session.match(/\.loadURL\s*\([^)]*\)/g)).toEqual([".loadURL(lpisEntry)", ".loadURL(lpisEntry)"]);
  });

  test("PageAdapter-Methoden (loadAndScan, clickAndWait, scan) werden in src/ nur im RequestGate aufgerufen", () => {
    expect([...new Set(hits(/\.(?:loadAndScan|clickAndWait)\s*\(/))]).toEqual(["src/core/engine/request-gate.ts"]);
    expect([...new Set(hits(/\b(?:page|tab|adapter)\.scan\s*\(/))]).toEqual(["src/core/engine/request-gate.ts"]);
  });

  test("Feuer-Schleife und JobRunner kennen keinen PageAdapter-Aufruf, nur das Gate", () => {
    for (const path of ["src/core/engine/fire-loop.ts", "src/core/engine/job-runner.ts"]) {
      const text = sources.find((entry) => entry.path === path)?.text ?? "";
      expect(text).not.toMatch(/\.(?:loadAndScan|clickAndWait)\s*\(|\bpage\.scan\s*\(/);
      expect(text).toMatch(/\bgate\.(?:load|submit)\s*\(/);
    }
  });
});
