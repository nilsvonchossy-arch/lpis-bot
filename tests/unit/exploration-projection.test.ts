import { describe, expect, test } from "vitest";
import { createInspector, type InspectElement, type InspectNode } from "../../src/core/lpis/exploration-projection.js";
import { runReadOnlyTour } from "../../src/main/exploration-tour.js";

// Handgeschriebene Knoten mit der minimalen Sicht der Projektion (kein jsdom, D-024).
function el(localName: string, attributes: Record<string, string> = {}, children: InspectNode[] = []): InspectElement {
  return {
    nodeType: 1,
    localName,
    childNodes: children,
    get textContent() {
      return children.map((child) => child.textContent ?? "").join("");
    },
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => name in attributes,
  };
}
const text = (value: string): InspectNode => ({ nodeType: 3, textContent: value, childNodes: [] });
const comment = (value: string): InspectNode => ({ nodeType: 8, textContent: value, childNodes: [] });
const fragment = (...children: InspectNode[]): InspectNode => ({ nodeType: 11, textContent: null, childNodes: children });
const body = (html: string | null) => html?.replace(/^.*<body>/, "").replace(/<\/body><\/html>$/, "");
const inspect = (...children: InspectNode[]) => createInspector().inspectFragment(fragment(...children));

describe("Links", () => {
  test("ordnet LV-, Prüfungs- und Nummerneingabe-Links zu und ignoriert andere", () => {
    const result = inspect(
      el("a", { href: "DLVO?SPP=1", title: "Lehrveranstaltungsanmeldung" }, [text("LV")]),
      el("a", { href: "/kdcs/x/y/GP?SPP=2" }, [text("Prüfung")]),
      el("a", { href: "NE" }, [text(" Nummern eingeben ")]),
      el("a", { href: "NE2" }, [text("Nummerneingabe")]),
      el("a", { href: "Hilfe" }, [text("Hilfe")]),
      el("a", {}, [text("Nummerneingabe")]),
    );
    expect(result.links).toEqual([
      { page: "course", href: "DLVO?SPP=1" },
      { page: "exam", href: "/kdcs/x/y/GP?SPP=2" },
      { page: "number-entry", href: "NE" },
      { page: "number-entry", href: "NE2" },
    ]);
    expect(result.html).toBeNull();
  });

  test("überspringt Links in Formularen und Aktionszellen", () => {
    const course = { href: "DLVO?SPP=1", title: "Lehrveranstaltungsanmeldung" };
    const result = inspect(
      el("form", {}, [el("a", course)]),
      el("table", {}, [el("tr", {}, [el("td", { class: "action" }, [el("span", {}, [el("a", course)])])])]),
      el("td", {}, [el("a", course)]),
    );
    expect(result.links).toEqual([{ page: "course", href: "DLVO?SPP=1" }]);
  });
});

describe("Studienplan-Erkennung", () => {
  test.each([
    { form: true, table: true, expected: true },
    { form: true, table: false, expected: false },
    { form: false, table: true, expected: false },
  ])("Formular $form, Tabelle $table → $expected", ({ form, table, expected }) => {
    const children = [
      form ? el("form", { name: "ea_stupl" }) : el("form", { name: "anders" }),
      table ? el("table", { class: "b3k-data" }) : el("table", { class: "andere" }),
    ];
    expect(inspect(...children).studyPlan).toBe(expected);
  });
});

