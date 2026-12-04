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
  const maskedTable = '<table class="b3k-data"><tbody><tr><td>DEMO-ANGABE</td></tr></tbody></table>';
  const header = (...headings: string[]) => el("tr", {}, headings.map((heading) => el("th", {}, [text(heading)])));
  const projectPlan = (...children: InspectNode[]) => inspect(
    el("form", { name: "ea_stupl" }),
    el("table", { class: "b3k-data" }, children),
  );
  const plan = (...rows: InspectNode[]) => projectPlan(el("tbody", {}, rows));

  const spannedCells: { column: number; attributes: Record<string, string> }[] = [
    { column: 1, attributes: { rowspan: "2" } },
    { column: 1, attributes: { rowspan: "3" } },
    { column: 2, attributes: { rowspan: "2" } },
    { column: 3, attributes: { rowspan: "2" } },
    { column: 1, attributes: { colspan: "2" } },
    { column: 1, attributes: { rowspan: "2", colspan: "2" } },
    { column: 1, attributes: { rowspan: "0" } },
    { column: 2, attributes: { rowspan: "-1" } },
    { column: 3, attributes: { colspan: "2x" } },
  ];
  test.each(spannedCells)("maskiert bei Zellspannen in Spalte $column die ganze Tabelle ($attributes)", ({ column, attributes }) => {
    const row = ["9001", "2 / 3", "Angemeldet"].map((value, index) =>
      el("td", index + 1 === column ? attributes : {}, [text(value)]));
    const result = plan(
      header("LV-Nr.", "Plätze", "Status"),
      el("tr", {}, row),
      el("tr", {}, [el("td", {}, [text("7 / 9")]), el("td", {}, [text("2")])]),
      el("tr", {}, [el("td", {}, [text("9002")]), el("td", {}, [text("1 / 4")]), el("td", {}, [text("Warteliste")])]),
    );
    expect(body(result.html)).toBe('<form name="ea_stupl"></form>' + maskedTable);
  });

  test("maskiert Kopfzellenspannen auch bei passenden Überschriften und Werten", () => {
    const result = plan(
      el("tr", {}, [el("th", { colspan: "2" }, [text("LV-Nr.")]), el("th", {}, [text("Typ")])]),
      el("tr", {}, [el("td", {}, [text("9001")]), el("td", {}, [text("PI")])]),
    );
    expect(body(result.html)).toContain(maskedTable);
  });

  test("maskiert die ganze Plantabelle bei einer verschachtelten Tabelle", () => {
    const nested = el("table", {}, [el("tr", {}, [el("td", {}, [text("2 / 3")])])]);
    const result = plan(
      header("LV-Nr.", "Plätze", "Status"),
      el("tr", {}, [
        el("td", {}, [text("9001")]),
        el("td", {}, [nested]),
        el("td", {}, [text("Angemeldet")]),
      ]),
    );
    expect(body(result.html)).toContain(maskedTable);
  });

  test.each(["Unbekannt", "", "LV-Nr."])("maskiert die ganze Tabelle bei unklarer Überschrift %j", (heading) => {
    const result = plan(
      header("LV-Nr.", heading),
      el("tr", {}, [el("td", {}, [text("9001")]), el("td", {}, [text("7 / 9")])]),
    );
    expect(body(result.html)).toContain(maskedTable);
  });

  test("gibt nur passende Werte aus bekannten Spalten frei", () => {
    const row = (...values: string[]) => el("tr", {}, values.map((value) =>
      el("td", { title: "Testperson h98765432" }, [text(value)])));
    const result = plan(
      header("LV-NR.", "Typ", "Termin", "Plätze", "Status", "Titel", "Note"),
      row("9001", "PI", "Di 09:30", "19 / 25", "Angemeldet", "Beispiel Person", "2"),
      row("h01234567", "2", "Di 25:99", "2", "Testperson", "PI", "1"),
    );
    expect(body(result.html)).toContain(
      '<tr><td>9001</td><td>PI</td><td>Di 09:30</td><td>19 / 25</td><td>Angemeldet</td><td>DEMO-ANGABE</td><td>DEMO-ANGABE</td></tr>' +
      '<tr>' + '<td>DEMO-ANGABE</td>'.repeat(7) + '</tr>',
    );
    expect(result.html).not.toMatch(/Testperson|Beispiel Person|h01234567|h98765432|>2</);
  });

  test("exportiert in 2.200 generierten Plantabellen keine synthetischen Personenmarker", () => {
    let seed = 0x2103b055;
    const pick = (limit: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % limit;
    };
    const headings = ["LV-Nr.", "Typ", "Termin", "Plätze", "Status", "Note"];
    const safeValues = ["9001", "PI", "Di 09:30", "19 / 25", "Angemeldet", "2"];
    let qualified = 0;
    for (let trial = 0; trial < 2200; trial++) {
      const rowCount = 2 + pick(5);
      const width = 3 + pick(4);
      const shift = pick(headings.length);
      const columns = Array.from({ length: width }, (_, index) => (index + shift) % headings.length);
      const markers = [
        `Testperson ${trial} Muster`,
        `${trial % 2 ? "h" : ""}${9_000_000 + trial}`,
        `Note ${1 + pick(5)} Prüfmarker ${trial}`,
      ];
      const free = Array.from({ length: rowCount * width }, (_, index) => index);
      const placements = new Map(markers.map((marker) => [free.splice(pick(free.length), 1)[0], marker]));
      const kind = pick(8);
      const rows = Array.from({ length: rowCount }, (_, r) => el("tr", {}, columns.map((column, c) => {
        const marker = placements.get(r * width + c);
        const value = marker ?? (r === 0 ? headings[column] : safeValues[column]);
        const children = r === 1 && c === 0 && kind === 2
          ? [el("table", {}, [el("tr", {}, [el("td", {}, [text(value)])])])]
          : [el("span", {}, [text(value)])];
        const attributes: Record<string, string> = marker ? { title: marker } : {};
        if (r === 1 && c === 0 && kind === 0) {
          attributes.rowspan = String(2 + pick(2));
        }
        if (r === 0 && c === 0 && kind === 1) {
          attributes.colspan = "2";
        }
        return el(r === 0 ? "th" : "td", attributes, children);
      })));
      const [first, ...data] = rows;
      const tableBody = el("tbody", {}, data);
      const layouts = [
        [el("tbody", {}, rows)],
        [el("tbody", {}, rows)],
        [el("tbody", {}, rows)],
        [el("div", {}, rows)],
        [el("thead", {}, rows)],
        [el("tbody", {}, [first, el("div", {}, data)])],
        [el("thead", {}, [first]), tableBody],
        rows,
      ];
      const html = projectPlan(...layouts[kind]).html ?? "";
      expect(html).toContain('<table class="b3k-data">');
      if (html.includes("<thead>")) {
        qualified++;
      }
      for (const marker of markers) {
        expect(html, `Seed 0x2103b055, Tabelle ${trial}`).not.toContain(marker);
      }
    }
    expect(qualified).toBeGreaterThan(0);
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
    expect(body(tour.snapshots[0].html)).toContain(maskedTable);
    expect(tour.snapshots[0].html).not.toMatch(/1 \/ 2|>2<|title="2"|S900001/);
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
