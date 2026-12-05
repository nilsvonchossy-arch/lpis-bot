/**
 * Geschlossenes Schema des Erkundungsexports (D-093, Skizze LB-33-S, Auflagen OR-LB-33-S A1–A4).
 *
 * Einzige Stelle für Vokabular und Grenzen (P-004, A4): Aus der Spezifikation unten entstehen der TS-Typ (Inferenz),
 * der Validator (`parseExport`, `parseStructure`) und das JSON Schema (`toJsonSchema`). Kein Feld nimmt einen freien
 * String auf; Strings sind immer Enum-Werte, Zahlen immer begrenzte Ganzzahlen.
 */

// ---------- Kombinatoren ----------

interface EnumSpec<T extends string> { readonly kind: "enum"; readonly values: readonly T[] }
interface IntSpec { readonly kind: "int"; readonly min: number; readonly max: number; readonly step: number }
interface BoolSpec { readonly kind: "bool" }
interface LiteralSpec<T extends number> { readonly kind: "literal"; readonly value: T }
interface ArraySpec<S extends Spec> { readonly kind: "array"; readonly item: S; readonly max: number; readonly unique: boolean }
interface OptionalSpec<S extends Spec> { readonly kind: "optional"; readonly inner: S }
type Fields = { readonly [key: string]: Spec | OptionalSpec<Spec> };
interface ObjectSpec<F extends Fields> { readonly kind: "object"; readonly fields: F }
// Rekursive Spezifikation: Elementtypen werden über Infer<> aufgelöst, nicht über Spec selbst.
type Spec = EnumSpec<string> | IntSpec | BoolSpec | LiteralSpec<number> | ArraySpec<any> | ObjectSpec<any>;

const enumOf = <const T extends string>(values: readonly T[]): EnumSpec<T> => ({ kind: "enum", values });
const int = (min: number, max: number, step = 1): IntSpec => ({ kind: "int", min, max, step });
const bool: BoolSpec = { kind: "bool" };
const literal = <const T extends number>(value: T): LiteralSpec<T> => ({ kind: "literal", value });
const arr = <S extends Spec>(item: S, max: number, unique = false): ArraySpec<S> => ({ kind: "array", item, max, unique });
const optional = <S extends Spec>(inner: S): OptionalSpec<S> => ({ kind: "optional", inner });
const obj = <const F extends Fields>(fields: F): ObjectSpec<F> => ({ kind: "object", fields });

type Simplify<T> = { [K in keyof T]: T[K] } & {};
type InferFields<F extends Fields> = Simplify<
  { readonly [K in keyof F as F[K] extends OptionalSpec<Spec> ? never : K]: Infer<F[K]> } &
  { readonly [K in keyof F as F[K] extends OptionalSpec<Spec> ? K : never]?: F[K] extends OptionalSpec<infer S> ? Infer<S> : never }
>;
export type Infer<S> =
  S extends EnumSpec<infer T> ? T :
  S extends IntSpec ? number :
  S extends BoolSpec ? boolean :
  S extends LiteralSpec<infer V> ? V :
  S extends ArraySpec<infer I> ? readonly Infer<I>[] :
  S extends ObjectSpec<infer F> ? InferFields<F> :
  never;

// ---------- Vokabular und Grenzen (A4: nur hier) ----------

export const limits = {
  /** Zählungen großer Elementmengen (Zeilen, Formulare, Links); der Wert an der Grenze heißt „Grenze oder mehr“ (A1). */
  count: 200,
  /** Kleine Zählungen (Referenzen, Absende-Elemente je Formular). */
  small: 50,
  rows: 60,
  formsPerRow: 4,
  submitsPerRow: 4,
  actionCellTokens: 8,
  scriptedLabels: 8,
  outsideForms: 20,
  alerts: 8,
  structures: 6,
  pages: 8,
  /** OR-ERK1 §4: Login-Spur hält die ersten 4 und die letzten 12 Hauptschritte. */
  trailHead: 4,
  trailTail: 12,
  /** OR-ERK1 §4: verschiedene Kombinationen gesperrter Anfragen; mehr setzt `blockedTruncated`. */
  blocked: 32,
  /** Präfixlänge im Form-Deskriptor; 13 heißt „13 oder mehr“. */
  prefixLength: 13,
  probeMinutes: 720,
  /** K1 (D-105): Dauer in ganzen Sekunden, über 120 s gesättigt; jede Zahl im Export hat höchstens 3 Stellen (D-096). */
  probeDurationS: 120,
} as const;

