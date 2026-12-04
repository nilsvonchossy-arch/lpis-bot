// Beleg LB-23 (nicht Teil der Suite, enthält Restrisiko-Proben). Lauf: nach tests/unit/ kopieren, Importpfad ../../src, npx vitest run <datei>.
import { describe, expect, test } from "vitest";
import { createInspector, type InspectElement, type InspectNode } from "../src/core/lpis/exploration-projection.js";

// LB-23 Gegenproben (worker-2, Regel 19) gegen D-055. Handknoten wie in exploration-projection.test.ts.
function el(localName: string, attributes: Record<string, string> = {}, children: InspectNode[] = []): InspectElement {
  return {
    nodeType: 1, localName, childNodes: children,
    get textContent() { return children.map((c) => c.textContent ?? "").join(""); },
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttribute: (n) => attributes[n] ?? null,
    hasAttribute: (n) => n in attributes,
  };
}
const t = (v: string): InspectNode => ({ nodeType: 3, textContent: v, childNodes: [] });
const frag = (...c: InspectNode[]): InspectNode => ({ nodeType: 11, textContent: null, childNodes: c });
const body = (h: string | null) => h?.replace(/^.*<body>/, "").replace(/<\/body><\/html>$/, "") ?? null;
const inspect = (...c: InspectNode[]) => createInspector().inspectFragment(frag(...c));
const th = (...h: string[]) => el("tr", {}, h.map((x) => el("th", {}, [t(x)])));
const tr = (...cells: (string | InspectElement)[]) => el("tr", {}, cells.map((c) => typeof c === "string" ? el("td", {}, [t(c)]) : c));
const planOf = (...sections: InspectNode[]) => body(inspect(el("form", { name: "ea_stupl" }), el("table", { class: "b3k-data" }, sections)).html);
const MASK = '<table class="b3k-data"><tbody><tr><td>DEMO-ANGABE</td></tr></tbody></table>';
const leaks = (html: string | null, ...markers: string[]) => markers.filter((m) => html?.includes(m));

describe("G1 rowspan in Spalte 1 (PR-03b „7 / 9“)", () => {
  test("rowspan=2 in Spalte 1 → ganze Tabelle maskiert, „7 / 9“ nicht sichtbar", () => {
    const html = planOf(el("tbody", {}, [
      th("Titel", "Antritte", "Plätze"),
      tr(el("td", { rowspan: "2" }, [t("Max Mustermann")]), "7 / 9", "3 / 25"),
      tr("7 / 9", "3 / 25"),
    ]));
    expect(html).toBe(`<form name="ea_stupl"></form>${MASK}`);
  });
  test("rowspan=1 (formal harmlos) → ebenfalls maskiert (konservativ)", () => {
    expect(planOf(el("tbody", {}, [th("Plätze"), tr(el("td", { rowspan: "1" }, [t("3 / 25")]))]))).toContain("DEMO-ANGABE</td></tr></tbody>");
  });
  test("verschobene Spalten ohne span (Zeile kürzer) → maskiert", () => {
    expect(planOf(el("tbody", {}, [th("Antritte", "Plätze"), tr("7 / 9")]))).toBe(`<form name="ea_stupl"></form>${MASK}`);
  });
  test("RESTRISIKO: lügende Überschrift – Antritte unter „Plätze“ mit passendem Format bleibt sichtbar", () => {
    expect(planOf(el("tbody", {}, [th("Plätze"), tr("7 / 9")]))).toContain("<td>7 / 9</td>");
  });
});

describe("G2 Marker in freigegebener Spalte mit falschem Format", () => {
  test.each([
    ["LV-Nr.", "h12345678"], ["LV-Nr.", "12345678"], ["Typ", "Max"], ["Termin", "Mo 10:00 Max"],
    ["Plätze", "Max Mustermann"], ["Plätze", "1234 / 5"], ["Status", "Angemeldet (Max)"], ["Plätze", "max@wu.ac.at"],
  ])("%s mit %j → DEMO-ANGABE", (heading, value) => {
    const html = planOf(el("thead", {}, [th(heading)]), el("tbody", {}, [tr(value)]));
    expect(leaks(html, value, "Max", "12345678", "@")).toEqual([]);
    expect(html).toContain("<td>DEMO-ANGABE</td>");
  });
  test("versteckter Marker im Zellinhalt (verschachteltes span) → Gesamttext passt nicht → maskiert", () => {
    const html = planOf(el("tbody", {}, [th("LV-Nr."), tr(el("td", {}, [el("span", { style: "display:none" }, [t("Max")]), t("9001")]))]));
    expect(leaks(html, "Max", "9001")).toEqual([]);
  });
});

