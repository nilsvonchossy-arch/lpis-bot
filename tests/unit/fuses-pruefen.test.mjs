import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { checkFuses, expected, fuseFile, fuseNames, readWires, scriptPath, sentinel } from "../../scripts/fuses-pruefen.mjs";

/** Künstliches Binary: Füllbytes, Sentinel, Version, Länge, Fuse-Bytes ("0"/"1"/"r"), Füllbytes. */
function binary(fuses, { version = 1, copies = 1 } = {}) {
  const wire = Buffer.concat([sentinel, Buffer.from([version, fuses.length]), Buffer.from(fuses, "ascii")]);
  const parts = [Buffer.alloc(64, 0xaa)];
  for (let index = 0; index < copies; index++) parts.push(wire, Buffer.alloc(32, 0xbb));
  return Buffer.concat(parts);
}

/** Soll aus build/electron-builder.yml: RunAsNode 0, Cookie 1, NodeOptions 0, Inspect 0, AsarIntegrity 1, OnlyAsar 1. */
const good = "01001101";

describe("Fuse-Leiste lesen (Format laut @electron/fuses 1.8.0)", () => {
  test("Soll-Zustand besteht", () => {
    expect(checkFuses(binary(good))).toEqual([]);
    expect(readWires(binary(good))[0].fuses.slice(0, 6)).toEqual(["off", "on", "off", "off", "on", "on"]);
  });

  test.each(Object.keys(expected))("Gegenprobe: %s umgekehrt wird gemeldet", (name) => {
    const index = fuseNames.indexOf(name);
    const flipped = good.slice(0, index) + (good[index] === "1" ? "0" : "1") + good.slice(index + 1);
    expect(checkFuses(binary(flipped))).toEqual([expect.stringContaining(name)]);
  });

  test("entfernte Fuse, kurze Leiste, falsche Version, fehlender Sentinel", () => {
    expect(checkFuses(binary("r1001101"))).toEqual([expect.stringContaining("RunAsNode ist removed")]);
    expect(checkFuses(binary("0100"))).toEqual([
      expect.stringContaining("EnableEmbeddedAsarIntegrityValidation fehlt"), expect.stringContaining("OnlyLoadAppFromAsar fehlt"),
    ]);
    expect(checkFuses(binary(good, { version: 2 }))).toEqual([expect.stringContaining("unbekannte Version 2")]);
    expect(checkFuses(Buffer.alloc(256, 0x30))).toEqual(["keine Fuse-Leiste gefunden (Sentinel fehlt)"]);
  });

  test("universelles Binary: jede Leiste wird geprüft", () => {
    const both = binary(good, { copies: 2 });
    expect(readWires(both)).toHaveLength(2);
    const second = Buffer.from(both);
    second[second.lastIndexOf(sentinel) + sentinel.length + 2] = 0x31; // RunAsNode der zweiten Leiste an
    expect(checkFuses(second)).toEqual([expect.stringContaining("RunAsNode ist on")]);
  });

  test("abgeschnittene Leiste wirft", () => {
    expect(() => readWires(Buffer.concat([sentinel, Buffer.from([1, 8, 0x30])]))).toThrow("abgeschnitten");
  });

  test(".app wird zur Framework-Datei aufgelöst", () => {
    expect(fuseFile("/x/Platzhirsch.app")).toBe(join("/x/Platzhirsch.app", "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework"));
    expect(fuseFile("C:/x/Platzhirsch.exe")).toBe("C:/x/Platzhirsch.exe");
  });
});

describe("Aufruf als Skript", () => {
  const dir = mkdtempSync(join(tmpdir(), "fuses-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8" });

  test("Exit 0 bei Soll, 1 bei Abweichung, 2 ohne Datei", () => {
    writeFileSync(join(dir, "gut.exe"), binary(good));
    writeFileSync(join(dir, "schlecht.exe"), binary("11001101"));
    const ok = run(join(dir, "gut.exe"));
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("OK: alle Pflicht-Fuses wie erwartet");
    const bad = run(join(dir, "schlecht.exe"));
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("RunAsNode ist on, erwartet off");
    expect(run(join(dir, "fehlt.exe")).status).toBe(2);
    expect(run().status).toBe(2);
  });

  test("macOS-Bündel: liest die Leiste aus dem Electron Framework", () => {
    const framework = join(dir, "Platzhirsch.app", "Contents", "Frameworks", "Electron Framework.framework");
    mkdirSync(framework, { recursive: true });
    writeFileSync(join(framework, "Electron Framework"), binary(good));
    expect(run(join(dir, "Platzhirsch.app")).status).toBe(0);
  });
});

describe("Soll stimmt mit der electron-builder-Konfiguration überein", () => {
  test("electronFuses in build/electron-builder.yml", () => {
    const config = readFileSync(new URL("../../build/electron-builder.yml", import.meta.url), "utf8");
    const block = /^electronFuses:\n((?: {2}.+\n)+)/m.exec(config)?.[1] ?? "";
    const entries = Object.fromEntries([...block.matchAll(/^ {2}(\w+): (true|false)$/gm)].map(([, key, value]) => [key, value === "true"]));
    expect(entries).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableCookieEncryption: true,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true,
    });
    const asSoll = (on) => on ? "on" : "off";
    expect({
      RunAsNode: asSoll(entries.runAsNode),
      EnableCookieEncryption: asSoll(entries.enableCookieEncryption),
      EnableNodeOptionsEnvironmentVariable: asSoll(entries.enableNodeOptionsEnvironmentVariable),
      EnableNodeCliInspectArguments: asSoll(entries.enableNodeCliInspectArguments),
      EnableEmbeddedAsarIntegrityValidation: asSoll(entries.enableEmbeddedAsarIntegrityValidation),
      OnlyLoadAppFromAsar: asSoll(entries.onlyLoadAppFromAsar),
    }).toEqual(expected);
  });
});
