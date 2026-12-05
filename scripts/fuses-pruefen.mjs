#!/usr/bin/env node
/**
 * Prüft die Electron-Fuses im gebauten Binary (AC-18, OR-SHELL §6, UI-3-H5), ohne neues Paket.
 *
 * Format der Fuse-Leiste (Version 1), übernommen aus der Referenz `@electron/fuses` 1.8.0 (liegt als Abhängigkeit von
 * electron-builder/app-builder-lib bereits im Lockfile; `dist/constants.js`, `dist/config.js`, `dist/index.js`):
 *   Sentinel `dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX`, danach 1 Byte Version (1), 1 Byte Länge n, danach n Bytes je Fuse:
 *   0x30 „0“ = aus, 0x31 „1“ = an, 0x72 „r“ = entfernt. Universelle macOS-Binaries tragen die Leiste zweimal; geprüft
 *   wird jedes Vorkommen. Auf macOS liegt die Leiste in `<App>.app/Contents/Frameworks/Electron Framework.framework/
 *   Electron Framework`, auf Windows im `.exe`.
 *
 * Aufruf: node scripts/fuses-pruefen.mjs <Platzhirsch.exe | Platzhirsch.app | Binärdatei>
 * Exit 0 = alle Pflicht-Fuses wie erwartet, 1 = Abweichung, 2 = Aufruf- oder Lesefehler.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const sentinel = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");

/** Reihenfolge der Fuses in der Leiste (Index = Position). */
export const fuseNames = [
  "RunAsNode",
  "EnableCookieEncryption",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "EnableEmbeddedAsarIntegrityValidation",
  "OnlyLoadAppFromAsar",
  "LoadBrowserProcessSpecificV8Snapshot",
  "GrantFileProtocolExtraPrivileges",
];

/** Soll laut build/electron-builder.yml (`electronFuses`) und OR-SHELL §6. */
export const expected = {
  RunAsNode: "off",
  EnableCookieEncryption: "on",
  EnableNodeOptionsEnvironmentVariable: "off",
  EnableNodeCliInspectArguments: "off",
  EnableEmbeddedAsarIntegrityValidation: "on",
  OnlyLoadAppFromAsar: "on",
};

const states = { 0x30: "off", 0x31: "on", 0x72: "removed" };

/** Datei mit der Fuse-Leiste zu einem Pfad (wie `pathToFuseFile` der Referenz). */
export function fuseFile(path) {
  if (path.endsWith(".app")) {
    return join(path, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
  }
  return path;
}

/** Liest alle Fuse-Leisten aus einem Binary. */
export function readWires(binary) {
  const wires = [];
  let from = 0;
  for (;;) {
    const at = binary.indexOf(sentinel, from);
    if (at === -1) break;
    const position = at + sentinel.length;
    if (position + 2 > binary.length) throw new Error("Fuse-Leiste abgeschnitten");
    const version = binary[position];
    const length = binary[position + 1];
    if (position + 2 + length > binary.length) throw new Error("Fuse-Leiste abgeschnitten");
    const fuses = [...binary.subarray(position + 2, position + 2 + length)].map((byte) => states[byte] ?? `unbekannt(0x${byte.toString(16)})`);
    wires.push({ offset: at, version, fuses });
    from = position;
  }
  return wires;
}

/** Abweichungen vom Soll; leer heißt bestanden. */
export function checkFuses(binary) {
  const wires = readWires(binary);
  if (wires.length === 0) return ["keine Fuse-Leiste gefunden (Sentinel fehlt)"];
  const problems = [];
  for (const wire of wires) {
    const where = `Leiste bei Byte ${wire.offset}`;
    if (wire.version !== 1) {
      problems.push(`${where}: unbekannte Version ${wire.version}, erwartet 1`);
      continue;
    }
    for (const [name, want] of Object.entries(expected)) {
      const index = fuseNames.indexOf(name);
      const actual = wire.fuses[index];
      if (actual === undefined) problems.push(`${where}: ${name} fehlt (Leiste hat nur ${wire.fuses.length} Fuses)`);
      else if (actual !== want) problems.push(`${where}: ${name} ist ${actual}, erwartet ${want}`);
    }
  }
  return problems;
}

function main(argv) {
  const [path] = argv;
  if (!path) {
    console.error("Aufruf: node scripts/fuses-pruefen.mjs <Platzhirsch.exe | Platzhirsch.app | Binärdatei>");
    return 2;
  }
  let binary;
  try {
    const file = fuseFile(resolve(path));
    if (!statSync(file).isFile()) throw new Error(`${file} ist keine Datei`);
    binary = readFileSync(file);
  } catch (error) {
    console.error(`Lesefehler: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  let problems;
  try {
    problems = checkFuses(binary);
    for (const wire of readWires(binary)) {
      console.log(`Leiste bei Byte ${wire.offset}, Version ${wire.version}: ${wire.fuses.map((state, index) => `${fuseNames[index] ?? `Fuse${index}`}=${state}`).join(", ")}`);
    }
  } catch (error) {
    problems = [error instanceof Error ? error.message : String(error)];
  }
  if (problems.length > 0) {
    console.error(`FEHLER: ${problems.length} Abweichung(en)`);
    for (const problem of problems) console.error(`- ${problem}`);
    return 1;
  }
  console.log("OK: alle Pflicht-Fuses wie erwartet");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}

export { main };
export const scriptPath = fileURLToPath(import.meta.url);
