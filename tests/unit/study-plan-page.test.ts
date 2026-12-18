import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { studyPlanPage } from "../../fakelpis/pages.js";
import { parseStudyPlanPage } from "../../src/core/lpis/study-plan-page.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { elements, parseHtml } from "../gemeinsam/html-tree.js";

const fixture = readFileSync(new URL("../fixtures/lpis/synthetisch/studienplan.html", import.meta.url), "utf8");
const parse = (html: string) => parseStudyPlanPage(parseHtml(html));
const layoutError = { ok: false, error: { code: "layout-unknown" } };
const linkError = { ok: false, error: { code: "link-mismatch" } };
const secondLink = 'title="Lehrveranstaltungsanmeldung" href="DLVO?SPP=900002"';

describe("Studienplan lesen (D-360)", () => {
  test("Fixture in Tabellenreihenfolge mit beiden Tiefen, ohne Prüfung, Versuche oder Klicks", () => {
    const doc = parseHtml(fixture);
    expect(parseStudyPlanPage(doc)).toEqual({
      ok: true,
      value: {
        study: "Teststudium", section: null,
        planPoints: [
          { sppId: "900001", type: "PI", name: "Test-Planpunkt", depth: 0, courseHref: "DLVO?SPP=900001" },
          { sppId: "900002", type: "VUE", name: "Test-Unterpunkt", depth: 1, courseHref: "DLVO?SPP=900002" },
        ],
      },
    });
    expect([...elements(doc)].some((element) => element.clicked)).toBe(false);
  });

  test.each(["ASPP", "demo_feld_23", "demo_feld_87"])("Übungs-LPIS mit Feldname %s", (fieldName) => {
    const points = [
      { sppId: "009001", type: "PI", name: "Test & Übung", groups: [] },
      { sppId: "900002", type: "LVP", name: "Demo <2>", groups: [] },
    ];
    expect(parse(studyPlanPage(points, fieldName))).toEqual({
      ok: true,
      value: {
        study: "Teststudium", section: null,
        planPoints: points.map(({ sppId, type, name }) => ({ sppId, type, name, depth: 0, courseHref: `DLVO?SPP=${sppId}` })),
      },
    });
  });

  test("statische Vorauswahl mit Abschnitt und wechselnden Leerzeichen", () => {
    const html = fixture.replace('title="Synthetischer Abschnitt Grundlagen"', "selected")
      .replace(" / Grundlagen", " /  Test\n  Grundlagen ");
    expect(parse(html)).toMatchObject({ ok: true, value: { study: "Teststudium", section: "Test Grundlagen" } });
  });

  test("aktuelle DOM-Auswahl hat Vorrang vor der Vorauswahl, auch bei aufgehobener Auswahl", () => {
    const select = Object.assign(el("select", {}, [
      el("option", { selected: "" }, [text("Demo")]),
      el("option", {}, [text("Demo / Abschnitt")]),
    ]), { selectedIndex: 1 });
    const table = [...elements(parseHtml(fixture))].find((element) => element.localName === "table");
    if (!table) throw new Error("Tabelle fehlt in der Fixture");
    const doc = root(el("form", { name: "ea_stupl" }, [select]), table);
    expect(parseStudyPlanPage(doc)).toMatchObject({ ok: true, value: { study: "Demo", section: "Abschnitt" } });
    select.selectedIndex = -1;
    expect(parseStudyPlanPage(doc)).toEqual(layoutError);
  });

  test("doppelte ID trotz zueinander passender Zeilenanker und Links", () => {
    expect(parse(fixture.replaceAll("900002", "900001"))).toEqual({ ok: false, error: { code: "duplicate-id" } });
  });

  test("der übertragene Leser ignoriert zusätzliche Aktionslinks außerhalb des Zeilenkopfs", () => {
    const doc = parseHtml(fixture.replace("<td></td>", `<td class="action"><a ${secondLink}>Aktion</a></td>`));
    const read = Function("document", `return (${parseStudyPlanPage.toString()})(document);`);
    expect(read(doc)).toEqual(parse(fixture));
  });

  test.each(["DLVO?ASPP=12;SPP=900002", "DLVO?SPP=900002&ASPP=12"])("relative Ansicht %s", (href) => {
    const result = parse(fixture.replace("DLVO?SPP=900002", href));
    expect(result.ok && result.value.planPoints[1].courseHref).toBe(href);
  });

  test.each([
    "DLVO?SPP=900001", "DLVO?ASPP=900002", "DLVO?SPP=900002&SPP=900002",
    "https://example.invalid/DLVO?SPP=900002", "//example.invalid/DLVO?SPP=900002",
    "/DLVO?SPP=900002", "../DLVO?SPP=900002", "javascript:void(0)",
    "GP?SPP=900002", "WLDEL?SPP=900002", "DLVO?SPP=900002;action=anmelden",
    "DLVO?SPP=900002&%41CTION=WLDEL", "DLVO?SPP=900002#aktion", "DLVO?SPP=900002&LV=9010",
  ])("kein Teilplan bei unzulässigem oder widersprüchlichem zweitem Ziel %s", (href) => {
    expect(parse(fixture.replace("DLVO?SPP=900002", href))).toEqual(linkError);
  });

  test.each([
    ["nur Prüfungslink", ""],
    ["falscher Titel", '<a href="DLVO?SPP=900002">Prüfung</a>'],
    ["zwei LV-Links", `<a ${secondLink}>A</a><a ${secondLink}>B</a>`],
    ["Klickaktion", `<a ${secondLink} onclick="return false">Aktion</a>`],
    ["Schaltfläche", `<a ${secondLink} role="button">Aktion</a>`],
    ["Download", `<a ${secondLink} download>Aktion</a>`],
    ["Formularlink", `<form><a ${secondLink}>Aktion</a></form>`],
  ])("%s ergibt keine eindeutige LV-Ansicht", (_name, replacement) => {
    expect(parse(fixture.replace(`<a ${secondLink}>VUE 9010 Lehrteam Demo</a>`, replacement))).toEqual(linkError);
  });

  test.each([
    ["leere Seite", ""],
    ["leere Tabelle", studyPlanPage([], "demo")],
    ["fremdes Formular", fixture.replaceAll("ea_stupl", "anderes")],
    ["zweite Auswahl", fixture.replace("</select>", "</select><select></select>")],
    ["unbekannte Tabelle", fixture.replace("b3k-data", "anders")],
    ["zweite Tabelle", fixture + '<table class="b3k-data"></table>'],
    ["Tabelle in einem Formular", fixture.replace("<table", "<form><table").replace("</table>", "</table></form>")],
    ["Zeile außerhalb des Tabellenkörpers", fixture.replace("</table>", "<tr><td>?</td></tr></table>")],
    ["Aktionszelle", fixture.replace('style="padding-left: 16px"', 'class="action" style="padding-left: 16px"')],
    ["fehlender Anker", fixture.replace('id="S900002"', "")],
    ["ungültige ID", fixture.replace("S900002", "S900002x")],
    ["leerer Name", fixture.replace("Test-Unterpunkt", "  ")],
    ["fehlender Typ", fixture.replace("<span>VUE</span>", "")],
    ["fehlende Tiefe", fixture.replace("padding-left: 16px", "")],
    ["unklare Tiefe", fixture.replace("16px", "17px")],
    ["zusätzliche unbekannte Zeile", fixture.replace("</tbody>", "<tr><td>?</td></tr></tbody>")],
  ])("%s → unbekanntes Layout ohne Teilergebnis", (_name, html) => {
    expect(parse(html)).toEqual(layoutError);
  });
});