export const vocabulary = {
  pages: ["plan", "course", "exam", "number-entry"],
  pageResults: ["captured", "not-found", "blocked", "unavailable"],
  probes: ["restart", "silent", "idle"],
  probeResults: ["direct", "silent", "manual-required", "expired", "unavailable"],
  detected: ["plan", "course", "exam", "unknown"],
  hostClasses: ["lpis", "wu-entry", "wu-auth", "wu-other", "microsoft-login", "microsoft-asset", "other"],
  headers: [
    "lv-nr", "typ", "titel", "termin", "plaetze", "kapazitaet", "freie-plaetze-gesamt",
    "status", "antritte", "antrittsversuche", "ergebnis", "note", "datum", "pruefung",
  ],
  alerts: ["WAITLISTED", "UNCLEAR"],
  rowKinds: ["course-row", "exam-form"],
  lvShapes: ["4d", "other-digits", "missing"],
  lvPlaces: ["anchor", "ver-id-text", "form-name", "form-id", "form-action", "control-name", "control-value", "control-id", "href"],
  cellLabels: ["none", "capacity", "other"],
  timestampFormats: ["ab-exact", "bis-exact", "with-seconds", "other", "absent"],
  placements: ["wraps-row", "inside-row", "outside"],
  /** Bekannte Präfixe (Reihenfolge egal); `other`/`none` sind Klassen, keine Präfixe. */
  signaturePrefixes: ["LVA", "WLADD", "WLDEL", "LVDEL"],
  prefixClasses: ["LVA", "WLADD", "WLDEL", "LVDEL", "other", "none"],
  prefixSources: ["name", "id", "none"],
  charClasses: ["upper", "lower", "digit", "otherAscii", "nonAscii"],
  separators: ["underscore", "none", "other"],
  suffixes: ["digits", "none", "other"],
  methods: ["get", "post", "other", "none"],
  routes: ["DLVO", "GP", "Nummerneingabe", "other", "none"],
  /** Beschriftungsklassen; alle außer `other`/`empty` sind zugleich die exakt erkannten Beschriftungen. */
  labels: ["anmelden", "anmeldung", "abmelden", "eintragen", "austragen", "warteliste", "other", "empty"],
  ariaLabels: ["anmelden", "anmeldung", "abmelden", "eintragen", "austragen", "warteliste", "other", "empty", "absent"],
  submitTags: ["button", "input", "a", "other"],
  submitTypes: ["submit", "button", "image", "reset", "none", "other"],
  labelSources: ["text", "value", "none"],
  actionTokens: ["abmeld", "austrag", "wldel"],
  /** V2 (D-102): Endziffern von name/id des Formulars gegen die LV der Zeile, verglichen in der Seite. */
  numberMatches: ["row-lv", "other-digits", "no-digits", "no-row-lv"],
  /** N2 (D-102): exakter Allowlist-Treffer oder erst nach NFC, trim, lower, Leerraum zusammengefasst. */
  labelMatches: ["exact", "normalized", "none"],
  actionTokenElements: ["text", "span"],
  /** OR-ERK1 §4: Diagnose gesperrter Anfragen, nur Auswahlwerte (Electron meldet fetch als xhr; `fetch` bleibt reserviert). */
  blockedResources: ["mainFrame", "subFrame", "script", "stylesheet", "image", "font", "xhr", "fetch", "other"],
  blockedMethods: ["GET", "POST", "other"],
  /** `n-a`, wenn die Hostklasse nicht lpis ist. */
  lpisPaths: ["lpis", "lpispd", "session", "kdcs-other", "favicon", "other", "n-a"],
  queryClasses: ["none", "oidc-only", "oidc-error", "oidc-plus-other", "other", "n-a"],
  /** Nur bei Hostklasse other, sonst `n-a`. */
  otherKinds: ["ms-login-subdomain", "ms-family", "none", "n-a"],
  loginOutcomes: ["session", "blocked-redirect", "closed-by-user", "idle-timeout"],
} as const;

