import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";
import {
  emptyExport, emptyExportV5, exportSpec, limits, parseExport, parseStructure, saturate, schemaTestAccess, schemaWords, toJsonSchema, vocabulary,
  type ExplorationExportV4, type PageStructure,
} from "../../src/shared/exploration-schema.js";

/** LB-33 T1 (Schema-Test), T2 (Vokabeltest) und T7 statisch (alter Pfad nicht importiert). */

const form = {
  placement: "inside-row", prefix: { source: "name", class: "other", other: { length: 5, classes: ["upper"], separator: "underscore", suffix: "digits", submitLabel: "eintragen" } },
  numberMatch: "row-lv", method: "post", actionRoute: "DLVO", submits: 1, hiddenInputs: 2, seedInput: true,
} as const;
const structure: PageStructure = {
  page: "course", detected: "course",
  counts: { tables: 1, dataTables: 1, rows: 2, courseRows: 1, forms: 1, submitElements: 1, links: 2, scripts: 0, iframes: 0 },
  linksTo: { course: 0, exam: 0, numberEntry: 0 },
  headers: ["lv-nr", "plaetze"], otherHeaders: 1, metaRefresh: false, busyIndicator: false,
  alerts: ["WAITLISTED"], alertsTruncated: false,
  rows: [{
    index: 1, kind: "course-row",
    lvId: { anchor: true, shape: "4d", references: 3, places: ["anchor", "ver-id-text", "form-name"] },
    capacity: { cell: true, entry: true, entries: 1, counterFormat: true, waitlistCounter: true, cellLabel: "none", extraContent: false },
    timestamp: { present: true, format: "ab-exact" },
    forms: [form], formsTruncated: false,
    submits: [{
      tag: "input", type: "submit", label: "eintragen", labelSource: "value", labelMatch: "exact", ariaLabel: "absent", ariaLabelMatch: "none",
      onclick: false, disabled: false, inForm: true, formPrefix: "other",
    }],
    submitsTruncated: false, linkAction: false,
    scriptedControls: { onclick: 1, roleButton: 1, labels: ["anmelden", "other"] },
    actionCellTokens: [{ token: "abmeld", element: "span" }], actionCellTokensTruncated: false,
  }],
  rowsTruncated: false,
  outsideForms: [{ ...form, placement: "outside", prefix: { source: "name", class: "WLDEL" }, numberMatch: "no-row-lv" }], outsideFormsTruncated: false,
};
// LB-ERK3: Dieses Beispiel ist ein v4-Bericht (weiter lesbar); v5 prüft tests/unit/exploration-erk3.test.ts.
const sample: ExplorationExportV4 = {
  ...emptyExportV5, schemaVersion: 4,
  pages: [{ page: "plan", result: "captured" }, { page: "course", result: "captured" }],
  structures: [structure],
  probes: { restart: { result: "direct", minutesSinceLogin: 1, durationS: 2, sessionPathChanged: true } },
  network: [{ hostClass: "lpis", allowed: true, count: 3 }, { hostClass: "other", allowed: false, count: 1 }],
  login: {
    steps: 3, trail: [{ hostClass: "lpis", allowed: true }, { hostClass: "microsoft-login", allowed: true }, { hostClass: "lpis", allowed: false }],
    truncated: false, outcome: "blocked-redirect",
  },
  blocked: [
    { hostClass: "lpis", resource: "mainFrame", method: "GET", lpisPath: "lpispd", query: "oidc-plus-other", otherKind: "n-a", count: 1 },
    { hostClass: "other", resource: "script", method: "GET", lpisPath: "n-a", query: "n-a", otherKind: "ms-login-subdomain", count: 12 },
    { hostClass: "microsoft-login", resource: "subFrame", method: "other", lpisPath: "n-a", query: "n-a", otherKind: "n-a", count: 2 },
  ],
  blockedTruncated: false,
};

