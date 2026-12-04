import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FileStore } from "../../src/adapters/store-fs.js";

interface Data {
  readonly title: string;
}

const isData = (value: unknown): value is Data =>
  typeof value === "object" && value !== null && "title" in value && typeof value.title === "string";

let directory: string;
let filename: string;
const initial = '{"schemaVersion":2,"data":{"title":"Bisher"}}\n';

beforeEach(async () => {
  directory = await mkdtemp(join(process.cwd(), ".lpis-store-test-"));
  filename = join(directory, "store.json");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("liefert null ausschließlich für eine fehlende Datei und legt Version und Daten an", async () => {
  const store = new FileStore({ filename, schemaVersion: 2, isValue: isData });
  expect(await store.read()).toEqual({ ok: true, value: null });
  expect(await store.write({ title: "Test" })).toEqual({ ok: true, value: undefined });
  expect(JSON.parse(await readFile(filename, "utf8"))).toEqual({ schemaVersion: 2, data: { title: "Test" } });
  expect(await store.read()).toEqual({ ok: true, value: { title: "Test" } });
});

test("wendet mehrere Migrationen auf data an und schreibt erst bei write die neue Version", async () => {
  const old = '{"schemaVersion":0,"data":"Demo"}';
  await writeFile(filename, old);
  const store = new FileStore({
    filename, schemaVersion: 2, isValue: isData,
    migrations: new Map<number, (data: unknown) => unknown>([
      [0, (label) => ({ label })],
      [1, (data) => {
        if (typeof data !== "object" || data === null || !("label" in data)) {
          throw new Error("Version 1 ungültig");
        }
        return { title: data.label };
      }],
    ]),
  });
  expect(await store.read()).toEqual({ ok: true, value: { title: "Demo" } });
  expect(await readFile(filename, "utf8")).toBe(old);
  expect(await store.write({ title: "Geändert" })).toEqual({ ok: true, value: undefined });
  expect(JSON.parse(await readFile(filename, "utf8"))).toEqual({ schemaVersion: 2, data: { title: "Geändert" } });
});

test.each([
  ["{", "invalid-json"],
  ['{"schemaVersion":-1,"data":{"title":"Demo"}}', "invalid-envelope"],
  ['{"schemaVersion":3,"data":{"title":"Demo"}}', "newer-schema-version"],
  ['{"schemaVersion":1,"data":{"title":"Demo"}}', "missing-migration"],
  ['{"schemaVersion":2,"data":{"title":3}}', "invalid-data"],
])("meldet %s als Fehler und schützt die Datei vor Überschreiben", async (stored, details) => {
  await writeFile(filename, stored);
  const store = new FileStore({ filename, schemaVersion: 2, isValue: isData });
  const error = { ok: false, error: { code: "invalid-state", details } };
  expect(await store.read()).toEqual(error);
  expect(await store.write({ title: "Änderung" })).toEqual(error);
  expect(await readFile(filename, "utf8")).toBe(stored);
});

test("der atomare Schreibweg nutzt eine temporäre Nachbardatei und ersetzt die Zieldatei zuletzt", async () => {
  await writeFile(filename, initial);
  const openTemporary: typeof open = async (path, flags, mode) => {
    const file = await open(path, flags, mode);
    const write = file.writeFile.bind(file);
    vi.spyOn(file, "writeFile").mockImplementation(async (...args) => {
      await write(...args);
      expect(dirname(String(path))).toBe(directory);
      expect(String(path)).toMatch(/\.tmp$/);
      expect(await readFile(filename, "utf8")).toBe(initial);
      expect(await readFile(path, "utf8")).toContain("Änderung");
    });
    return file;
  };
  const store = new FileStore({ filename, schemaVersion: 2, isValue: isData }, openTemporary);
  expect(await store.write({ title: "Änderung" })).toEqual({ ok: true, value: undefined });
  expect(await store.read()).toEqual({ ok: true, value: { title: "Änderung" } });
  expect(await readdir(directory)).toEqual(["store.json"]);
});

test("ein unterbrochener Schreibvorgang hinterlässt die bisherige Datei intakt", async () => {
  await writeFile(filename, initial);
  const openTemporary: typeof open = async (...args) => {
    const file = await open(...args);
    vi.spyOn(file, "writeFile").mockImplementation(async () => {
      await file.write("{");
      throw new Error("Simulierter Abbruch nach Teil-Schreibvorgang");
    });
    return file;
  };
  const store = new FileStore({ filename, schemaVersion: 2, isValue: isData }, openTemporary);
  expect(await store.write({ title: "Änderung" })).toEqual({ ok: false, error: { code: "io", details: "write-failed" } });
  expect(await readFile(filename, "utf8")).toBe(initial);
  expect(await readdir(directory)).toEqual(["store.json"]);
});
