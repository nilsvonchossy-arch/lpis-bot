import { readdirSync, readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { courseMarkup, busyPage, studyPlanPage, type CourseRow } from "../../fakelpis/pages.js";
import { createStructureCollector, structureScript, type CollectedPage } from "../../src/core/lpis/exploration-structure.js";
import type { InspectElement, InspectNode } from "../../src/core/lpis/exploration-projection.js";
import {
  limits, parseStructure, schemaWords, vocabulary, type PageStructure, type RowStructure,
} from "../../src/shared/exploration-schema.js";

/**
 * LB-33 (D-093): Collector und geschlossenes Schema an Fixtures, Fake-Seiten und den Proben aus PR-06/PR-07.
 * T3 Nulltreffer, T4 PR-07-Regression, T5 Nutzwert, T9 Eigenschaftstest. Die Knoten baut ein kleiner HTML-Leser
 * (wie fixture.py aus PR-07); der echte Browser-Parser läuft in tests/e2e/exploration-dom.spec.ts (T6).
 */

// ---------- kleiner HTML-Leser für Testknoten ----------
const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const rawTags = new Set(["script", "style", "textarea", "title"]);
const decode = (value: string) => value
  .replace(/&#x([\da-f]+);/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&amp;/g, "&");

interface TestElement extends InspectElement { readonly childNodes: InspectNode[] }

function element(localName: string, attributes: Record<string, string> = {}, children: (InspectNode | string)[] = []): TestElement {
  const childNodes = children.map((child) => typeof child === "string" ? text(child) : child);
  return {
    nodeType: 1,
    localName,
    childNodes,
    get textContent() { return childNodes.map((child) => child.textContent ?? "").join(""); },
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttributeNames: () => Object.keys(attributes),
    getAttribute: (name) => Object.hasOwn(attributes, name) ? attributes[name] : null,
    hasAttribute: (name) => Object.hasOwn(attributes, name),
  };
}
const text = (value: string): InspectNode => ({ nodeType: 3, textContent: value, childNodes: [] });
const fragmentOf = (childNodes: InspectNode[]): InspectNode => ({ nodeType: 11, textContent: null, childNodes });

function parseHtml(html: string): InspectNode {
  const root: InspectNode[] = [];
  const stack: { name: string; children: InspectNode[] }[] = [{ name: "", children: root }];
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|[^<]+|</gi;
  let match: RegExpExecArray | null;
  while ((match = token.exec(html))) {
    const [raw, close, open, attributeText] = match;
    const top = stack[stack.length - 1];
    if (raw.startsWith("<!")) continue;
    if (close) {
      const name = close.toLowerCase();
      const index = stack.map((entry) => entry.name).lastIndexOf(name);
      if (index > 0) stack.length = index;
      continue;
    }
    if (open) {
      const name = open.toLowerCase();
      const attributes: Record<string, string> = {};
      for (const [, key, d, s, u] of (attributeText ?? "").matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        if (!Object.hasOwn(attributes, key.toLowerCase())) attributes[key.toLowerCase()] = decode(d ?? s ?? u ?? "");
      }
      if (name === "html" || name === "head" || name === "body") continue;
      const node = element(name, attributes);
      top.children.push(node);
      if (rawTags.has(name)) {
        const end = html.toLowerCase().indexOf(`</${name}`, token.lastIndex);
        const content = html.slice(token.lastIndex, end < 0 ? html.length : end);
        if (content) node.childNodes.push(text(name === "textarea" || name === "title" ? decode(content) : content));
        token.lastIndex = end < 0 ? html.length : end;
      } else if (!voidTags.has(name)) {
        stack.push({ name, children: node.childNodes });
      }
      continue;
    }
    top.children.push(text(decode(raw)));
  }
  return fragmentOf(root);
}

// ---------- Hilfen ----------
const collector = () => createStructureCollector(vocabulary, limits);
function structureOf(fragment: InspectNode, page: PageStructure["page"] = "course"): { collected: CollectedPage; structure: PageStructure; json: string } {
  const collected = collector().collect(fragment);
  const parsed = parseStructure({ ...collected.structure, page, alerts: [], alertsTruncated: false });
  if (!parsed.ok) throw new Error(`Schema verletzt: ${parsed.path}`);
  return { collected, structure: parsed.value, json: JSON.stringify(parsed.value) };
}
const fromHtml = (html: string, page?: PageStructure["page"]) => structureOf(parseHtml(html), page);

/** T2 Vokabeltest: jeder Schlüssel und jeder String aus dem Schema, jede Zahl eine Ganzzahl mit höchstens 3 Stellen (D-105). */
const words = schemaWords();
function vocabularyViolations(value: unknown, path = "$"): string[] {
  if (typeof value === "string") return words.has(value) ? [] : [`${path}=${value}`];
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value <= 999 ? [] : [`${path}=${value}`];
  if (typeof value === "boolean") return [];
  if (Array.isArray(value)) return value.flatMap((item, index) => vocabularyViolations(item, `${path}[${index}]`));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => [
      ...(words.has(key) ? [] : [`${path}.${key} (Schlüssel)`]), ...vocabularyViolations(item, `${path}.${key}`),
    ]);
  }
  return [`${path}: ${typeof value}`];
}

