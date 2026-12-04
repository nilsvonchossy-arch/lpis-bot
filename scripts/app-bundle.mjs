import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/**
 * App-Bündel für Weg B (E-024, D-126): `dist/**` plus eine minimale package.json, gestartet mit dem offiziellen
 * Electron-Binary statt mit einem Installer. Keine Abhängigkeiten: Der Hauptprozess braucht nur `electron` und
 * `node:`-Builtins (D-126). Das Skript bricht ab, wenn das Bündel `node_modules` oder native `.node`-Module enthielte.
 *
 * `"type": "module"` ist nötig: `dist/main/*.js` und die übrigen `.js`-Dateien sind ESM (wie im Repo); ohne das Feld
 * hinge ihr Laden von der Syntaxerkennung von Node ab.
 *
 * Aufruf: `node scripts/app-bundle.mjs [Zielordner]` (Standard `app-bundle`), nach `npm run build`.
 */
const root = resolve(import.meta.dirname, "..");
const target = resolve(process.argv[2] ?? join(root, "app-bundle"));
const dist = join(root, "dist");
if (!existsSync(join(dist, "main", "main.cjs"))) {
  throw new Error("dist/main/main.cjs fehlt – zuerst npm run build");
}

const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = {
  name: source.name,
  productName: "Platzhirsch",
  version: source.version,
  type: "module",
  main: "dist/main/main.cjs",
};

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(dist, join(target, "dist"), { recursive: true });
writeFileSync(join(target, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

const files = readdirSync(target, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(target, join(entry.parentPath, entry.name)).split(sep).join("/"))
  .sort();
const forbidden = files.filter((file) => file.split("/").includes("node_modules") || file.endsWith(".node"));
if (forbidden.length > 0) {
  throw new Error(`Bündel enthält unzulässige Dateien: ${forbidden.join(", ")}`);
}

// Format wie sha256sum: „<hex>  <pfad>“, Pfade relativ zum Bündel mit „/“.
const sums = files.map((file) => `${createHash("sha256").update(readFileSync(join(target, file))).digest("hex")}  ${file}`);
writeFileSync(join(target, "SHA256SUMS.txt"), `${sums.join("\n")}\n`);
console.log(`App-Bündel ${target}: ${files.length} Dateien + SHA256SUMS.txt`);
