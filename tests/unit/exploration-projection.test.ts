import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, test } from "vitest";
import { beginProjectionExport, createInspector, endProjectionExport, type InspectElement, type InspectNode } from "../../src/core/lpis/exploration-projection.js";
import { runReadOnlyTour } from "../../src/main/exploration-tour.js";

// Handgeschriebene Knoten mit der minimalen Sicht der Projektion (kein jsdom, D-024).
function el(localName: string, attributes: Record<string, string> = {}, children: InspectNode[] = []): InspectElement {
  return {
    nodeType: 1,
    localName,
    childNodes: children,
    get textContent() {
      return children.filter((child) => child.nodeType !== 8).map((child) => child.textContent ?? "").join("");
    },
    classList: (attributes.class ?? "").split(/\s+/).filter(Boolean),
    getAttributeNames: () => Object.keys(attributes),
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => name in attributes,
  };
}
const text = (value: string): InspectNode => ({ nodeType: 3, textContent: value, childNodes: [] });
const comment = (value: string): InspectNode => ({ nodeType: 8, textContent: value, childNodes: [] });
const fragment = (...children: InspectNode[]): InspectNode => ({ nodeType: 11, textContent: null, childNodes: children });
const body = (html: string | null) => html?.replace(/^.*<body>/, "").replace(/<\/body><\/html>$/, "");
const inspect = (...children: InspectNode[]) => createInspector().inspectFragment(fragment(...children));