/** Rohwerte einer Quelle: Texte, Attributwerte, Namen und Ziffernfolgen ab zwei Stellen. */
function rawValues(node: InspectNode, values = new Set<string>()): Set<string> {
  if (node.nodeType === 3) {
    const value = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (value) values.add(value);
    for (const part of value.split(/[\s/:;,.()]+/)) if (part.length >= 2) values.add(part);
  }
  if (node.nodeType === 1) {
    const current = node as InspectElement;
    values.add(current.localName);
    for (const name of current.getAttributeNames()) {
      values.add(name);
      const value = current.getAttribute(name) ?? "";
      if (value) values.add(value);
      for (const part of value.split(/[\s/?&;=#,.]+/)) if (part.length >= 2) values.add(part);
    }
  }
  for (const child of node.childNodes) rawValues(child, values);
  for (const value of [...values]) for (const [digits] of value.matchAll(/\d{2,}/g)) values.add(digits);
  return values;
}

/**
 * Zulässige Treffer in T3 (A4): Rohwerte, die zugleich Schema-Vokabular sind (z. B. `submit`, `post`, `LVA`).
 * Feste Liste; jede Erweiterung wird in der Rückgabe begründet. Kleine Zahlen sind keine Treffer, weil Zählungen
 * ohne Anführungszeichen im JSON stehen und die Suche nur ganze JSON-Strings vergleicht.
 */
const allowedHits = new Set<string>([
  // Tag- und Attributnamen, die zugleich Schema-Schlüssel oder Enum-Werte sind
  "a", "input", "class", "name", "type", "value", "href", "method", "disabled", "source",
  // LB-33-N1: Attributname `onclick` ist Schema-Schlüssel (V1), `button` (type/role) ist Enum-Wert von tag/type
  "onclick", "button",
  // Klassen- und Formularwerte, die das Schema als feste Wörter kennt
  "capacity", "timestamp", "post", "submit", "DLVO", "WLDEL",
  // Beschriftungen aus der Allowlist
  "anmelden", "abmelden", "eintragen", "austragen",
]);

function nullHits(json: string, values: Iterable<string>): string[] {
  const strings = new Set<string>();
  JSON.parse(json, function (this: unknown, key: string, value: unknown) {
    if (!Array.isArray(this)) strings.add(key);
    if (typeof value === "string") strings.add(value);
    return value;
  });
  // Treffer: ein Rohwert ist ein ganzer JSON-String, oder er steht ab 4 Zeichen irgendwo im JSON-Text, ohne Teil
  // eines Schema-Worts zu sein. Ausgenommen ist nur die feste Liste oben.
  return [...new Set(values)].filter((value) => !allowedHits.has(value) && (strings.has(value) ||
    (value.length >= 4 && json.includes(value) && ![...words].some((word) => word.includes(value)))));
}

const fixtureDir = new URL("../fixtures/lpis/synthetisch/", import.meta.url);
const fixtures = readdirSync(fixtureDir).filter((name) => name.endsWith(".html"))
  .map((name) => ({ name, html: readFileSync(new URL(name, fixtureDir), "utf8") }));
const spec = readFileSync(new URL("../e2e/exploration-dom.spec.ts", import.meta.url), "utf8");
const hostile = spec.split("const hostile = `")[1]?.split("`;")[0] ?? "";

const planPoint = { sppId: "900001", type: "PI", name: "Demo-Planpunkt Mira Fiktiv", groups: [] } as unknown as Parameters<typeof courseMarkup>[0];
const grant = (action: "anmelden" | "eintragen" | "abmelden" | "austragen", enabled = true) =>
  ({ seed: "DEMO-SEED-731", fieldName: "f_0demo", fieldValue: "DEMO-WERT-731", action, enabled });
const fakeRows: CourseRow[] = [
  { lv: "4711", free: 3, capacity: 25, waiting: null, form: grant("anmelden") },
  { lv: "4712", free: 0, capacity: 25, waiting: 4, form: grant("eintragen") },
  { lv: "4713", free: 0, capacity: 25, waiting: 4, position: 2, form: grant("austragen") },
  { lv: "4714", free: 9, capacity: 25, waiting: null, form: grant("abmelden") },
  { lv: "4715", free: 9, capacity: 25, waiting: null, form: grant("anmelden", false) },
  { lv: "4716", free: 9, capacity: 25, waiting: null, actionLink: true, form: grant("anmelden") },
];
const opening = Date.UTC(2026, 11, 3, 15, 30);
/** LB-33-N1 (D-102): V1 skriptgesteuerte Elemente, V2 fremde Formularnummer, N2 Beschriftung nur normalisiert. */
const n1Page = `<table class="b3k-data"><tbody>
  <tr><td class="ver_id"><a href="#LV4711">4711</a></td><td class="capacity"><div class="capacity_entry">3 / 25</div></td>
    <td class="action"><form name="LVA_4711" method="post" action="DLVO?SPP=900001"><input type="submit" value="anmelden"></form>
      <button type="button" onclick="geheim('MARKER-ONCLICK-4711')">Details Mira</button>
      <span role="button">anmelden</span><div onclick="MARKER-DIV()">Mira Fiktiv</div></td></tr>
  <tr><td class="ver_id"><a href="#LV4712">4712</a></td><td class="capacity"></td>
    <td class="action"><form name="LVA_4799" method="post"><input type="submit" value="  anmelden  " aria-label="ANMELDEN"></form></td></tr>
  <tr><td class="ver_id"><a href="#LV4713">4713</a></td><td class="capacity"></td>
    <td class="action"><form name="LVA_x"><button>Anmelden</button></form></td></tr>
</tbody></table><form name="WLDEL_4711"><button type="submit">abmelden</button></form>`;
const fakePages = [
  { name: "Fake ab", html: courseMarkup(planPoint, fakeRows, opening, false, false) },
  { name: "Fake bis", html: courseMarkup(planPoint, fakeRows, opening, true, false, "Sie stehen auf der Warteliste, Mira Fiktiv.", opening + 3_600_000) },
  { name: "Fake Plan", html: studyPlanPage([{ sppId: "900001", type: "PI", name: "Demo Planpunkt" }] as never, "studium_731") },
  { name: "Fake BUSY", html: busyPage(3) },
  { name: "N1 V1/V2/N2", html: n1Page },
];

// ---------- Proben aus PR-07 (P1, P3) und PR-06 ----------
const cap = (counter: string, cellAttributes: Record<string, string> = {}, entryAttributes: Record<string, string> = {}, extra: InspectNode[] = []) =>
  element("table", { class: "b3k-data" }, [element("tr", {}, [
    element("td", { class: "ver_id" }, [element("a", { href: "#LV763491" }, ["763491"])]),
    element("td", { class: "capacity", ...cellAttributes }, [element("div", { class: "capacity_entry", ...entryAttributes }, [counter]), ...extra]),
    element("td", { class: "action" }, [element("form", { name: "LVA_763491", action: "DLVO?LV=763491" }, [element("input", { type: "submit", value: "anmelden" })])]),
  ])]);
const pr07 = {
  exakt: cap("7 / 9"),
  tabs: cap("7\t/\t9"),
  ariaLabelAmTd: cap("7 / 9", { "aria-label": "Antrittsversuche" }),
  zweiterEintrag: cap("7\t/\t9", {}, {}, [element("div", { class: "capacity_entry" }, ["26 / 30"])]),
  zeitMitTab: element("table", { class: "b3k-data" }, [element("tr", {}, [
    element("td", { class: "ver_id" }, [element("a", { href: "#LV763491" }, ["763491"])]),
    element("td", { class: "action" }, [element("span", {}, ["ab\t03.12.2026 16:30"])]),
  ])]),
  skriptinhalt: element("div", {}, [element("script", {}, ["ab 03.12.2026 16:30"])]),
  fremdesFormular: element("form", { name: "WLDEL_763491" }, [element("button", { value: "abmelden" }, ["Abmelden"])]),
  alertFormular: element("div", { class: "b3k_alert_content" }, [
    element("form", { name: "WLDEL_763491", method: "post", action: "https://lv763491.wu.ac.at/kdcs/PRIVAT/SESSION/WLDEL?LV=763491" }, ["Mira Fiktiv"]),
  ]),
};
const pr07Markers = ["7 / 9", "26 / 30", "03.12.2026", "16:30", "763491", "Abmelden", "lv763491", "73-461", "Mira", "Fiktiv", "PRIVAT", "SESSION", "Antrittsversuche"];

describe("Collector und Schema (LB-33)", () => {
  test("T5 Nutzwert: Fake-LV-Seite mit LVA, WLADD, WLDEL, LVDEL, gesperrt und Link-Zeile (S31)", () => {
    const { structure, json } = fromHtml(fakePages[0].html);
    expect(structure.detected).toBe("course");
    expect(structure.rows).toHaveLength(6);
    const byIndex = (index: number) => structure.rows.find((row) => row.index === index) as RowStructure;
    expect(byIndex(1).forms[0].prefix).toEqual({ source: "name", class: "LVA" });
    expect(byIndex(1).submits[0]).toMatchObject({ tag: "input", type: "submit", label: "anmelden", labelSource: "value", disabled: false, formPrefix: "LVA" });
    expect(byIndex(2).forms[0].prefix.class).toBe("WLADD");
    expect(byIndex(2).submits[0].label).toBe("eintragen");
    expect(byIndex(2).capacity).toMatchObject({ cell: true, entry: true, counterFormat: true, waitlistCounter: true, extraContent: false });
    expect(byIndex(3).forms[0].prefix.class).toBe("WLDEL");
    expect(byIndex(3).submits[0].label).toBe("austragen");
    expect(byIndex(4).forms[0].prefix.class).toBe("LVDEL");
    expect(byIndex(5).submits[0].disabled).toBe(true);
    expect(byIndex(6).linkAction).toBe(true);
    expect(byIndex(1).timestamp).toEqual({ present: true, format: "ab-exact" });
    expect(byIndex(1).lvId).toMatchObject({ anchor: true, shape: "4d" });
    expect(byIndex(1).lvId.references).toBeGreaterThanOrEqual(3);
    expect(byIndex(1).lvId.places).toEqual(expect.arrayContaining(["anchor", "ver-id-text", "form-name"]));
    expect(byIndex(1).forms[0]).toMatchObject({ placement: "inside-row", method: "post", actionRoute: "DLVO", seedInput: true });
    expect(json).not.toMatch(/4711|DEMO-SEED|DEMO-WERT|Mira|Fiktiv|900001/);
  });

  test("T5 Nutzwert: bis-Zeitstempel (S24), Alert flüchtig, Plan, BUSY mit meta refresh", () => {
    const bis = fromHtml(fakePages[1].html);
    expect(bis.structure.rows[0].timestamp.format).toBe("bis-exact");
    expect(bis.collected.navigation.alertTexts).toEqual(["Sie stehen auf der Warteliste, Mira Fiktiv."]);
    expect(bis.json).not.toMatch(/Mira|Warteliste,/);
    const plan = fromHtml(fakePages[2].html, "plan");
    expect(plan.structure.detected).toBe("plan");
    expect(plan.structure.linksTo).toEqual({ course: 1, exam: 1, numberEntry: 0 });
    expect(plan.collected.navigation.links).toEqual([
      { page: "course", href: "DLVO?SPP=900001" }, { page: "exam", href: "GP?SPP=900001" },
    ]);
    const busy = fromHtml(fakePages[3].html);
    expect(busy.structure).toMatchObject({ busyIndicator: true, metaRefresh: true, detected: "unknown", rows: [] });
  });

  test("T5 Nutzwert: synthetische Fixtures (offen, gebucht, gesperrt, Studienplan)", () => {
    const offen = fromHtml(fixtures.find(({ name }) => name === "lv-offen.html")!.html);
    expect(offen.structure.rows.map((row) => row.forms[0]?.prefix.class ?? "none")).toEqual(["none", "WLADD"]);
    expect(offen.structure.rows[0]).toMatchObject({ linkAction: true, timestamp: { present: true, format: "bis-exact" } });
    const plan = fromHtml(fixtures.find(({ name }) => name === "studienplan.html")!.html, "plan");
    expect(plan.structure.detected).toBe("plan");
    expect(plan.collected.navigation.studyPlan).toBe(true);
  });

  test("LB-32: Form-Deskriptor für unbekannte Präfixe, nie das Präfix selbst", () => {
    const row = (name: string, label = "eintragen") => fromHtml(`<table class="b3k-data"><tr><td class="ver_id"><a href="#LV4711">4711</a></td>` +
      `<td class="capacity"></td><td class="action"><form name="${name}"><input type="submit" value="${label}"></form></td></tr></table>`);
    const unknown = row("XQZMB_4711");
    expect(unknown.structure.rows[0].forms[0].prefix).toEqual({
      source: "name", class: "other", other: { length: 5, classes: ["upper"], separator: "underscore", suffix: "digits", submitLabel: "eintragen" },
    });
    expect(unknown.json).not.toContain("XQZMB");
    const mixed = row("mÄrk3r_x", "Weiter");
    expect(mixed.structure.rows[0].forms[0].prefix.other).toEqual({
      length: 6, classes: ["lower", "digit", "nonAscii"], separator: "underscore", suffix: "other", submitLabel: "other",
    });
    expect(mixed.json).not.toMatch(/mÄrk3r|Weiter/);
    const long = row("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    expect(long.structure.rows[0].forms[0].prefix.other).toMatchObject({ length: 13, separator: "none", suffix: "none" });
    for (const known of ["LVA", "WLADD", "WLDEL", "LVDEL", "wladd"]) {
      expect(row(`${known}_4711`).structure.rows[0].forms[0].prefix).toEqual({ source: "name", class: known.toUpperCase() });
    }
  });

  test("LB-33-N1 T5: V1 scriptedControls und onclick, V2 numberMatch, N2 labelMatch/ariaLabelMatch", () => {
    const { structure, json } = fromHtml(n1Page);
    const [first, second, third] = structure.rows;
    // V1: button type=button onclick neben der Signatur steht in submits[] (mit onclick), span role=button und div onclick nicht.
    expect(first.submits.map((submit) => [submit.tag, submit.type, submit.label, submit.onclick])).toEqual([
      ["input", "submit", "anmelden", false], ["button", "button", "other", true],
    ]);
    expect(first.scriptedControls).toEqual({ onclick: 1, roleButton: 1, labels: ["anmelden", "other"] });
    expect(second.scriptedControls).toEqual({ onclick: 0, roleButton: 0, labels: [] });
    // V2: eigene Nummer, andere Nummer, keine Ziffern, Formular außerhalb einer Zeile.
    expect([first, second, third].map((row) => row.forms[0].numberMatch)).toEqual(["row-lv", "other-digits", "no-digits"]);
    expect(structure.outsideForms[0].numberMatch).toBe("no-row-lv");
    // N2: exakt, Leerraum, Großschreibung (Text und aria-label).
    expect(first.submits[0]).toMatchObject({ labelMatch: "exact", ariaLabelMatch: "none" });
    expect(second.submits[0]).toMatchObject({ label: "anmelden", labelMatch: "normalized", ariaLabel: "anmelden", ariaLabelMatch: "normalized" });
    expect(third.submits[0]).toMatchObject({ label: "anmelden", labelMatch: "normalized", labelSource: "text" });
    expect(first.submits[1].labelMatch).toBe("none");
    expect(json).not.toMatch(/MARKER|geheim|Mira|Details|4711|4799|4712/);
  });

  test.each([...Object.entries(pr07), ["n1Page", parseHtml(n1Page)] as const])("T4 PR-07-Probe %s: Schema gültig, kein Rohwert", (name, node) => {
    const { structure, json } = structureOf(fragmentOf([node]));
    expect(vocabularyViolations(structure)).toEqual([]);
    for (const marker of [...pr07Markers, "MARKER", "geheim", "4799"]) expect(json, `${name}: ${marker}`).not.toContain(marker);
  });

  test("T4 PR-07-Proben: die erwarteten Strukturbefunde", () => {
    const capacity = (node: InspectElement) => structureOf(fragmentOf([node])).structure.rows[0].capacity;
    expect(capacity(pr07.exakt)).toMatchObject({ counterFormat: true, cellLabel: "none" });
    expect(capacity(pr07.tabs)).toMatchObject({ counterFormat: false });
    expect(capacity(pr07.ariaLabelAmTd)).toMatchObject({ counterFormat: true, cellLabel: "other" });
    expect(capacity(pr07.zweiterEintrag)).toMatchObject({ entries: 2, counterFormat: false });
    expect(structureOf(fragmentOf([pr07.zeitMitTab])).structure.rows[0].timestamp).toEqual({ present: true, format: "ab-exact" });
    expect(structureOf(fragmentOf([pr07.skriptinhalt])).structure).toMatchObject({ counts: { scripts: 1 }, rows: [] });
    expect(structureOf(fragmentOf([pr07.fremdesFormular])).structure.outsideForms).toEqual([{
      placement: "outside", prefix: { source: "name", class: "WLDEL" }, numberMatch: "no-row-lv", method: "none", actionRoute: "none",
      submits: 1, hiddenInputs: 0, seedInput: false,
    }]);
    const alert = structureOf(fragmentOf([pr07.alertFormular]));
    expect(alert.structure.outsideForms[0]).toMatchObject({ prefix: { class: "WLDEL" }, actionRoute: "other", method: "post" });
    expect(alert.collected.navigation.alertTexts).toEqual(["Mira Fiktiv"]);
  });

  test("T4 PR-06: zusammengesetzte LV 73-461, SPP/LV-Kollision und Kapazität 19 / 25 bei ID 19", () => {
    const html = `<table class="b3k-data"><tr><td class="ver_id"><a href="#LV73461">73-461</a></td><td class="capacity">` +
      `<div class="capacity_entry">19 / 25</div></td><td class="action"><form name="LVA_73-461" action="DLVO?SPP=19&LV=19">` +
      `<button>anmelden</button></form><span class="timestamp">ab 03.12.2026 16:30</span></td></tr></table>`;
    const { structure, json } = fromHtml(html);
    expect(structure.rows[0].lvId.shape).toBe("other-digits");
    expect(json).not.toMatch(/73-461|73461|19 \/ 25|"19"|03\.12/);
  });

  test("T3 Nulltreffer: alle Rohwerte aus Fixtures, Fake-Seiten, hostile-Block und Proben fehlen im Export", () => {
    const sources = [
      ...fixtures.map(({ name, html }) => ({ name, node: parseHtml(html) })),
      ...fixtures.map(({ name, html }) => ({ name: `${name}+hostile`, node: parseHtml(html + hostile) })),
      ...fakePages.map(({ name, html }) => ({ name, node: parseHtml(html) })),
      ...Object.entries(pr07).map(([name, node]) => ({ name, node: fragmentOf([node]) })),
    ];
    expect(hostile.length).toBeGreaterThan(100);
    let checked = 0;
    for (const { name, node } of sources) {
      const values = rawValues(node);
      checked += values.size;
      const { json, structure } = structureOf(node);
      expect(vocabularyViolations(structure), name).toEqual([]);
      expect(nullHits(json, values), name).toEqual([]);
    }
    expect(checked).toBeGreaterThan(500);
  });

  test("Gegenprobe T3: ein Rohwert im Export wird gefunden", () => {
    const { structure } = fromHtml(fakePages[0].html);
    const leaked = JSON.stringify({ ...structure, leak: "DEMO-SEED-731" });
    expect(nullHits(leaked, rawValues(parseHtml(fakePages[0].html)))).toContain("DEMO-SEED-731");
    expect(vocabularyViolations(JSON.parse(leaked))).toEqual(["$.leak (Schlüssel)", "$.leak=DEMO-SEED-731"]);
  });

  test("A1: große Seiten werden gesättigt statt verworfen", () => {
    const row = (lv: number) => `<tr><td class="ver_id"><a href="#LV${lv}">${lv}</a></td><td class="capacity"></td>` +
      `<td class="action"><form name="LVA_${lv}"><input type="submit" value="anmelden"></form></td></tr>`;
    const html = `<table class="b3k-data">${Array.from({ length: 250 }, (_, index) => row(5000 + index)).join("")}</table>` +
      "<form></form>".repeat(30);
    const { structure } = fromHtml(html);
    expect(structure.rows).toHaveLength(limits.rows);
    expect(structure.rowsTruncated).toBe(true);
    expect(structure.counts).toMatchObject({ rows: limits.count, courseRows: limits.count, forms: limits.count });
    expect(structure.outsideForms).toHaveLength(limits.outsideForms);
    expect(structure.outsideFormsTruncated).toBe(true);
  });

  test("structureScript läuft im inerten Template und liefert dieselbe Struktur", () => {
    const html = fixtures.find(({ name }) => name === "lv-gesperrt.html")!.html;
    const template = { innerHTML: "", content: parseHtml(html) };
    const result = new Script(structureScript(html)).runInNewContext({ document: { createElement: () => template } }) as CollectedPage;
    expect(template.innerHTML).toBe(html);
    expect(JSON.parse(JSON.stringify(result.structure))).toEqual(JSON.parse(JSON.stringify(collector().collect(parseHtml(html)).structure)));
    expect(structureScript(html)).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|\.submit\s*\(|requestSubmit|window\.open|\blocation\s*=(?!=)|\.href\s*=(?!=)|\.click\s*\(/);
  });

  test("T9 Eigenschaftstest: 2.200 zufällige Tabellen mit Markern ergeben nur Schema-Vokabular", { timeout: 60_000 }, () => {
    let seed = 0x2103b055;
    const pick = (limit: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return seed % limit;
    };
    const markers = ["Mira Fiktiv", "h01234567", "demo@example.invalid", "/kdcs/PRIV/SESS/", "7 / 9", "ab 03.12.2026 16:30", "WLDEL_763491", "lv763491.wu.ac.at", "XQZMB_42"];
    const tags = ["div", "span", "td", "a", "button", "input", "form", "script", "x-mira", "th", "b"];
    const attributes = ["class", "id", "name", "value", "href", "title", "aria-label", "data-mira", "action", "type", "method"];
    const classes = ["ver_id", "capacity", "capacity_entry", "action", "timestamp", "b3k-data", "b3k_alert_content", "mira"];
    const build = (depth: number): InspectNode => {
      if (depth > 3 || pick(4) === 0) return text(markers[pick(markers.length)]);
      const attrs: Record<string, string> = {};
      for (let index = pick(3); index > 0; index--) {
        const name = attributes[pick(attributes.length)];
        attrs[name] = name === "class" ? classes[pick(classes.length)] : markers[pick(markers.length)];
      }
      return element(tags[pick(tags.length)], attrs, Array.from({ length: pick(4) }, () => build(depth + 1)));
    };
    for (let round = 0; round < 2_200; round++) {
      const rows = Array.from({ length: 1 + pick(3) }, () => element("tr", {}, [
        element("td", { class: "ver_id" }, [element("a", { href: "#LV763491" }, ["763491"])]),
        element("td", { class: "capacity" }, [build(1)]),
        element("td", { class: "action" }, [build(1), build(1)]),
      ]));
      const node = fragmentOf([element("table", { class: pick(2) ? "b3k-data" : "mira" }, rows), build(0)]);
      const { json, structure } = structureOf(node);
      expect(vocabularyViolations(structure)).toEqual([]);
      for (const marker of [...markers, "763491", "Mira", "XQZMB", "mira"]) {
        if (json.includes(marker)) throw new Error(`Runde ${round}: ${marker}`);
      }
    }
  });
});