describe("Projektion", () => {
  test("F8-1: zählt Kopf- und Datenzellen zur Studienplanspalte", () => {
    const result = inspect(
      el("form", { name: "ea_stupl" }),
      el("table", { class: "b3k-data" }, [el("tr", {}, [
        el("th", {}, [text("PI")]),
        el("td", {}, [text("1 / 3")]),
        el("th", { title: "2" }, [text("2")]),
        el("td", {}, [text("2026")]),
      ])]),
    );
    expect(body(result.html)).toContain("<tr><th>PI</th><td>DEMO-ANGABE</td><th>DEMO-ANGABE</th><td>2026</td></tr>");
    expect(result.html).not.toMatch(/1 \/ 3|title="2"/);
  });

  test("F8-1: maskiert eine Zelle vollständig, wenn ihr colspan eine sensible Spalte berührt", () => {
    const result = inspect(
      el("form", { name: "ea_stupl" }),
      el("table", { class: "b3k-data" }, [el("tr", {}, [
        el("th", { colspan: "2", title: "1 / 3" }, [text("1 / 3")]),
        el("td", {}, [text("2")]),
        el("td", { colspan: "2" }, [text("2026")]),
      ])]),
    );
    expect(body(result.html)).toContain('<tr><th colspan="2">DEMO-ANGABE</th><td>DEMO-ANGABE</td><td colspan="2">2026</td></tr>');
  });

  test("F8-1: maskiert bei mehrdeutigem colspan die betroffene Zelle und ihre Nachfolger", () => {
    const result = inspect(
      el("form", { name: "ea_stupl" }),
      el("table", { class: "b3k-data" }, [el("tr", {}, [
        el("th", { colspan: "2x" }, [text("1 / 3")]),
        el("td", {}, [text("2")]),
        el("td", {}, [text("3")]),
        el("td", {}, [text("4")]),
      ])]),
    );
    expect(body(result.html)).toContain(
      "<tr><th>DEMO-ANGABE</th><td>DEMO-ANGABE</td><td>DEMO-ANGABE</td><td>DEMO-ANGABE</td></tr>",
    );
  });

  test("F8-2: eine verschachtelte Tabelle erbt die Maske und zählt ihre Spalten separat", () => {
    const nested = el("table", {}, [el("tr", {}, [
      el("th", {}, [text("PI")]),
      el("td", {}, [text("2 / 3")]),
      el("td", {}, [text("2")]),
    ])]);
    const result = inspect(
      el("form", { name: "ea_stupl" }),
      el("table", { class: "b3k-data" }, [el("tr", {}, [
        el("td", {}, [nested]),
        el("td", {}, [text("1 / 4")]),
        el("td", {}, [text("3")]),
        el("td", {}, [text("2026")]),
      ])]),
    );
    expect(body(result.html)).toContain(
      "<tr><td><table><tr><th>PI</th><td>DEMO-ANGABE</td><td>DEMO-ANGABE</td></tr></table></td>" +
      "<td>DEMO-ANGABE</td><td>DEMO-ANGABE</td><td>2026</td></tr>",
    );
    expect(result.html).not.toMatch(/2 \/ 3|1 \/ 4/);
  });

  test("maskiert Antritte und Note im Rundgang auch bei später erkanntem Studienplanformular", async () => {
    const plan = inspect(
      el("table", { class: "b3k-data" }, [el("tbody", {}, [el("tr", {}, [
        el("td", {}, [el("a", { id: "S900001" }), text("PI")]),
        text("\n"),
        el("td", { title: "1 / 2" }, [el("span", {}, [text("1")]), text(" / "), el("span", {}, [text("2")])]),
        el("td", { title: "2" }, [text("2")]),
        el("td"),
      ])])]),
      el("form", { name: "ea_stupl" }),
    );
    const tour = await runReadOnlyTour("https://lpis.wu.ac.at/kdcs/DEMO-INSTANZ/DEMO-SESSION/", [], {
      async request() { return { status: 200, html: "<!-- synthetischer Studienplan -->" }; },
      async inspect() { return plan; },
    });
    expect(tour.snapshots).toHaveLength(1);
    expect(body(tour.snapshots[0].html)).toContain(
      '<td><a id="S900001"></a>PI</td> <td>DEMO-ANGABE</td><td>DEMO-ANGABE</td><td></td>',
    );
    expect(tour.snapshots[0].html).not.toMatch(/1 \/ 2|>2<|title="2"/);
  });

  test("übernimmt nur oberste Fangelemente und verdoppelt verschachtelte nicht", () => {
    const result = inspect(
      el("div", {}, [el("table", { class: "b3k-data" }, [el("tr", {}, [el("td", {}, [
        el("div", { class: "b3k_alert_content" }, [text("Anmelden")]),
      ])])])]),
      el("p", { class: "b3k_alert_content" }, [text("Warteliste")]),
      el("script", { class: "b3k_alert_content" }, [text("alert(1)")]),
    );
    expect(body(result.html)).toBe(
      '<table class="b3k-data"><tr><td><div class="b3k_alert_content">Anmelden</div></td></tr></table>' +
      '<p class="b3k_alert_content">Warteliste</p>',
    );
    expect(result.html).toMatch(/^<!doctype html><html lang="de"><head><meta charset="utf-8"><\/head><body>/);
  });

  test("ersetzt Freitext und behält Beschriftungen, Zahlen, Semester und Fristen", () => {
    const cells = [
      "Beispiel Person", "Wirtschaftsrecht / Hauptstudium", "Anmelden", "12 / 30", "123456", "12345678",
      "WS 2026", "ab 01.09.2026 14:00", "  ", "abmelden",
    ].map((value) => el("td", {}, [text(value)]));
    expect(body(inspect(el("table", { class: "b3k-data" }, [el("tr", {}, cells)])).html)).toBe(
      '<table class="b3k-data"><tr>' +
      ["DEMO-TEXT", "DEMO-STUDIUM / DEMO-ABSCHNITT", "Anmelden", "12 / 30", "123456", "DEMO-TEXT",
        "WS 2026", "ab 01.09.2026 14:00", " ", "abmelden"].map((value) => `<td>${value}</td>`).join("") +
      "</tr></table>",
    );
  });

  test("filtert Attribute, Klassen, Links und Feldnamen", () => {
    const html = body(inspect(el("form", { name: "WLDEL_123456", class: "box geheim capacity_entry_x", action: "/x" }, [
      el("a", { id: "S123", href: "/kdcs/inst/sess/DLVO?ASPP=1;SPP=2", title: "Max Muster" }, [text("x")]),
      el("a", { id: "x9", href: "/kdcs/inst/sess/WLDEL?SPP=2" }, [text("y")]),
      el("span", { id: "S1" }),
      el("td", { style: "color: red; padding-left: 12px" }),
      el("td", { style: "padding: 999px" }),
      el("td", { style: "margin: 0" }),
      el("select", { name: "matrikel" }, [el("option", {}, [text("1")])]),
      el("input", { type: "hidden", name: "seed", value: "geheim" }),
      el("input", { type: "submit", name: "LVA_9001", value: "anmelden", disabled: "" }),
      el("input", { type: "button", value: "Max Muster" }),
      el("input", { type: "password", name: "pw", value: "geheim" }),
      el("input", {}),
      el("button", { onclick: "submit()" }, [text("eintragen")]),
      el("img", { src: "https://example.invalid/x.png" }),
      comment("Max Muster"),
    ])).html);
    expect(html).toBe(
      '<form class="box capacity_entry_x" name="WLDEL_123456">' +
      '<a title="DEMO-TEXT" id="S123" href="DLVO?ASPP=1;SPP=2">DEMO-TEXT</a>' +
      "<a>DEMO-TEXT</a>" +
      "<span></span>" +
      '<td style="padding-left: 12px;"></td><td style="padding-left: 999px;"></td><td></td>' +
      '<select name="demo_feld"><option>1</option></select>' +
      '<input name="seed" type="hidden">' +
      '<input name="LVA_9001" type="submit" value="anmelden" disabled="">' +
      '<input type="button" value="DEMO-TEXT">' +
      '<input name="demo_feld">' +
      '<input type="text">' +
      "<button>eintragen</button>" +
      "</form>",
    );
    expect(html).not.toMatch(/geheim|Muster|password|onclick|example\.invalid|kdcs/);
  });

  test("maskiert Sonderzeichen in Text und Attributen", () => {
    const html = body(inspect(el("div", { class: "b3k_alert_content", title: "S<1>" }, [text("<b>&\" ")])).html);
    expect(html).toBe('<div class="b3k_alert_content" title="DEMO-TEXT">DEMO-TEXT</div>');
    const labelled = body(inspect(el("div", { class: "b3k_alert_content" }, [text("12/3"), el("span", {}, [text("a<b")])])).html);
    expect(labelled).toBe('<div class="b3k_alert_content">12/3<span>DEMO-TEXT</span></div>');
  });

  test("übernimmt Zahlen-Titel und Beschriftungen unverändert", () => {
    const html = body(inspect(el("div", { class: "b3k_alert_content", title: "12 / 30" }, [text("PI")])).html);
    expect(html).toBe('<div class="b3k_alert_content" title="12 / 30">PI</div>');
  });
});