const v = vocabulary;
const count = int(0, limits.count);
const small = int(0, limits.small);

const prefixShape = obj({
  length: int(1, limits.prefixLength),
  classes: arr(enumOf(v.charClasses), v.charClasses.length, true),
  separator: enumOf(v.separators),
  suffix: enumOf(v.suffixes),
  submitLabel: enumOf(v.labels),
});

const formStructure = obj({
  placement: enumOf(v.placements),
  prefix: obj({ source: enumOf(v.prefixSources), class: enumOf(v.prefixClasses), other: optional(prefixShape) }),
  numberMatch: enumOf(v.numberMatches),
  method: enumOf(v.methods),
  actionRoute: enumOf(v.routes),
  submits: small,
  hiddenInputs: small,
  seedInput: bool,
});

const submitStructure = obj({
  tag: enumOf(v.submitTags),
  type: enumOf(v.submitTypes),
  label: enumOf(v.labels),
  labelSource: enumOf(v.labelSources),
  labelMatch: enumOf(v.labelMatches),
  ariaLabel: enumOf(v.ariaLabels),
  ariaLabelMatch: enumOf(v.labelMatches),
  onclick: bool,
  disabled: bool,
  inForm: bool,
  formPrefix: enumOf(v.prefixClasses),
});

const rowStructure = obj({
  index: int(1, limits.count),
  kind: enumOf(v.rowKinds),
  lvId: obj({ anchor: bool, shape: enumOf(v.lvShapes), references: small, places: arr(enumOf(v.lvPlaces), v.lvPlaces.length, true) }),
  capacity: obj({
    cell: bool, entry: bool, entries: small, counterFormat: bool, waitlistCounter: bool,
    cellLabel: enumOf(v.cellLabels), extraContent: bool,
  }),
  timestamp: obj({ present: bool, format: enumOf(v.timestampFormats) }),
  forms: arr(formStructure, limits.formsPerRow),
  formsTruncated: bool,
  submits: arr(submitStructure, limits.submitsPerRow),
  submitsTruncated: bool,
  linkAction: bool,
  /** V1 (D-102): skriptgesteuerte Bedienelemente der Zeile, ohne die schon in submits[] erfassten. */
  scriptedControls: obj({ onclick: small, roleButton: small, labels: arr(enumOf(v.labels), limits.scriptedLabels, true) }),
  actionCellTokens: arr(obj({ token: enumOf(v.actionTokens), element: enumOf(v.actionTokenElements) }), limits.actionCellTokens),
  actionCellTokensTruncated: bool,
});

export const structureSpec = obj({
  page: enumOf(v.pages),
  detected: enumOf(v.detected),
  counts: obj({
    tables: count, dataTables: count, rows: count, courseRows: count, forms: count,
    submitElements: count, links: count, scripts: count, iframes: count,
  }),
  linksTo: obj({ course: count, exam: count, numberEntry: count }),
  headers: arr(enumOf(v.headers), v.headers.length, true),
  otherHeaders: count,
  metaRefresh: bool,
  busyIndicator: bool,
  alerts: arr(enumOf(v.alerts), limits.alerts),
  alertsTruncated: bool,
  rows: arr(rowStructure, limits.rows),
  rowsTruncated: bool,
  outsideForms: arr(formStructure, limits.outsideForms),
  outsideFormsTruncated: bool,
});

const probeObservation = obj({
  result: enumOf(v.probeResults),
  minutesSinceLogin: int(0, limits.probeMinutes),
  durationS: int(0, limits.probeDurationS),
  sessionPathChanged: bool,
});

/**
 * OR-ERK1 §4: eine Kombination gesperrter Anfragen. `lpisPath`/`query` sind genau bei hostClass lpis nicht `n-a`,
 * `otherKind` genau bei hostClass other (geprüft in `parseExport`). Nie Host, Pfad, Query oder Werte.
 */
const blockedRequest = obj({
  hostClass: enumOf(v.hostClasses),
  resource: enumOf(v.blockedResources),
  method: enumOf(v.blockedMethods),
  lpisPath: enumOf(v.lpisPaths),
  query: enumOf(v.queryClasses),
  otherKind: enumOf(v.otherKinds),
  count: int(1, limits.count),
});