describe("G3 Überschrift mit Zusatztext / Leerraum / Entity", () => {
  test.each([
    ["  LV-Nr.\n ", true], ["LV-Nr. ", true], [" Plätze", true], ["PLÄTZE", true],
    ["LV-Nr. *", false], ["Plätze (frei)", false], ["LV‑Nr.", false], ["Plätze", false], ["LV-Nr.​", false],
  ])("%j → freigegeben: %s", (heading, released) => {
    const value = heading.toLowerCase().includes("lv") ? "9001" : "3 / 25";
    const html = planOf(el("tbody", {}, [th(heading), tr(value)]));
    expect(html?.includes(`<td>${value}</td>`)).toBe(released);
  });
  test("Überschrift in verschachteltem Element (<th><a>Typ</a></th>) → freigegeben", () => {
    const html = planOf(el("tbody", {}, [el("tr", {}, [el("th", {}, [el("a", {}, [t("Typ")])])]), tr("PI")]));
    expect(html).toContain("<td>PI</td>");
  });
});

describe("G4/G5 th-Kopfzeile in tbody, Tabelle ohne thead", () => {
  test("th-Kopfzeile in tbody, ohne thead → freigegeben und als thead ausgegeben", () => {
    expect(planOf(el("tbody", {}, [th("LV-Nr.", "Typ"), tr("9001", "PI")])))
      .toContain("<thead><tr><th>LV-Nr.</th><th>Typ</th></tr></thead><tbody><tr><td>9001</td><td>PI</td></tr></tbody>");
  });
  test("tr direkt unter table (ohne tbody, ohne thead) → freigegeben", () => {
    expect(planOf(th("LV-Nr."), tr("9001"))).toContain("<td>9001</td>");
  });
  test("thead UND zweite th-Zeile in tbody → maskiert", () => {
    expect(planOf(el("thead", {}, [th("LV-Nr.")]), el("tbody", {}, [th("LV-Nr."), tr("9001")]))).toBe(`<form name="ea_stupl"></form>${MASK}`);
  });
  test("Zeilenkopf (th in Datenzeile) → maskiert", () => {
    expect(planOf(el("tbody", {}, [th("Typ", "LV-Nr."), el("tr", {}, [el("th", {}, [t("PI")]), el("td", {}, [t("9001")])])]))).toBe(`<form name="ea_stupl"></form>${MASK}`);
  });
  test("ohne jede th-Zeile (Form der synthetischen Fixture und vermutlich des echten Plans) → alles maskiert, auch S-Anker/Links/Einrückung", () => {
    const html = planOf(el("tbody", {}, [el("tr", {}, [
      el("td", { style: "padding-left: 16px" }, [el("a", { id: "S900001" }), el("span", {}, [t("PI")]),
        el("a", { title: "Lehrveranstaltungsanmeldung", href: "DLVO?SPP=900001" }, [t("PI 9001")])]),
      el("td", {}, [t("0 / 3")]),
    ])]));
    expect(html).toBe(`<form name="ea_stupl"></form>${MASK}`);
    expect(leaks(html, "S900001", "DLVO", "padding", "0 / 3")).toEqual([]);
  });
  test("caption/tfoot/colgroup → maskiert", () => {
    for (const extra of ["caption", "tfoot", "colgroup"]) {
      expect(planOf(el(extra), el("tbody", {}, [th("LV-Nr."), tr("9001")]))).toBe(`<form name="ea_stupl"></form>${MASK}`);
    }
  });
});

describe("G6 default-deny greift nur bei erkanntem Studienplan", () => {
  test("Plantabelle ohne ea_stupl-Formular (z. B. Formularname geändert) → generischer Pfad: Antritte „7 / 9“ und Note „2“ sichtbar", () => {
    const html = body(inspect(el("form", { name: "ea_stupl_neu" }), el("table", { class: "b3k-data" }, [el("tbody", {}, [
      tr("Max Mustermann", "7 / 9", "2"),
    ])])).html);
    expect(html).toContain("<td>7 / 9</td>");
    expect(html).toContain("<td>2</td>");
    expect(html).not.toContain("Max");
  });
  test("Prüfungsseite (GP) mit Antrittszahl und Note in eigenen Zellen → generisch sichtbar", () => {
    const html = body(inspect(el("table", { class: "b3k-data" }, [el("tbody", {}, [tr("Antrittsversuche", "3"), tr("Note", "4")])])).html);
    expect(leaks(html, "<td>3</td>", "<td>4</td>")).toEqual(["<td>3</td>", "<td>4</td>"]);
  });
  test("Alert-Text (S-05) wird im generischen Pfad zu DEMO-TEXT", () => {
    const html = body(inspect(el("div", { class: "b3k_alert_content" }, [t("Sie sind bereits angemeldet.")])).html);
    expect(html).toBe('<div class="b3k_alert_content">DEMO-TEXT</div>');
  });
});