function inspectLvFixture(name: "lv-offen" | "lv-gesperrt" | "lv-gebucht") {
  // Der bereits im Lockfile vorhandene Parser liest nur die synthetischen Testdateien.
  const source = readFileSync(new URL(`../fixtures/lpis/synthetisch/${name}.html`, import.meta.url), "utf8");
  const document = new DOMParser({ errorHandler: (_level, message) => { throw new Error(message); } }).parseFromString(source, "text/html");
  function nodeFromFixture(node: Node): InspectNode {
    if (node.nodeType === 1) {
      const element = node as Element;
      const attributes = Object.fromEntries(Array.from(element.attributes, ({ name, value }) => [name, value]));
      return el(element.localName, attributes, Array.from(element.childNodes, nodeFromFixture));
    }
    return { nodeType: node.nodeType, textContent: node.textContent, childNodes: [] };
  }
  // Ein HTML-Fragment im Template enthält die Kinder von head/body ohne diese Dokumenthüllen.
  const head = document.getElementsByTagName("head").item(0);
  const body = document.getElementsByTagName("body").item(0);
  if (!head || !body) throw new Error(`Unvollständige LV-Fixture ${name}`);
  return inspect(...Array.from(head.childNodes, nodeFromFixture), ...Array.from(body.childNodes, nodeFromFixture));
}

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
    expect(result.html).toContain('<a href="⟨');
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
  const projectPlan = (...children: InspectNode[]) => inspect(
    el("form", { name: "ea_stupl" }),
    el("table", { class: "b3k-data" }, children),
  );
  const plan = (...rows: InspectNode[]) => projectPlan(el("tbody", {}, rows));

  test.each(["unbekannt", "umbenannter Plan", "GP"])("maskiert Namen, Antritte und Noten auf %s", (page) => {
    const form = page === "unbekannt" ? [] : [el("form", {
      name: "umbenannt", ...(page === "GP" && { action: "GP?SPP=9001" }),
    })];
    const result = inspect(...form, el("table", { class: "b3k-data", title: "Testperson" }, [
      el("tr", {}, [
        el("th", {}, [text("Antrittsversuche")]),
        el("td", { title: "7 / 9" }, [text("7 / 9")]),
        el("th", {}, [text("Note")]),
        el("td", {}, [text("2")]),
        el("td", { "data-demo": "h99887766" }, [text("Testperson")]),
      ]),
    ]));
    expect(result.studyPlan).toBe(false);
    expect(result.html).not.toMatch(/7 \/ 9|>2<|h99887766|Testperson/);
    expect(result.html).toContain('<td>⟨N:1-2⟩</td>');
    expect(result.html).toContain('data-attr1="⟨');
  });

  test("behält Tabellenraster und Zellen bei ursprünglichem rowspan-Befund", () => {
    const result = plan(
      el("tr", {}, [el("td", { rowspan: "2" }, [text("PI")]), el("td", {}, [text("3 / 5")])]),
      el("tr", {}, [el("td", {}, [text("7 / 9"), el("table", {}, [el("tr", {}, [el("td", {}, [text("2")])])])])]),
    );
    expect(result.html).toContain('<td rowspan="');
    expect(result.html?.match(/<tr>/g)).toHaveLength(3);
    expect(result.html?.match(/<td[ >]/g)).toHaveLength(4);
    expect(result.html).not.toMatch(/7 \/ 9|3 \/ 5|>2</);
  });

  test("entfernt Text- und Attributmarker aus 2.200 Plan-, LV-, GP- und unbekannten Tabellen", () => {
    let seed = 0x2103b055;
    const pick = (limit: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % limit;
    };
    const seen = new Set<string>();
    for (let trial = 0; trial < 2200; trial++) {
      const mode = ["plan", "course", "exam", "unknown"][trial % 4];
      const width = 3 + pick(4);
      const rowCount = 3 + pick(4);
      const markers = [
        `Testperson ${trial} Muster`,
        `${trial % 2 ? "h" : ""}${9_000_000 + trial}`,
        `Note ${1 + pick(5)} Prüfmarker ${trial}`,
        `fixture-${trial}@example.invalid`,
      ];
      const nameMarker = `mirafiktiv${trial}é`;
      const assign = () => {
        const free = Array.from({ length: rowCount * width }, (_, index) => index);
        return new Map(markers.map((marker) => [free.splice(pick(free.length), 1)[0], marker]));
      };
      const textMarkers = assign();
      const attributeMarkers = assign();
      const layout = pick(4);
      const headings = ["LV-Nr.", "Plätze", "Note", "Status", "Termin", "Typ"];
      const rows = Array.from({ length: rowCount }, (_, r) => el("tr", {}, headings.slice(0, width).map((heading, c) => {
        const index = r * width + c;
        const marker = attributeMarkers.get(index);
        const attributes: Record<string, string> = marker ? { title: marker, [`data-${nameMarker}`]: marker } : {};
        if (r > 0 && mode === "course" && c < 3) {
          attributes.class = ["ver_id", "capacity", "action"][c] + (marker ? ` ${marker}` : "");
        }
        if (r === 0 && layout === 0) {
          attributes.colspan = "2";
        } else if (r === 1 && layout === 1) {
          attributes.rowspan = "3";
        }
        const value = textMarkers.get(index) ?? (r === 0 ? heading : c === 1 ? "19 / 25" : "2");
        const content = r > 0 && mode === "course" && c === 1
          ? el("div", { class: "capacity_entry" }, [text(value)]) : el("span", {}, [text(value)]);
        const children = [layout === 2 && r === 2 && c === 0
          ? el("table", {}, [el("tr", {}, [el("td", {}, [content])])]) : content];
        if (r > 0 && mode === "course" && c === 0) children.push(el("a", { href: "#LV763491" }));
        if (r > 0 && mode === "course" && c === 2) children.push(el("form", {}, [el("input", { type: "submit" })]));
        if (marker) {
          children.push(el(`x-${nameMarker}`, { [`xlink:${nameMarker}`]: marker }));
          const encoded = encodeURIComponent(marker);
          const href = `/kdcs/${encoded}/${encoded}/DLVO?SPP=${encoded}&LV=9001&${encoded}=${encoded}#${encoded}`;
          children.push(el("a", { href, id: marker }));
          children.push(el("form", { action: href, name: marker, method: marker }, [
            el("input", { type: "hidden", name: marker, value: marker }),
            el("button", { name: marker, value: marker }),
          ]));
        }
        return el(r === 0 ? "th" : "td", attributes, children);
      })));

      const forms = mode === "plan" ? [el("form", { name: "ea_stupl" })]
        : mode === "exam" ? [el("form", { action: "GP?SPP=900001" })]
          : mode === "unknown" ? [el("form", { name: "umbenannter-plan" })] : [];
      const html = inspect(...forms, el("table", { class: "b3k-data" }, [el("tbody", {}, rows)])).html ?? "";
      expect(html).toContain('<table class="b3k-data">');
      expect(html.match(/<tr>/g)?.length).toBeGreaterThanOrEqual(rowCount);
      expect(html).not.toContain(nameMarker);
      for (const marker of markers) {
        expect(html, `Seed 0x2103b055, ${mode} ${trial}`).not.toContain(marker);
        expect(html).not.toContain(encodeURIComponent(marker));
      }
      expect(html).not.toMatch(/>2</);
      if (mode === "course" && html.includes(">19 / 25<")) {
        seen.add(mode);
      }
      if (mode === "plan" && html.includes("<span>Plätze</span>")) {
        seen.add(mode);
      }
      if (mode === "exam" && html.includes('action="GP?SPP=&lt;spp1:6d&gt;"')) {
        seen.add(mode);
      }
      if (mode === "unknown" && html.includes('name="⟨')) {
        seen.add(mode);
      }
    }
    expect(seen).toEqual(new Set(["plan", "course", "exam", "unknown"]));
  });

  test("maskiert Antritte und Note im Rundgang auch bei später erkanntem Studienplanformular", async () => {
    const projection = plan(el("tr", {}, [
      el("td", {}, [el("a", { id: "S900001" }), text("PI")]),
      el("td", { title: "1 / 2" }, [el("span", {}, [text("1")]), text(" / "), el("span", {}, [text("2")])]),
      el("td", { title: "2" }, [text("2")]),
    ]));
    const tour = await runReadOnlyTour("https://lpis.wu.ac.at/kdcs/DEMO-INSTANZ/DEMO-SESSION/", [], {
      async request() { return { status: 200, html: "<!-- synthetischer Studienplan -->" }; },
      async inspect() { return projection; },
    });
    expect(tour.snapshots).toHaveLength(1);
    expect(tour.snapshots[0].html.match(/<td[ >]/g)).toHaveLength(3);
    expect(tour.snapshots[0].html).not.toMatch(/1 \/ 2|>2<|title="2"/);
  });

  test("erhält die Verschachtelung und ersetzt unbekannte Tag- und Attributnamen stabil", () => {
    const result = inspect(el("div", { class: "b3k-data Testperson", "data-private": "Muster" }, [
      el("h1", {}, [text("Beispiel Person")]),
      el("strong", {}, [el("x-MIRAFIKTIV", { "data-mirafiktiv": "Muster", "xlink:Mirafiktiv": "Wert" }, [text("h12345678")]), el("br")]),
      el("ul", {}, [el("li", {}, [el("textarea", { name: "Privatfeld" }, [text("demo@example.invalid")])])]),
      el("x-mirafiktiv", { "DATA-MIRAFIKTIV": "Zwei", "xlink:mirafiktiv": "Drei" }),
      el("mïrafiktiv", { mïrafiktiv: "Vier", "data-lpis-tag": "Mirafiktiv" }),
      comment("Testperson"),
    ]));
    expect(body(result.html)).toMatch(/<h1>⟨[^⟩]+⟩<\/h1><strong><x-el1 data-attr2="⟨[^⟩]+⟩" attr3="⟨[^⟩]+⟩">⟨[^⟩]+⟩<\/x-el1><br><\/strong>/);
    expect(body(result.html)).toContain('<ul><li><textarea name="⟨');
    expect(body(result.html)).toContain('class="b3k-data ⟨');
    expect(body(result.html)).toContain('data-attr1="⟨');
    expect(body(result.html)).toMatch(/<x-el1 data-attr2="⟨[^⟩]+⟩" attr3="⟨[^⟩]+⟩"><\/x-el1><x-el2 attr4="⟨[^⟩]+⟩" data-attr5="⟨[^⟩]+⟩">/);
    expect(result.html).not.toMatch(/Person|Muster|h12345678|demo@example\.invalid|Privatfeld|m[iï]rafiktiv|xlink|data-lpis-tag/i);
  });

  test("behält neutrale Tag- und Attributnamen über Ansichten mit umgekehrter Reihenfolge", () => {
    const alpha = el("x-alpha", { "data-alpha": "Marker" });
    const beta = el("x-beta", { "data-beta": "Marker" });
    const isolated = createContext({ first: fragment(alpha, beta), second: fragment(beta, alpha) });
    const project = (key: string) => new Script(`(${createInspector.toString()})().inspectFragment(${key}).html`).runInContext(isolated) as string;
    new Script(beginProjectionExport).runInContext(isolated);
    const first = project("first");
    const second = project("second");
    new Script(endProjectionExport).runInContext(isolated);
    const alphaToken = '<x-el1 data-attr1="⟨';
    const betaToken = '<x-el2 data-attr2="⟨';
    expect(first.indexOf(alphaToken)).toBeGreaterThan(-1);
    expect(first.indexOf(betaToken)).toBeGreaterThan(first.indexOf(alphaToken));
    expect(second.indexOf(betaToken)).toBeGreaterThan(-1);
    expect(second.indexOf(alphaToken)).toBeGreaterThan(second.indexOf(betaToken));
    expect(first + second).not.toMatch(/alpha|beta|Marker/);
  });

  test("behält auf unbekannten Seiten nur feste Aktionsmerkmale und maskiert freie Werte", () => {
    const result = inspect(el("form", { class: "box", name: "WLDEL_9001", "data-note": "2" }, [
      el("input", { type: "hidden", name: "seed", value: "MusterSeed" }),
      el("input", { type: "password", name: "Muster", value: "Musterpasswort" }),
      el("input", { type: "submit", value: "abmelden", disabled: "Muster" }),
      el("button", { onclick: "submit()", name: "LVDEL_9001", value: "abmelden" }, [text("abmelden Mustertext")]),
      el("input", { type: "submit", name: "Vorname_WLDEL_9001", value: "Muster austragen" }),
    ]));
    expect(result.html).toContain('<form class="box" name="WLDEL_&lt;lv1:4d&gt;" data-attr1="⟨N:1-2⟩">');
    expect(result.html).toMatch(/<input type="hidden" name="⟨[^⟩]+⟩" value="⟨/);
    expect(result.html).toContain('<input type="submit" value="abmelden" disabled="">');
    expect(result.html).toMatch(/<button onclick="⟨[^⟩]+⟩" name="LVDEL_&lt;lv1:4d&gt;" value="abmelden">⟨/);
    expect(result.html).toMatch(/<input type="submit" name="⟨[^⟩]+⟩" value="⟨[^⟩]+⟩">/);
    expect(result.html).not.toMatch(/9001|seed|Vorname|Muster|austragen|>abmelden|submit\(\)/);
    expect(result.html).toContain("default-src 'none'; form-action 'none'; base-uri 'none'");
  });

  test.each(["LV", "Plan", "unbekannt"])("Fall 1 behält WLDEL und LVDEL auf %s vor der ID-Maske", (kind) => {
    const forms = ["WLDEL", "LVDEL"].map((prefix, index) => el("form", {
      name: `${prefix}_7634`, method: "post", action: "https://example.invalid/del", class: "b3k_alert_content",
    }, [el("input", { type: "submit", name: `${prefix}_7634`, value: index === 0 ? "austragen" : "abmelden" })]));
    const table = el("table", { class: "b3k-data" }, [el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV7634" }, [text("7634")])]),
      el("td", { class: "capacity" }), el("td", { class: "action" }, kind === "LV" ? forms : []),
    ])]);
    const nodes = kind === "LV" ? [table] : kind === "Plan" ? [el("form", { name: "ea_stupl" }), table, ...forms] : forms;
    const { html } = inspect(...nodes);
    expect(html).toMatch(/<form name="(?:WLDEL_&lt;lv\d+:4d&gt;|⟨[^⟩]+⟩)" method="[^"]+" action="⟨[^"]+" class="b3k_alert_content">/);
    for (const prefix of ["WLDEL", "LVDEL"]) {
      expect(html).toMatch(new RegExp(`<form name="${prefix}_&lt;lv\\d+:4d&gt;"`));
      expect(html).toMatch(new RegExp(`<input type="submit" name="${prefix}_&lt;lv\\d+:4d&gt;"`));
    }
    expect(html).not.toContain("7634");
  });

  test("projiziert dieselbe LV als Signaturklasse mit gemeinsamem Token über zwei Ansichten", () => {
    const marker = "Mira Fiktiv";
    const row = (...actions: InspectNode[]) => el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV7634" })]), el("td", { class: "capacity" }), el("td", { class: "action" }, actions),
    ]);
    const table = (...rows: InspectNode[]) => el("table", { class: "b3k-data" }, rows);
    const outside = el("form", { name: "LVA12_7634", id: "LVA_7634" }, [table(row(
      el("button", { type: "submit", name: "LVDEL_7634", value: "abmelden" }, [text("Abmelden")]),
      el("input", { type: "submit", id: "WLDEL_7634", value: "WLDEL_7634" }),
      el("input", { type: "hidden", name: "seed", value: "h87654321" }),
    ), row(el("input", { type: "submit", name: "LVA_7634", value: "eintragen" })))]);
    const inside = table(row(el("form", { name: "LVA_4825" }, [el("input", { type: "submit" })])), row(el("form", { name: "WLADD_7634" }, [
      el("input", { type: "submit", name: "7634", value: "Warteliste" }),
      el("button", { type: "button", id: marker, value: marker }, [text(marker)]),
    ])));
    const context = createContext({ first: fragment(outside), second: fragment(inside) });
    new Script(beginProjectionExport).runInContext(context);
    const project = (key: string) => new Script(`(${createInspector.toString()})().inspectFragment(${key}).html`).runInContext(context) as string;
    const first = project("first");
    const second = project("second");
    new Script(endProjectionExport).runInContext(context);
    const token = "&lt;lv1:4d&gt;";
    expect(first).toContain(`<form name="LVA_${token}" id="LVA_${token}"><table`);
    expect(first).toContain(`<button type="submit" name="LVDEL_${token}" value="abmelden">Abmelden</button>`);
    expect(first).toContain(`<input type="submit" id="WLDEL_${token}" value="WLDEL_${token}">`);
    expect(first.match(/<tr>.*?<\/tr>/g)?.map((line) => line.match(/type="submit"/g)?.length)).toEqual([2, 1]);
    expect(second).toContain('<td class="action"><form name="LVA_&lt;lv2:4d&gt;">');
    expect(second).toContain(`<td class="action"><form name="other_${token}"><input type="submit" name="other_${token}" value="Warteliste">`);
    expect((first + second).match(/&lt;lv1:4d&gt;/g)).toHaveLength(12);
    expect(first + second).not.toMatch(/7634|4825|h87654321|Mira Fiktiv|LVA12/);
  });

  test("normalisiert die Planüberschrift in NFC und maskiert Zahlenpaare auch unter Plätze", () => {
    const result = plan(
      el("tr", {}, [el("th", {}, [el("span", {}, [text("Pla\u0308tze")])]), el("th", {}, [text("Note")])]),
      el("tr", {}, [el("td", {}, [text("7 / 9")]), el("td", {}, [text("2")])]),
    );
    expect(result.html).toContain("<th><span>Plätze</span></th><th>Note</th>");
    expect(result.html).not.toMatch(/7 \/ 9|>2</);
  });

  test("erhält geprüfte Überschrift und Zeitstempel über Textknotengrenzen ohne Nachbartext freizugeben", () => {
    const result = inspect(el("table", { class: "b3k-data" }, [
      el("tr", {}, [el("th", {}, [text("LV-"), el("b", {}, [text("Nr.")])]), el("th", {}, [text("Plätze")]), el("th", {}, [text("Status")])]),
      el("tr", {}, [
        el("td", { class: "ver_id" }, [el("a", { href: "#LV7634" })]), el("td", { class: "capacity" }),
        el("td", { class: "action" }, [
          el("form", {}, [el("input", { type: "submit" })]),
          el("div", { class: "timestamp" }, [text("ab "), el("b", {}, [text("03.12.2026")]), text(" 16:30")]),
          el("span", {}, [text("Mira Fiktiv")]),
          el("div", { class: "timestamp" }, [text("Mira Fiktiv "), el("b", {}, [text("ab 01.01.2026 10:11")])]),
        ]),
      ]),
    ]));
    expect(result.html).toContain("<th>LV-<b>Nr.</b></th>");
    expect(result.html).toContain('<div class="timestamp">ab <b>03.12.2026</b> 16:30</div><span>⟨');
    expect(result.html).not.toMatch(/Mira Fiktiv|01\.01\.2026/);
  });

  test("exportiert Pfadmuster mit erlaubten Parametern, ohne Sitzungssegmente oder unbekannte Werte", () => {
    const href = "/kdcs/DEMO-INSTANZ/DEMO-SESSION/DLVO?SPP=900001&LV=9001&GP=h12345678&DemoPerson=Testmarker#privat";
    const result = plan(el("tr", {}, [el("td", { style: "padding-left: 16px; color: Testmarker" }, [
      el("a", { id: "S900001", title: "Lehrveranstaltungsanmeldung", href }, [text("900001")]),
    ])]));
    expect(result.html).toContain('style="padding-left: 16px;"');
    expect(result.html).toContain('id="S&lt;spp1:6d&gt;" title="Lehrveranstaltungsanmeldung"');
    expect(result.html).toContain('href="/kdcs/INSTANZ/SESSION/DLVO?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;&amp;GP=⟨');
    expect(result.html).toContain('&amp;k1=⟨');
    expect(result.html).not.toMatch(/DEMO-INSTANZ|DEMO-SESSION|Testmarker|DemoPerson|h12345678|privat|900001|9001/);
  });

  test("Objekt-IDs behalten ihre Ziffern- und Trennzeichenform bei erneuter Projektion", () => {
    const render = (number: string) => inspect(
      el("form", { action: `GP?SPP=814;GP=${number}&privat=marker&privat=anders` }),
      el("p", { id: `objekt-${number}` }, [text(number)]),
    ).html ?? "";
    const raw = render("73-461");
    expect(raw.match(/&lt;id1:2d-3d&gt;/g)).toHaveLength(3);
    expect(raw).toContain('?SPP=&lt;spp1:3d&gt;;GP=&lt;id1:2d-3d&gt;&amp;k1=⟨');
    expect(raw.match(/k1=/g)).toHaveLength(2);
    expect(raw).not.toMatch(/73-461|814|privat|marker|anders/);
    expect(render("<id1:2d-3d>")).toBe(raw);
  });

  test("LV-Nummern im Planlink behalten bei führender Null denselben Token-Stamm", () => {
    const result = projectPlan(el("tr", {}, [el("td", {}, [
      el("a", { title: "Lehrveranstaltungsanmeldung", href: "DLVO?SPP=873" }, [text("PI 0632 Mira Fiktiv")]),
      el("a", { href: "DLVO?SPP=873&LV=632" }),
    ])]));
    expect(result.html).toContain("&lt;lv1:4d&gt;");
    expect(result.html).toContain("LV=&lt;lv1:3d&gt;");
    expect(result.html).not.toMatch(/0632|632|873|Mira|Fiktiv/);
  });

  test("SPP, LV und GP mit derselben Rohnummer haben artgetrennte Tokens", () => {
    const { html } = inspect(el("table", { class: "b3k-data" }, [el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV7634" }, [text("7634")])]), el("td", { class: "capacity" }),
      el("td", { class: "action" }, [el("form", { name: "LVA_7634", action: "DLVO?SPP=7634&LV=7634&GP=7634" }, [el("input", { type: "submit" })])]),
    ])]));
    expect(html).toContain('href="#LV&lt;lv1:4d&gt;">&lt;lv1:4d&gt;</a>');
    expect(html).toContain('name="LVA_&lt;lv1:4d&gt;" action="DLVO?SPP=&lt;spp1:4d&gt;&amp;LV=&lt;lv1:4d&gt;&amp;GP=&lt;id1:4d&gt;"');
    expect(html).not.toContain("7634");
  });

  test("gibt Kapazität nur im passenden Tabellenkontext und exakte Zeitstempel auch auf GP frei", () => {
    const row = el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV9001" }, [text("9001")])]),
      el("td", { class: "capacity" }, [el("div", { class: "capacity_entry" }, [text("7 / 9")])]),
      el("td", { class: "action" }, [el("form", {}, [el("input", { type: "submit" })]), el("div", { class: "timestamp" }, [el("span", {}, [text("ab 03.12.2026 16:30")])])]),
    ]);
    const heading = (label: string) => el("tr", {}, ["LV-Nr.", label, "Status"].map((value) => el("th", {}, [text(value)])));
    const table = el("table", { class: "b3k-data" }, [heading("Plätze"), row]);
    expect(inspect(table).html).toContain('<div class="capacity_entry">7 / 9</div>');
    expect(inspect(table).html).toContain('<span>ab 03.12.2026 16:30</span>');
    const exam = inspect(el("form", { action: "GP?SPP=900001" }), table);
    expect(exam.html).toContain('action="GP?SPP=&lt;spp1:6d&gt;"');
    expect(exam.html).not.toContain("7 / 9");
    expect(exam.html).toContain('<span>ab 03.12.2026 16:30</span>');
    for (const label of ["Antrittsversuche", "Unbekannter Kopf", ""]) {
      const misleading = inspect(el("table", { class: "b3k-data" }, [heading(label), row]));
      expect(misleading.html).toContain('<div class="capacity_entry">⟨');
      expect(misleading.html).not.toContain("7 / 9");
    }
    expect(inspect(el("table", { class: "b3k-data" }, [row])).html).toContain('<div class="capacity_entry">7 / 9</div>');
  });

  test("leere LV-Zeile und leeres GP-Formular schalten fremde Bedienelemente nicht frei", () => {
    const hidden = () => el("input", { type: "hidden", name: "seed", value: "Mira Fiktiv" });
    const foreign = el("form", { name: "Geheim_763491" }, [hidden(), el("input", { type: "submit", value: "abmelden" })]);
    const course = (confirmed: boolean) => el("table", { class: "b3k-data" }, [el("tr", {}, [
      el("td", { class: "ver_id" }, confirmed ? [el("a", { href: "#LV763491" })] : []),
      el("td", { class: "capacity" }),
      el("td", { class: "action" }, confirmed ? [el("form", { name: "WLADD_763491" }, [hidden(), el("input", { type: "submit" })])] : []),
    ])]);
    for (const shape of [course(false), el("form", { action: "GP" })]) {
      const { html } = inspect(shape, foreign);
      expect(html).not.toMatch(/seed|Geheim|Mira|763491|other_/);
      expect(html).toContain('value="abmelden"');
    }
    const { html } = inspect(course(true), foreign);
    expect(html?.match(/name="seed"/g)).toHaveLength(1);
    expect(html?.match(/name="other_/g)).toHaveLength(1);
    expect(html).not.toMatch(/Geheim|Mira|763491/);
  });

  test("nichtnumerische Formular- und Buttonkennungen teilen stabile other-Tokens", () => {
    const render = (first: string, second: string) => inspect(el("table", { class: "b3k-data" }, [el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV763491" })]), el("td", { class: "capacity" }),
      el("td", { class: "action" }, [el("form", { id: first }, [
        el("button", { type: "submit", name: first }), el("button", { type: "submit", name: second }),
        el("input", { type: "submit", name: "WLDEL_Privat" }),
      ])]),
    ])])).html ?? "";
    const html = render("PrivatAlpha", "PrivatBravo");
    expect(html).toContain('id="other_&lt;id1&gt;"');
    expect(html).toContain('name="other_&lt;id1&gt;"');
    expect(html).toContain('name="other_&lt;id2&gt;"');
    expect(html).toContain('name="WLDEL_&lt;id3&gt;"');
    expect(html).not.toContain("Privat");
    expect(render("other_<id1>", "other_<id2>")).toBe(html);
  });

  test("LV-Anker und DLVO-Aktion allein geben den Antrittszähler einer kopflosen Tabelle nicht frei", () => {
    const render = (label: string | null) => inspect(el("table", { class: "b3k-data" }, [el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV763491" }, [text("763491")])]),
      el("td", { class: "capacity" }, [
        el("span", {}, [text("Antrittsversuche")]),
        el("div", { class: "capacity_entry", ...(label === null ? {} : { title: label }) }, [text("7 / 9")]),
      ]),
      el("td", { class: "action" }, [el("form", { action: "DLVO?LV=763491" }, [el("input", { type: "submit" })])]),
    ])])).html;
    expect(render(null)).not.toContain("7 / 9");
    expect(render("Antrittsversuche")).not.toContain("7 / 9");
    expect(render("Kapazität")).not.toContain("7 / 9");
  });
});