export const exportSpec = obj({
  schemaVersion: literal(4),
  pages: arr(obj({ page: enumOf(v.pages), result: enumOf(v.pageResults) }), limits.pages),
  structures: arr(structureSpec, limits.structures),
  rejectedStructures: small,
  probes: obj({ restart: optional(probeObservation), silent: optional(probeObservation), idle: optional(probeObservation) }),
  network: arr(obj({ hostClass: enumOf(v.hostClasses), allowed: bool, count: int(0, limits.count) }), v.hostClasses.length * 2),
  /** `trail`: Hauptschritte, die ersten 4 und die letzten 12; `truncated`, wenn dazwischen Schritte fehlen. */
  login: obj({
    steps: count,
    trail: arr(obj({ hostClass: enumOf(v.hostClasses), allowed: bool }), limits.trailHead + limits.trailTail),
    truncated: bool,
    outcome: optional(enumOf(v.loginOutcomes)),
  }),
  blocked: arr(blockedRequest, limits.blocked),
  blockedTruncated: bool,
});

export type Vocabulary = typeof vocabulary;
export type Limits = typeof limits;
export type PageStructure = Infer<typeof structureSpec>;
export type RowStructure = PageStructure["rows"][number];
export type FormStructure = PageStructure["outsideForms"][number];
export type SubmitStructure = RowStructure["submits"][number];
export type HostClass = Vocabulary["hostClasses"][number];
export type PrefixClass = Vocabulary["prefixClasses"][number];
export type LabelClass = Vocabulary["labels"][number];
export type ExplorationExportV4 = Infer<typeof exportSpec>;
/** Name aus v3 beibehalten, damit Aufrufer nicht doppelt geführt werden; gilt jetzt für v4. */
export type ExplorationExportV3 = ExplorationExportV4;
export type BlockedRequest = Infer<typeof blockedRequest>;
export type ProbeObservationV3 = Infer<typeof probeObservation>;

export const emptyExport: ExplorationExportV3 = {
  schemaVersion: 4, pages: [], structures: [], rejectedStructures: 0, probes: {}, network: [],
  login: { steps: 0, trail: [], truncated: false }, blocked: [], blockedTruncated: false,
};

// ---------- Validator (A2) ----------

/** Diese Schlüssel sind immer ein Fehler, auch wenn sie als eigene Eigenschaft vorliegen. */
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);

export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly path: string };

class SchemaViolation extends Error {
  constructor(readonly path: string) {
    super(`Erkundungsschema verletzt bei ${path}`);
  }
}

/** Plain object aus beliebigem Realm (Isolated World, vm-Kontext), kein Array, keine Klasse. */
function plainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.prototype.toString.call(value) !== "[object Object]") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** Wert einer eigenen Dateneigenschaft; Getter und geerbte Werte zählen nicht. */
function ownData(value: object, key: string, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) throw new SchemaViolation(path);
  return descriptor.value;
}

function check(spec: Spec, value: unknown, path: string): unknown {
  switch (spec.kind) {
    case "enum":
      if (typeof value !== "string" || !spec.values.includes(value)) throw new SchemaViolation(path);
      return value;
    case "int":
      if (typeof value !== "number" || !Number.isInteger(value) || value < spec.min || value > spec.max || value % spec.step !== 0) {
        throw new SchemaViolation(path);
      }
      return value;
    case "bool":
      if (typeof value !== "boolean") throw new SchemaViolation(path);
      return value;
    case "literal":
      if (value !== spec.value) throw new SchemaViolation(path);
      return value;
    case "array": {
      if (!Array.isArray(value) || value.length > spec.max) throw new SchemaViolation(path);
      const keys = Reflect.ownKeys(value);
      if (keys.length !== value.length + 1) throw new SchemaViolation(path);
      const items = Array.from({ length: value.length }, (_, index) => check(spec.item, ownData(value, String(index), `${path}[${index}]`), `${path}[${index}]`));
      if (spec.unique && new Set(items).size !== items.length) throw new SchemaViolation(path);
      return items;
    }
    case "object": {
      if (!plainObject(value)) throw new SchemaViolation(path);
      const fields = spec.fields as Fields;
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string" || forbiddenKeys.has(key) || !Object.hasOwn(fields, key)) {
          throw new SchemaViolation(`${path}.${String(key)}`);
        }
      }
      const copy: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(fields)) {
        const present = Object.hasOwn(value, key);
        if (field.kind === "optional") {
          if (present) copy[key] = check(field.inner, ownData(value, key, `${path}.${key}`), `${path}.${key}`);
        } else {
          if (!present) throw new SchemaViolation(`${path}.${key}`);
          copy[key] = check(field, ownData(value, key, `${path}.${key}`), `${path}.${key}`);
        }
      }
      return copy;
    }
  }
}

