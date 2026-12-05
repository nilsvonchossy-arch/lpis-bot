import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * App-Bündel für Weg B (E-024, D-126): `dist/**` plus eine minimale package.json, gestartet mit dem offiziellen
 * Electron-Binary statt mit einem Installer. Keine Abhängigkeiten: Der Hauptprozess braucht nur `electron` und
 * `node:`-Builtins (D-126).
 *
 * `"type": "module"` ist nötig: `dist/main/*.js` und die übrigen `.js`-Dateien sind ESM (wie im Repo); ohne das Feld
 * hinge ihr Laden von der Syntaxerkennung von Node ab.
 *
 * Fail closed (LB-45c, Befunde F1–F3 aus LB-W1-GP5), in dieser Reihenfolge:
 * 1. Quelle prüfen, bevor irgendetwas geschrieben wird: `dist` muss ein echter Ordner sein (lstat, kein Link). Jeder
 *    Eintrag darunter muss eine reguläre Datei oder ein echter Ordner sein; Links und Sondertypen brechen ab. Verboten
 *    sind auf jedem Pfadteil, ohne Rücksicht auf Groß- und Kleinschreibung: `node_modules`, Namen auf `.node`, Namen mit
 *    führendem Punkt (Dot-Dateien und -Ordner, F3) und Steuerzeichen oder `\` (sonst bräche das Format der Summenliste),
 *    außerdem Testhaken (`test-hooks*`, `testhaken`, `dist-test`, GP33 F1: auch Altdateien eines inkrementellen Builds).
 *    Das gilt auch für leere Ordner.
 * 2. Ziel prüfen (F2): Es darf noch nicht existieren (auch kein leerer Ordner, keine Datei, kein Link) und darf weder
 *    gleich dem Repo noch ein Vorfahre davon sein, noch in `dist` liegen. Das Skript legt es neu an und löscht nie etwas.
 * 3. Kopieren nur der geprüften Dateien: Jede Datei wird einmal gelesen (ohne Links zu folgen, wo das System es kann),
 *    genau diese Bytes werden geschrieben und gehasht. Das Inventar `SHA256SUMS.txt` deckt damit genau die verteilten
 *    Dateien ab (alle außer sich selbst). Leere Ordner werden nicht verteilt; Ordner entstehen nur als Eltern von Dateien.
 * 4. Gegenprobe am Ergebnis: Das Ziel enthält genau die Dateien des Inventars, die Summenliste und sonst nichts.
 *
 * Aufruf: `node scripts/app-bundle.mjs [Zielordner]` (Standard `app-bundle`), nach `npm run build`.
 */
const root = resolve(import.meta.dirname, "..");
const target = resolve(process.argv[2] ?? join(root, "app-bundle"));
const dist = join(root, "dist");
const sumsName = "SHA256SUMS.txt";

/** Pfadvergleich: Windows und macOS unterscheiden Groß- und Kleinschreibung im Dateisystem in der Regel nicht. */
const caseFold = process.platform === "win32" || process.platform === "darwin";
const comparable = (path) => (caseFold ? path.toLowerCase() : path);
/** true, wenn `inner` gleich `outer` ist oder darunter liegt. */
function within(inner, outer) {
  const rel = relative(comparable(outer), comparable(inner));
  // isAbsolute: anderes Laufwerk unter Windows.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Grund, warum ein Pfadteil verboten ist, oder null. */
function forbiddenName(name) {
  const lower = name.toLowerCase();
  if (lower === "node_modules") return "node_modules";
  if (lower.endsWith(".node")) return "natives Modul (.node)";
  if (name.startsWith(".")) return "Dot-Datei oder -Ordner";
  if (/[\u0000-\u001f\u007f\\]/u.test(name)) return "Steuerzeichen oder Backslash im Namen";
  // GP33 F1: Testhaken gehören nie ins Produkt, auch nicht als Altdateien eines inkrementellen Builds (früher
  // dist/host/test-hooks*.js samt Maps) oder als hineinkopierter Test-Build.
  if (/^test-?hooks/u.test(lower) || lower === "testhaken" || lower === "dist-test") return "Testhaken (nur im Test-Build dist-test)";
  return null;
}

/** Schritt 1: Quelle vollständig prüfen. Liefert die relativen Dateipfade (mit „/“); wirft mit allen Funden. */
function inspectSource() {
  const top = lstatSync(dist, { throwIfNoEntry: false });
  if (!top || top.isSymbolicLink() || !top.isDirectory()) {
    throw new Error("dist fehlt oder ist kein echter Ordner (Link?) – zuerst npm run build");
  }
  const problems = [];
  const files = [];
  const walk = (relDir) => {
    for (const name of readdirSync(join(dist, ...relDir), { encoding: "utf8" }).sort()) {
      const parts = [...relDir, name];
      const shown = `dist/${parts.join("/")}`;
      const reason = forbiddenName(name);
      if (reason) problems.push(`${shown}: ${reason}`);
      const stat = lstatSync(join(dist, ...parts));
      if (stat.isSymbolicLink()) {
        problems.push(`${shown}: Link`);
      } else if (stat.isDirectory()) {
        walk(parts);
      } else if (stat.isFile()) {
        files.push(["dist", ...parts].join("/"));
      } else {
        problems.push(`${shown}: Sondertyp (weder Datei noch Ordner)`);
      }
    }
  };
  walk([]);
  if (problems.length > 0) {
    throw new Error(`Bündel abgelehnt, unzulässige Einträge in dist:\n${problems.join("\n")}`);
  }
  if (!files.includes("dist/main/main.cjs")) {
    throw new Error("dist/main/main.cjs fehlt – zuerst npm run build");
  }
  return files;
}

/** Realer Pfad auch für ein noch nicht existierendes Ziel: nächster existierender Vorfahre real, Rest angehängt. */
function realTarget(path) {
  const rest = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** Schritt 2: Ziel prüfen und neu anlegen. */
function createTarget() {
  if (lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error(`Ziel ${target} existiert bereits – das Skript schreibt nur in ein neues Ziel und löscht nichts`);
  }
  const realRoot = realpathSync.native(root);
  const realDist = realpathSync.native(dist);
  const real = realTarget(target);
  if (within(realRoot, real)) {
    throw new Error(`Ziel ${target} ist das Repo oder liegt darüber`);
  }
  if (within(real, realDist)) {
    throw new Error(`Ziel ${target} liegt in dist`);
  }
  mkdirSync(dirname(target), { recursive: true });
  // Ohne recursive: wirft EEXIST, falls das Ziel inzwischen entstanden ist.
  mkdirSync(target);
}

/** Datei einmal lesen, ohne einem Link zu folgen (O_NOFOLLOW, wo vorhanden), und als reguläre Datei bestätigen. */
function readRegular(path) {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error(`${path} ist keine reguläre Datei mehr`);
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Schritt 4: Das Ziel enthält genau die erwarteten Dateien (plus Ordner als deren Eltern) und nichts sonst. */
function verifyTarget(expected) {
  const found = [];
  const walk = (relDir) => {
    for (const name of readdirSync(join(target, ...relDir), { encoding: "utf8" })) {
      const parts = [...relDir, name];
      const stat = lstatSync(join(target, ...parts));
      if (stat.isDirectory() && !stat.isSymbolicLink()) walk(parts);
      else found.push(stat.isFile() ? parts.join("/") : `${parts.join("/")} (keine reguläre Datei)`);
    }
  };
  walk([]);
  const want = [...expected].sort();
  found.sort();
  if (found.length !== want.length || found.some((entry, index) => entry !== want[index])) {
    throw new Error(`Bündel ${target} weicht vom Inventar ab: gefunden ${found.join(", ")}`);
  }
}

const sourceFiles = inspectSource();
const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = {
  name: source.name,
  productName: "Platzhirsch",
  version: source.version,
  type: "module",
  main: "dist/main/main.cjs",
};
createTarget();

const sums = new Map();
const put = (file, bytes) => {
  const path = join(target, ...file.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes, { flag: "wx" });
  sums.set(file, createHash("sha256").update(bytes).digest("hex"));
};
for (const file of sourceFiles) {
  put(file, readRegular(join(root, ...file.split("/"))));
}
put("package.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));

// Format wie sha256sum: „<hex>  <pfad>“, Pfade relativ zum Bündel mit „/“.
const files = [...sums.keys()].sort();
writeFileSync(join(target, sumsName), `${files.map((file) => `${sums.get(file)}  ${file}`).join("\n")}\n`, { flag: "wx" });
verifyTarget([...files, sumsName]);
console.log(`App-Bündel ${target}: ${files.length} Dateien + ${sumsName}`);
