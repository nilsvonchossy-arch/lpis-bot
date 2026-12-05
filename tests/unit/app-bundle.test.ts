import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

/**
 * LB-45c: `scripts/app-bundle.mjs` fail closed (Befunde F1–F3 aus LB-W1-GP5). Jeder Fall baut ein kleines Schein-Repo
 * in einem eigenen Temp-Ordner (Skriptkopie, package.json, dist) und ruft das echte Skript als eigenen Prozess auf.
 * Geprüft wird das Verhalten von außen: Exit-Code, Meldung, was im Ziel liegt und was unangetastet bleibt.
 */
const script = resolve(import.meta.dirname, "../../scripts/app-bundle.mjs");
const temps: string[] = [];

afterEach(() => {
  // Aufräumen nur der eigenen Temp-Ordner dieses Tests (nicht des Skripts, das löscht nie).
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeRepo(): { repo: string; dist: string } {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "app-bundle-test-")));
  temps.push(base);
  const repo = join(base, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(script, join(repo, "scripts", "app-bundle.mjs"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "platzhirsch", version: "0.0.1", dependencies: { x: "1" } }));
  const dist = join(repo, "dist");
  for (const [file, content] of [["main/main.cjs", "main"], ["main/preload.cjs", "preload"], ["renderer/index.html", "<!doctype html>"], ["renderer/assets/app.js", "app"]] as const) {
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    writeFileSync(join(dist, file), content);
  }
  return { repo, dist };
}