describe("D-080 Zeitstempel", () => {
  const timestamp = "bis 10.12.2026 12:00";
  test.each([
    ["Namenszusatz", el("div", { class: "timestamp" }, [text(`${timestamp} Max Muster`)])],
    ["Geschwistertext in timestamp", el("div", { class: "timestamp" }, [el("span", {}, [text(timestamp)]), text(" Max Muster")])],
    ["Geschwisterspan ohne timestamp", el("div", {}, [el("span", {}, [text(timestamp)]), el("span", {}, [text("Max Muster")])])],
    ["Datum ohne ab oder bis", el("div", { class: "timestamp" }, [text("10.12.2026 12:00")])],
  ] as const)("maskiert Zeitangaben bei %s", (_label, node) => {
    expect(inspect(node).html).not.toMatch(/10\.12\.2026|Max Muster/);
  });

  test("erhält ein eigenständiges, exakt formatiertes Element ohne timestamp-Klasse", () => {
    expect(inspect(el("span", {}, [text(timestamp)])).html).toContain(`<span>${timestamp}</span>`);
  });
});

describe("unveränderte LV-Fixtures nach der Browser-Spec", () => {
  test("offene LV mit Zeitstempel in der Link-Zeile, Formular und maskierten Werten", () => {
    const result = inspectLvFixture("lv-offen");
    expect(result.studyPlan).toBe(false);
    expect(result.links).toEqual([]);
    expect(result.html).toMatch(/<form name="other_&lt;lv\d+:4d&gt;"/);
    expect(result.html).toContain('<input type="hidden" name="seed" value="⟨');
    expect(result.html).toContain('<input type="submit" value="eintragen">');
    expect(result.html).toContain('<div class="capacity_entry">19 / 25</div>');
    expect(result.html).toContain('method="post" action="DLVO?SPP=&lt;spp1:6d&gt;"');
    expect(result.html).toContain('href="DLVO?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;"');
    expect(result.html).toContain('<span>bis 10.12.2026 12:00</span>');
    expect(result.html).not.toMatch(/DEMO-SEED|DEMO-WERT|Lehrteam|900001|9001|9002/);
  });

  test("gesperrte und gebuchte LVs erhalten Buttonzustand und Formularmerkmale", () => {
    const closed = inspectLvFixture("lv-gesperrt");
    expect(closed.html).toContain('<form name="LVA_&lt;lv1:4d&gt;" method="post" action="DLVO?SPP=&lt;spp1:6d&gt;">');
    expect(closed.html).toContain('<input type="submit" value="anmelden" disabled="">');
    expect(closed.html).toContain('<div class="capacity_entry">25 / 25</div>');
    expect(closed.html).toContain('<span>ab 03.12.2026 16:30</span>');
    const booked = inspectLvFixture("lv-gebucht");
    expect(booked.html).toContain('<td class="box active">');
    expect(booked.html).toMatch(/<form name="WLDEL_&lt;lv\d+:4d&gt;" method="post" action="DLVO\?SPP=&lt;spp1:6d&gt;">/);
    expect(booked.html).toContain('<input type="submit" value="austragen">');
  });
});