function parse<S extends Spec>(spec: S, value: unknown): ParseResult<Infer<S>> {
  try {
    return { ok: true, value: check(spec, value, "$") as Infer<S> };
  } catch (error) {
    if (error instanceof SchemaViolation) return { ok: false, path: error.path };
    return { ok: false, path: "$" };
  }
}

/**
 * Nur für Tests (H2, PR-10): Mit der echten Spec deckt `hasOwn(fields, key)` die verbotenen Schlüssel schon ab. Damit
 * die eigene Prüfung `forbiddenKeys` getrennt belegt werden kann, braucht der Test eine Spec, die solche Felder erklärt.
 */
export const schemaTestAccess = { parse, obj, optional, bool } as const;

/** Prüft eine Seitenstruktur und liefert eine frische Kopie nur aus Spec-Feldern. */
export const parseStructure = (value: unknown): ParseResult<PageStructure> => parse(structureSpec, value);
/** OR-ERK1 §4: Zusatzfelder gesperrter Anfragen passen zur Hostklasse; sonst ist der Eintrag ungültig. */
function blockedConsistent(entry: BlockedRequest): boolean {
  const lpis = entry.hostClass === "lpis";
  const other = entry.hostClass === "other";
  return (entry.lpisPath !== "n-a") === lpis && (entry.query !== "n-a") === lpis && (entry.otherKind !== "n-a") === other;
}

/** Prüft den ganzen Export bzw. Zwischenstand; läuft vor jedem Schreiben (A2). */
export function parseExport(value: unknown): ParseResult<ExplorationExportV4> {
  const result = parse(exportSpec, value);
  if (!result.ok) return result;
  const index = result.value.blocked.findIndex((entry) => !blockedConsistent(entry));
  return index < 0 ? result : { ok: false, path: `$.blocked[${index}]` };
}

/** Sättigt eine Messgröße auf ihren Bereich und ihr Raster (A1, F7). */
export function saturate(value: number, min: number, max: number, step = 1): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value / step) * step));
}

// ---------- JSON Schema (für Tests und Doku) ----------

type JsonSchema = { readonly [key: string]: unknown };

export function toJsonSchema(spec: Spec = exportSpec): JsonSchema {
  switch (spec.kind) {
    case "enum":
      return { type: "string", enum: [...spec.values] };
    case "int":
      return { type: "integer", minimum: spec.min, maximum: spec.max, ...(spec.step !== 1 ? { multipleOf: spec.step } : {}) };
    case "bool":
      return { type: "boolean" };
    case "literal":
      return { const: spec.value };
    case "array":
      return { type: "array", items: toJsonSchema(spec.item), maxItems: spec.max, ...(spec.unique ? { uniqueItems: true } : {}) };
    case "object": {
      const entries = Object.entries(spec.fields as Fields);
      return {
        type: "object",
        additionalProperties: false,
        required: entries.filter(([, field]) => field.kind !== "optional").map(([key]) => key),
        properties: Object.fromEntries(entries.map(([key, field]) => [key, toJsonSchema(field.kind === "optional" ? field.inner : field)])),
      };
    }
  }
}

/** Alle Wörter, die ein gültiger Export enthalten kann (Schlüssel und Enum-Werte); Grundlage des Vokabeltests T2. */
export function schemaWords(spec: Spec = exportSpec, words = new Set<string>()): ReadonlySet<string> {
  if (spec.kind === "enum") for (const value of spec.values) words.add(value);
  if (spec.kind === "array") schemaWords(spec.item, words);
  if (spec.kind === "object") {
    for (const [key, field] of Object.entries(spec.fields as Fields)) {
      words.add(key);
      schemaWords(field.kind === "optional" ? field.inner : field, words);
    }
  }
  return words;
}