function bundle(repo: string, target: string) {
  const run = spawnSync(process.execPath, [join(repo, "scripts", "app-bundle.mjs"), target], { cwd: repo, encoding: "utf8" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/** Alle Einträge unter einem Ordner (relativ, „/“), Ordner mit „/“ am Ende. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((entry) => entry.split("\\").join("/") + (lstatSync(join(dir, entry)).isDirectory() ? "/" : ""))
    .sort();
}

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("app-bundle: Normalfall und Inventar", () => {
  test("baut dist + package.json + SHA256SUMS.txt; das Inventar deckt genau die verteilten Dateien ab", () => {
    const { repo } = fakeRepo();
    const target = join(repo, "app-bundle");
    const result = bundle(repo, target);
    expect(result.status, result.output).toBe(0);
    const files = tree(target).filter((entry) => !entry.endsWith("/"));
    expect(files).toEqual([
      "SHA256SUMS.txt", "dist/main/main.cjs", "dist/main/preload.cjs", "dist/renderer/assets/app.js", "dist/renderer/index.html", "package.json",
    ]);
    const lines = readFileSync(join(target, "SHA256SUMS.txt"), "utf8").trimEnd().split("\n");
    const listed = lines.map((line) => {
      const match = /^([0-9a-f]{64}) {2}(\S+)$/u.exec(line);
      expect(match, line).not.toBeNull();
      return [match?.[2] ?? "", match?.[1] ?? ""] as const;
    });
    // Jede verteilte Datei außer der Liste selbst steht genau einmal darin, mit dem Hash ihres Inhalts im Bündel.
    expect(listed.map(([file]) => file)).toEqual(files.filter((file) => file !== "SHA256SUMS.txt"));
    for (const [file, hash] of listed) expect(hash, file).toBe(sha(join(target, file)));
    // GP33 F1: Das Bündel trägt nie den Checkout-Marker; die App lädt dort keine Testhaken (start-modus.ts).
    expect(files).not.toContain("tsconfig.electron-test.json");
    const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toEqual({ name: "platzhirsch", productName: "Platzhirsch", version: "0.0.1", type: "module", main: "dist/main/main.cjs" });
  });

  test("leere Ordner in dist werden nicht verteilt (Ordner nur als Eltern von Dateien)", () => {
    const { repo, dist } = fakeRepo();
    mkdirSync(join(dist, "leer", "tiefer"), { recursive: true });
    const target = join(repo, "app-bundle");
    expect(bundle(repo, target).status).toBe(0);
    expect(existsSync(join(target, "dist", "leer"))).toBe(false);
  });

  test("ohne dist/main/main.cjs: Abbruch, kein Ziel", () => {
    const { repo, dist } = fakeRepo();
    rmSync(join(dist, "main", "main.cjs"));
    const target = join(repo, "app-bundle");
    const result = bundle(repo, target);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("main.cjs fehlt");
    expect(existsSync(target)).toBe(false);
  });
});

describe("app-bundle F1: Links, Sondertypen und verbotene Namen vor dem Kopieren", () => {
  const rejects = (prepare: (dist: string, repo: string) => void, expected: string) => {
    const { repo, dist } = fakeRepo();
    prepare(dist, repo);
    const target = join(repo, "app-bundle");
    const result = bundle(repo, target);
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain(expected);
    // Abbruch vor dem Schreiben: Das Ziel wurde nicht einmal angelegt.
    expect(existsSync(target)).toBe(false);
  };

  test("Datei-Link nach außerhalb", () => {
    rejects((dist, repo) => symlinkSync(join(repo, "package.json"), join(dist, "renderer", "geheim.txt")), "dist/renderer/geheim.txt: Link");
  });
  test("Ordner-Link", () => {
    rejects((dist, repo) => symlinkSync(join(repo, "scripts"), join(dist, "extra"), "dir"), "dist/extra: Link");
  });
  test("defekter Link", () => {
    rejects((dist) => symlinkSync(join(dist, "gibt-es-nicht"), join(dist, "kaputt")), "dist/kaputt: Link");
  });
  test("dist selbst ist ein Link", () => {
    rejects((dist, repo) => {
      const real = join(repo, "dist-echt");
      mkdirSync(join(real, "main"), { recursive: true });
      writeFileSync(join(real, "main", "main.cjs"), "main");
      rmSync(dist, { recursive: true });
      symlinkSync(real, dist, "dir");
    }, "kein echter Ordner");
  });
  test.skipIf(process.platform === "win32")("Sondertyp (FIFO)", () => {
    rejects((dist) => {
      const made = spawnSync("mkfifo", [join(dist, "rohr")]);
      if (made.status !== 0) throw new Error("mkfifo nicht verfügbar");
    }, "dist/rohr: Sondertyp");
  });
  test("leerer Ordner node_modules", () => {
    rejects((dist) => mkdirSync(join(dist, "node_modules")), "dist/node_modules: node_modules");
  });
  test("NODE_MODULES in anderer Schreibweise, tief verschachtelt", () => {
    rejects((dist) => {
      mkdirSync(join(dist, "renderer", "Node_Modules", "pkg"), { recursive: true });
      writeFileSync(join(dist, "renderer", "Node_Modules", "pkg", "index.js"), "x");
    }, "dist/renderer/Node_Modules: node_modules");
  });
  test("natives Modul .NODE in Großschreibung", () => {
    rejects((dist) => writeFileSync(join(dist, "main", "addon.NODE"), "x"), "dist/main/addon.NODE: natives Modul");
  });
  test("Ordner mit Namen auf .node (Pfadteil, nicht nur Dateiende)", () => {
    rejects((dist) => {
      mkdirSync(join(dist, "x.node"));
      writeFileSync(join(dist, "x.node", "a.js"), "x");
    }, "dist/x.node: natives Modul");
  });
  test("Steuerzeichen im Namen (würde die Summenliste brechen)", () => {
    rejects((dist) => writeFileSync(join(dist, "renderer", "zeile\numbruch.js"), "x"), "Steuerzeichen");
  });
  test("GP33 F1: Altdateien der Testhaken aus einem inkrementellen Build (dist/host/test-hooks*.js, Maps) → Abbruch", () => {
    rejects((dist) => {
      mkdirSync(join(dist, "host"));
      writeFileSync(join(dist, "host", "test-hooks-electron.js"), "x");
      writeFileSync(join(dist, "host", "Test-Hooks.js.map"), "x");
    }, "dist/host/Test-Hooks.js.map: Testhaken (nur im Test-Build dist-test)\ndist/host/test-hooks-electron.js: Testhaken (nur im Test-Build dist-test)");
  });
  test("GP33 F1: Testhaken-Ordner oder hineinkopierter Test-Build in dist → Abbruch", () => {
    rejects((dist) => {
      mkdirSync(join(dist, "testhaken"));
      writeFileSync(join(dist, "testhaken", "x.js"), "x");
    }, "dist/testhaken: Testhaken");
    rejects((dist) => mkdirSync(join(dist, "dist-test")), "dist/dist-test: Testhaken");
  });
  test("alle Funde werden gemeinsam gemeldet", () => {
    rejects((dist) => {
      mkdirSync(join(dist, "node_modules"));
      writeFileSync(join(dist, "a.node"), "x");
    }, "dist/a.node: natives Modul (.node)\ndist/node_modules: node_modules");
  });
});

describe("app-bundle F2: Ziel neu und leer, nie löschen, nie über Repo oder in dist", () => {
  test("vorhandenes leeres Ziel: Abbruch, Ordner bleibt", () => {
    const { repo } = fakeRepo();
    const target = join(repo, "app-bundle");
    mkdirSync(target);
    const result = bundle(repo, target);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("existiert bereits");
    expect(tree(target)).toEqual([]);
  });
  test("vorhandenes Ziel mit Inhalt: Abbruch, nichts gelöscht oder überschrieben", () => {
    const { repo } = fakeRepo();
    const target = join(repo, "fremd");
    mkdirSync(join(target, "unter"), { recursive: true });
    writeFileSync(join(target, "unter", "wichtig.txt"), "bleibt");
    expect(bundle(repo, target).status).not.toBe(0);
    expect(tree(target)).toEqual(["unter/", "unter/wichtig.txt"]);
    expect(readFileSync(join(target, "unter", "wichtig.txt"), "utf8")).toBe("bleibt");
  });
  test("Ziel ist eine Datei oder ein Link: Abbruch, unverändert", () => {
    const { repo } = fakeRepo();
    const file = join(repo, "ziel.txt");
    writeFileSync(file, "bleibt");
    expect(bundle(repo, file).status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe("bleibt");
    const link = join(repo, "ziel-link");
    symlinkSync(join(repo, "scripts"), link, "dir");
    expect(bundle(repo, link).status).not.toBe(0);
    expect(tree(join(repo, "scripts"))).toEqual(["app-bundle.mjs"]);
  });
  test.each([
    ["das Repo selbst", (repo: string) => repo, "existiert bereits"],
    ["dist (die Quelle)", (repo: string) => join(repo, "dist"), "existiert bereits"],
  ])("Ziel = %s: Abbruch", (_name, choose, expected) => {
    const { repo } = fakeRepo();
    const before = tree(repo);
    const result = bundle(repo, choose(repo));
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(expected);
    expect(tree(repo)).toEqual(before);
  });
  test("Ziel über dem Repo (noch nicht vorhandener Vorfahre über ..): Abbruch, nichts angelegt", () => {
    const { repo } = fakeRepo();
    // Ein Ziel, das nicht existiert und trotzdem das Repo enthielte, gibt es nicht; der Vorfahre existiert immer.
    // Geprüft wird deshalb die Reihenfolge: Auch ein Vorfahre per „..“ scheitert, und zwar ohne Löschen.
    const result = bundle(repo, join(repo, "dist", "..", ".."));
    expect(result.status).not.toBe(0);
    expect(existsSync(join(repo, "dist", "main", "main.cjs"))).toBe(true);
  });
  test("neues Ziel innerhalb von dist: Abbruch, dist unverändert", () => {
    const { repo, dist } = fakeRepo();
    const before = tree(dist);
    const result = bundle(repo, join(dist, "renderer", "bundle"));
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("liegt in dist");
    expect(tree(dist)).toEqual(before);
  });
  test("neues Ziel mit neuen Elternordnern außerhalb des Repos: erlaubt", () => {
    const { repo } = fakeRepo();
    const target = join(dirname(repo), "aussen", "tief", "app-bundle");
    const result = bundle(repo, target);
    expect(result.status, result.output).toBe(0);
    expect(existsSync(join(target, "SHA256SUMS.txt"))).toBe(true);
  });
});

describe("app-bundle F3: Dot-Dateien", () => {
  test.each([
    ["Dot-Datei", (dist: string) => writeFileSync(join(dist, "renderer", ".env"), "x"), "dist/renderer/.env: Dot-Datei"],
    ["Dot-Ordner", (dist: string) => {
      mkdirSync(join(dist, ".cache"));
      writeFileSync(join(dist, ".cache", "a.js"), "x");
    }, "dist/.cache: Dot-Datei"],
    ["leerer Dot-Ordner", (dist: string) => mkdirSync(join(dist, ".git")), "dist/.git: Dot-Datei"],
  ])("%s: Abbruch vor dem Schreiben", (_name, prepare, expected) => {
    const { repo, dist } = fakeRepo();
    prepare(dist);
    const target = join(repo, "app-bundle");
    const result = bundle(repo, target);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(expected);
    expect(existsSync(target)).toBe(false);
  });
});