describe("D-080 Kapazität", () => {
  const counter = (value: string) => el("div", { class: "capacity_entry" }, [text(value)]);
  function capacityTable(contents: InspectNode[], heading?: string) {
    const header = heading === undefined ? [] : [el("tr", {}, [el("th", {}, [text(heading)])])];
    return el("table", {}, [...header, el("tr", {}, [el("td", { class: "capacity" }, contents)])]);
  }

  test.each([
    ["Antrittsversuche", [counter("19 / 25"), text("Antrittsversuche")], undefined],
    ["Spaltenkopf Note", [counter("19 / 25")], "Note"],
    ["Spaltenkopf Versuch", [counter("19 / 25")], "Versuch"],
    ["freier Zusatztext im Div", [counter("19 / 25 Max Muster")], undefined],
    ["Klasse capacity_entry_x", [el("div", { class: "capacity_entry_x" }, [text("19 / 25")])], undefined],
    ["verschachteltes Kind im Div", [el("div", { class: "capacity_entry" }, [el("span", {}, [text("19 / 25")])])], undefined],
    ["verschachtelter Zähler", [el("div", {}, [counter("19 / 25")])], undefined],
    ["Zähler ohne capacity_entry", [text("19 / 25")], undefined],
    ["nicht exakter Wartelistentitel", [counter("19 / 25"), el("div", { title: "Anzahl Warteliste zusätzlicher Text" }, [text("2")])], undefined],
    ["fremder Wartelisteninhalt", [counter("19 / 25"), el("div", { title: "Anzahl Warteliste" }, [text("2 Max Muster")])], undefined],
  ] as const)("maskiert die ganze Kapazitätszelle bei %s", (_label, contents, heading) => {
    const html = inspect(capacityTable([...contents, counter("26 / 30")], heading)).html;
    expect(html).toContain('<td class="capacity">');
    expect(html).not.toMatch(/19 \/ 25|26 \/ 30|Antrittsversuche|Max Muster/);
  });

  test("erhält normalisierte vierstellige Zähler und exakte Klassen", () => {
    const html = inspect(capacityTable([el("div", { class: "box capacity_entry" }, [text("1234\u00a0 /\t 5678")])], "Plätze")).html;
    expect(html).toContain('<div class="box capacity_entry">1234 / 5678</div>');
  });

  test.each([["lv-offen", "19 / 25"], ["lv-gesperrt", "25 / 25"]] as const)("gibt die Kapazität aus der unveränderten Fixture %s aus", (name, value) => {
    expect(inspectLvFixture(name).html).toContain(`<div class="capacity_entry">${value}</div>`);
  });
});