/** Alle Pfade zu Objekten im Beispiel (für Mutationen auf jeder Ebene). */
function objectPaths(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) return value.flatMap((item, index) => objectPaths(item, [...path, index]));
  if (typeof value === "object" && value !== null) {
    return [path, ...Object.entries(value).flatMap(([key, item]) => objectPaths(item, [...path, key]))];
  }
  return [];
}
function leafPaths(value: unknown, path: (string | number)[] = []): { path: (string | number)[]; value: unknown }[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => leafPaths(item, [...path, index]));
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, item]) => leafPaths(item, [...path, key]));
  return [{ path, value }];
}
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
function at(root: unknown, path: (string | number)[]): Record<string | number, unknown> {
  return path.reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], root) as Record<string | number, unknown>;
}

describe("T1 Schema-Test", () => {
  test("JSON Schema: jedes Objekt hat additionalProperties false und required", () => {
    const objects: unknown[] = [];
    const nonEnums: Record<string, unknown> = {};
    const visit = (node: unknown, path = "$") => {
      if (typeof node === "object" && node !== null) {
        const record = node as Record<string, unknown>;
        if (record.type === "object") objects.push(record);
        if (record.type === "string" && !Array.isArray(record.enum)) nonEnums[path] = record;
        for (const [key, child] of Object.entries(record)) visit(child, `${path}.${key}`);
      }
    };
    visit(toJsonSchema());
    expect(objects.length).toBeGreaterThanOrEqual(15);
    for (const schema of objects) {
      expect(schema).toMatchObject({ additionalProperties: false, required: expect.any(Array), properties: expect.any(Object) });
    }
    expect(nonEnums).toEqual({
      "$.properties.blocked.items.properties.host": { type: "string", maxLength: 253, pattern: /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.source },
    });
  });

  test("gültiges Beispiel wird angenommen und als frische Kopie geliefert", () => {
    const result = parseExport(sample);
    expect(result).toEqual({ ok: true, value: sample });
    if (result.ok) {
      expect(result.value).not.toBe(sample);
      expect(result.value.structures[0]).not.toBe(sample.structures[0]);
    }
    expect(parseStructure(structure).ok).toBe(true);
  });

  const paths = objectPaths(sample);
  test("Mutationspfade decken alle Objektebenen ab", () => expect(paths.length).toBeGreaterThanOrEqual(20));

  test.each(paths.map((path) => [path.join(".") || "$", path] as const))("zusätzliches Feld bei %s → rot", (_name, path) => {
    const mutated = clone(sample);
    at(mutated, path).zusatz = "Mira Fiktiv";
    expect(parseExport(mutated).ok).toBe(false);
  });

  test.each(paths.map((path) => [path.join(".") || "$", path] as const))("verbotene Schlüssel bei %s → rot", (_name, path) => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const mutated = clone(sample);
      Object.defineProperty(at(mutated, path), key, { value: {}, enumerable: true, configurable: true, writable: true });
      expect(parseExport(mutated).ok, key).toBe(false);
    }
  });

  const leaves = leafPaths(sample);
  test.each(leaves.map(({ path, value }) => [path.join("."), path, value] as const))("Blatt %s: Marker, Zahl außerhalb, falscher Typ → rot", (_name, path, value) => {
    const replacements: unknown[] = typeof value === "string"
      ? ["Mira Fiktiv", `${value} `, value.toUpperCase() === value ? `${value}x` : value.toUpperCase(), 1, null]
      : typeof value === "number"
        ? [-1, value + 0.5, 1_000, "1", Number.NaN, null]
        : ["true", 1, null];
    for (const replacement of replacements) {
      const mutated = clone(sample);
      at(mutated, path.slice(0, -1))[path[path.length - 1]] = replacement;
      expect(parseExport(mutated).ok, `${String(replacement)}`).toBe(false);
    }
  });

  test("Arrays: über der Grenze, Lücke, Duplikat in Mengen, fehlendes Pflichtfeld → rot", () => {
    const tooMany = clone(sample);
    (tooMany as unknown as { structures: unknown[] }).structures = Array.from({ length: limits.structures + 1 }, () => structure);
    expect(parseExport(tooMany).ok).toBe(false);
    const sparse = clone(sample) as unknown as { pages: unknown[] };
    sparse.pages = [sample.pages[0], , sample.pages[1]]; // eslint-disable-line no-sparse-arrays
    expect(parseExport(sparse).ok).toBe(false);
    const duplicate = clone(sample) as unknown as { structures: { headers: string[] }[] };
    duplicate.structures[0].headers = ["lv-nr", "lv-nr"];
    expect(parseExport(duplicate).ok).toBe(false);
    const missing = clone(sample) as unknown as Record<string, unknown>;
    delete missing.network;
    expect(parseExport(missing).ok).toBe(false);
    const extraIndex = clone(sample) as unknown as { pages: unknown[] & { extra?: string } };
    extraIndex.pages.extra = "Mira";
    expect(parseExport(extraIndex).ok).toBe(false);
  });

  test("Getter, Klasseninstanzen und JSON-__proto__ → rot; Objekte aus anderem Realm → angenommen", () => {
    const getter = clone(sample) as unknown as Record<string, unknown>;
    Object.defineProperty(getter, "rejectedStructures", { get: () => 0, enumerable: true });
    expect(parseExport(getter).ok).toBe(false);
    class Report { constructor() { Object.assign(this, clone(sample)); } }
    expect(parseExport(new Report()).ok).toBe(false);
    expect(parseExport(JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(sample).slice(1)}`)).ok).toBe(false);
    const foreign: unknown = new Script(`(${JSON.stringify(sample)})`).runInContext(createContext({}));
    expect(parseExport(foreign)).toEqual({ ok: true, value: sample });
  });

  test("probes: nur Schlüssel der Probe-Liste, Dauer in ganzen Sekunden 0–120 (K1)", () => {
    const unknownProbe = clone(sample) as unknown as { probes: Record<string, unknown> };
    unknownProbe.probes.mira = sample.probes.restart;
    expect(parseExport(unknownProbe).ok).toBe(false);
    for (const durationS of [2.3, 121, 2_300]) {
      const wrong = clone(sample) as unknown as { probes: { restart: { durationS: number } } };
      wrong.probes.restart.durationS = durationS;
      expect(parseExport(wrong).ok, String(durationS)).toBe(false);
    }
    const legacy = clone(sample) as unknown as { probes: { restart: Record<string, unknown> } };
    legacy.probes.restart.durationMs = 2_300;
    expect(parseExport(legacy).ok).toBe(false);
    expect(limits.probeDurationS).toBe(120);
    expect(saturate(2.3, 0, limits.probeDurationS)).toBe(2);
    expect(saturate(130, 0, limits.probeDurationS)).toBe(120);
    expect(saturate(37.02, 0, limits.probeMinutes)).toBe(37);
    expect(saturate(Number.NaN, 0, limits.probeMinutes)).toBe(0);
  });
});

describe("LB-46/OR-ERK1 §4: Diagnose gesperrter Anfragen und Login-Spur (T7)", () => {
  test("Zusatzfelder genau zur passenden Hostklasse, sonst n-a", () => {
    const variants: [string, (blocked: Record<string, unknown>[]) => void][] = [
      ["lpisPath bei other", (blocked) => { blocked[1].lpisPath = "lpis"; }],
      ["query bei other", (blocked) => { blocked[1].query = "none"; }],
      ["lpisPath n-a bei lpis", (blocked) => { blocked[0].lpisPath = "n-a"; }],
      ["query n-a bei lpis", (blocked) => { blocked[0].query = "n-a"; }],
      ["otherKind bei lpis", (blocked) => { blocked[0].otherKind = "none"; }],
      ["otherKind n-a bei other", (blocked) => { blocked[1].otherKind = "n-a"; }],
      ["query bei microsoft-login", (blocked) => { blocked[2].query = "none"; }],
      ["otherKind bei microsoft-login", (blocked) => { blocked[2].otherKind = "ms-family"; }],
      ["Pflichtfeld fehlt", (blocked) => { delete blocked[2].otherKind; }],
    ];
    for (const [name, mutate] of variants) {
      const mutated = clone(sample) as unknown as { blocked: Record<string, unknown>[] };
      mutate(mutated.blocked);
      expect(parseExport(mutated).ok, name).toBe(false);
    }
  });

  test("Gegenprobe: Hostname, URL, Pfad oder Wert in einem Diagnose- oder Spurfeld wird abgewiesen", () => {
    const leaks: [number, string, unknown][] = [
      [0, "lpisPath", "lpis.wu.ac.at"], [0, "lpisPath", "/kdcs/DEMO-INSTANZ/DEMO-SESSION/"], [0, "query", "?code=abc"],
      [1, "hostClass", "browser.events.data.microsoft.com"], [1, "otherKind", "device.login.microsoftonline.com"],
      [2, "resource", "https://login.microsoftonline.com/common"], [2, "method", "PUT"], [0, "count", 1_000], [0, "count", 0],
    ];
    for (const [index, key, value] of leaks) {
      const mutated = clone(sample) as unknown as { blocked: Record<string, unknown>[] };
      mutated.blocked[index][key] = value;
      expect(parseExport(mutated).ok, `${key}=${String(value)}`).toBe(false);
    }
    for (const [key, value] of [["outcome", "lpis.wu.ac.at"], ["outcome", "stuck-auth"], ["hostClasses", ["lpis"]]] as const) {
      const mutated = clone(sample) as unknown as { login: Record<string, unknown> };
      mutated.login[key] = value;
      expect(parseExport(mutated).ok, key).toBe(false);
    }
    const trailLeak = clone(sample) as unknown as { login: { trail: Record<string, unknown>[] } };
    trailLeak.login.trail[0].url = "https://lpis.wu.ac.at/lpispd?code=PRIVATE";
    expect(parseExport(trailLeak).ok).toBe(false);
  });

  test("Grenzen: höchstens 32 Diagnoseeinträge und 4 + 12 Spurschritte; outcome ist optional", () => {
    expect(limits.blocked).toBe(32);
    expect(limits.trailHead + limits.trailTail).toBe(16);
    const tooMany = clone(sample) as unknown as { blocked: unknown[] };
    tooMany.blocked = Array.from({ length: limits.blocked + 1 }, () => sample.blocked[2]);
    expect(parseExport(tooMany).ok).toBe(false);
    const longTrail = clone(sample) as unknown as { login: { trail: unknown[] } };
    longTrail.login.trail = Array.from({ length: 17 }, () => sample.login.trail[0]);
    expect(parseExport(longTrail).ok).toBe(false);
    longTrail.login.trail.pop();
    expect(parseExport(longTrail).ok).toBe(true);
    const { outcome: _omitted, ...login } = sample.login;
    expect(parseExport({ ...sample, login }).ok).toBe(true);
    expect(parseExport(emptyExport).ok).toBe(true);
  });
});

/** T2 (D-105): alle Ganzzahl-Maxima des JSON Schema; jede Zahl im Export hat damit höchstens 3 Stellen. */
function integerMaxima(schema: unknown, path = "$"): { path: string; maximum: unknown }[] {
  if (Array.isArray(schema)) return schema.flatMap((item, index) => integerMaxima(item, `${path}[${index}]`));
  if (typeof schema !== "object" || schema === null) return [];
  const record = schema as Record<string, unknown>;
  const own = record.type === "integer" ? [{ path, maximum: record.maximum }] : [];
  return [...own, ...Object.entries(record).flatMap(([key, item]) => integerMaxima(item, `${path}.${key}`))];
}
const tooLarge = (schema: unknown) => integerMaxima(schema).filter(({ maximum }) => typeof maximum !== "number" || maximum > 999);

describe("H2 forbiddenKeys", () => {
  // Die echte Spec erklärt keines dieser Felder, dort weist schon `hasOwn(fields, key)` ab. Deshalb erklärt diese
  // Test-Spec sie ausdrücklich (optional): Abgewiesen werden sie dann nur noch von der eigenen Prüfung forbiddenKeys.
  const { parse, obj, optional, bool } = schemaTestAccess;
  const declared = obj(Object.fromEntries([["ok", bool], ...["__proto__", "constructor", "prototype"].map((key) => [key, optional(bool)])]));

  test("Test-Spec erklärt die Schlüssel wirklich als eigene Felder, ein Wert ohne sie wird angenommen", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) expect(Object.hasOwn(declared.fields, key), key).toBe(true);
    expect(parse(declared, { ok: true })).toEqual({ ok: true, value: { ok: true } });
  });

  test.each(["__proto__", "constructor", "prototype"])("%s ist ein Fehler, auch wenn die Spec das Feld erklärt", (key) => {
    const value: unknown = JSON.parse(`{"ok":true,${JSON.stringify(key)}:true}`);
    expect(Object.hasOwn(value as object, key)).toBe(true);
    expect(parse(declared, value)).toEqual({ ok: false, path: `$.${key}` });
  });
});

describe("T2 Vokabular", () => {
  test("T2 statisch: jedes Ganzzahl-Maximum im JSON Schema ist ≤ 999, also höchstens 3 Stellen (D-096, D-105)", () => {
    const maxima = integerMaxima(toJsonSchema());
    expect(maxima.length).toBeGreaterThanOrEqual(10);
    expect(tooLarge(toJsonSchema())).toEqual([]);
    expect(JSON.stringify(toJsonSchema())).not.toMatch(/durationMs/);
  });

  test("Gegenprobe T2 statisch: ein Feld mit maximum 1000 wird gefunden", () => {
    const schema = clone(toJsonSchema()) as { properties: Record<string, unknown> };
    schema.properties.probe = { type: "integer", minimum: 0, maximum: 1_000 };
    expect(tooLarge(schema)).toEqual([{ path: "$.properties.probe", maximum: 1_000 }]);
  });

  test("Schema-Wörter enthalten nur feste Vokabeln, keine Ziffernfolgen oder Leerzeichen", () => {
    const words = [...schemaWords()];
    expect(words.length).toBeGreaterThan(100);
    for (const word of words) {
      expect(word).toMatch(/^[A-Za-z\d][A-Za-z\d-]*$/);
      expect(word).not.toMatch(/\d{2}/);
    }
    expect(new Set(Object.values(vocabulary).flat()).size).toBeLessThan(words.length);
  });

  test("exportSpec hat schemaVersion 7 als Konstante (LB-ERK8; v4–v6 bleiben lesbar)", () => {
    expect(toJsonSchema(exportSpec)).toMatchObject({ properties: { schemaVersion: { const: 7 } } });
    expect(parseExport({ ...sample, schemaVersion: 2 }).ok).toBe(false);
    expect(parseExport({ ...sample, schemaVersion: 3 }).ok).toBe(false);
  });
});

describe("T7 statisch: der Exportpfad importiert den alten Masken- und Anonymizer-Pfad nicht", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const imports = (source: string) => [...source.matchAll(/^import\s+(type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)";/gm)]
    .map(([, typeOnly, names, from]) => ({
      from,
      names: names.split(",").map((name) => name.trim()).filter(Boolean).filter((name) => !typeOnly && !name.startsWith("type ")),
    }));
  const allowed: Record<string, readonly string[]> = {
    "./exploration-anonymizer.js": ["hostClass", "observeProbe", "observeAlert", "blockedDiagnosis", "blockedDiagnosisV7"],
    "../core/lpis/exploration-dom.js": [],
    "../core/lpis/exploration-projection.js": [],
  };
  test.each(["src/main/exploration-electron.cts", "src/main/exploration-tour.ts"])("%s", (path) => {
    const found = imports(read(path));
    expect(found.length).toBeGreaterThan(2);
    for (const { from, names } of found) {
      const permitted = allowed[from];
      if (permitted) expect(names.filter((name) => !permitted.includes(name)), `${path} ← ${from}`).toEqual([]);
    }
    expect(read(path)).not.toMatch(/\b(?:anonymize|anonymizeHost|anonymizeLoginUrl|maskHostNumbers|inspectionScript|inspectionWithObservationsScript|beginProjectionExport|endProjectionExport|createInspector)\b/);
  });
  test("Gegenprobe: ein eingefügter anonymize-Import wird erkannt", () => {
    const source = `import { anonymize, observeProbe } from "./exploration-anonymizer.js";\n`;
    const [{ names }] = imports(source);
    expect(names.filter((name) => !allowed["./exploration-anonymizer.js"].includes(name))).toEqual(["anonymize"]);
  });
});