describe("Nützlichkeit der synthetischen Erkundungs-Fixtures", () => {
  test("Plan exportiert zwei Zeilen, vier Spalten, Einrückung, Anker und beide Linkmuster", () => {
    const rows = [900001, 900002].map((spp, index) => el("tr", {}, [
      el("td", { style: `padding-left: ${index * 16}px` }, [
        el("a", { id: `S${spp}` }),
        el("a", { title: "Lehrveranstaltungsanmeldung", href: `DLVO?SPP=${spp}&LV=900${index + 1}` }),
        el("a", { href: `GP?SPP=${spp}` }),
      ]),
      el("td", {}, [text("1 / 3")]),
      el("td", {}, [text("2")]),
      el("td"),
    ]));
    const result = inspect(el("form", { name: "ea_stupl" }), el("table", { class: "b3k-data" }, [el("tbody", {}, rows)]));
    expect(result.html?.match(/<tr>/g)).toHaveLength(2);
    expect(result.html?.match(/<td[ >]/g)).toHaveLength(8);
    for (const fragment of [
      'padding-left: 0px;', 'padding-left: 16px;', 'id="S&lt;spp1:6d&gt;"', 'id="S&lt;spp2:6d&gt;"',
      'href="DLVO?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;"', 'href="GP?SPP=&lt;spp2:6d&gt;"',
    ]) {
      expect(result.html).toContain(fragment);
    }
    expect(result.html).not.toMatch(/1 \/ 3|>2<|900001|900002|9001|9002/);
  });

  test("LV exportiert Aktion, Formularmerkmale, Box-Klassen und lesbare Öffnungsdaten", () => {
    const result = inspect(el("table", { class: "b3k-data" }, [el("tr", {}, [
      el("td", { class: "ver_id" }, [el("a", { href: "#LV9001" }, [text("9001")])]),
      el("td", { class: "box" }, [el("div", { class: "box possible" }, [text("Anmeldung")])]),
      el("td", { class: "capacity" }, [el("div", { class: "capacity_entry", title: "Plätze" }, [text("19 / 25")])]),
      el("td", { class: "action" }, [
        el("a", { href: "DLVO?SPP=900001&LV=9001" }),
        el("form", { name: "LVA_9001", action: "DLVO?SPP=900001", method: "post" }, [
          el("input", { type: "hidden", name: "seed", value: "FIKTIVER-SEED" }),
          el("button", { type: "submit", name: "LVA_9001", value: "anmelden", disabled: "" }),
        ]),
        el("div", { class: "timestamp" }, [el("span", {}, [text("ab 03.12.2026 16:30")])]),
      ]),
    ])]));
    for (const fragment of [
      'href="#LV&lt;lv1:4d&gt;">&lt;lv1:4d&gt;</a>', 'href="DLVO?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;"',
      '<form name="LVA_&lt;lv1:4d&gt;" action="DLVO?SPP=&lt;spp1:6d&gt;" method="post">',
      '<button type="submit" name="LVA_&lt;lv1:4d&gt;" value="anmelden" disabled="">',
      'name="seed" value="⟨', 'class="box possible"', 'class="capacity_entry" title="Plätze">19 / 25<',
      '<div class="timestamp"><span>ab 03.12.2026 16:30</span></div>',
    ]) {
      expect(result.html).toContain(fragment);
    }
    expect(result.html).not.toMatch(/FIKTIVER-SEED|900001|9001/);
  });

  test("Prüfung exportiert Tabellen- und Formularaufbau sowie das GP-Pfadmuster", () => {
    const result = inspect(
      el("form", { action: "GP?SPP=900002&LV=9002", method: "get" }, [
        el("input", { type: "text", name: "FiktiverName", value: "h12345678" }),
      ]),
      el("table", { class: "b3k-data" }, [el("tbody", {}, [
        el("tr", {}, [el("th", {}, [text("Antrittsversuche")]), el("th", {}, [text("Note")])]),
        el("tr", {}, [el("td", {}, [text("1 / 3")]), el("td", {}, [text("2")])]),
      ])]),
    );
    expect(result.html).toContain('<form action="GP?SPP=&lt;spp1:6d&gt;&amp;LV=&lt;lv1:4d&gt;" method="get">');
    expect(result.html).toContain('<input type="text" name="⟨');
    expect(result.html).toContain("<tr><th>Antrittsversuche</th><th>Note</th></tr>");
    expect(result.html?.match(/<tr>/g)).toHaveLength(2);
    expect(result.html?.match(/<td>/g)).toHaveLength(2);
    expect(result.html).not.toMatch(/h12345678|FiktiverName|1 \/ 3|>2</);
  });
});
