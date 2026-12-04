import { describe, expect, test } from "vitest";
import { courseClickScript, courseReader, courseScanScript, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { el, root, text, type FakeElement } from "../gemeinsam/dom-nodes.js";

const reader = courseReader("fake");

/** Bedienung der Zeile laut Scan, wie sie der Adapter nach checkClick an den Klick weitergibt. */
function buttonOf(doc: Parameters<typeof reader.scan>[0], lv: string) {
  const scan = reader.scan(doc);
  return scan.kind === "GROUPS" ? scan.rowsByLv[lv]?.button ?? null : null;
}
/** Klick wie der Adapter: Token, Identität und Fakten aus dem Scan. */
function clickAs(doc: Parameters<typeof reader.scan>[0], lv: string, action: "register" | "waitlist", token: string, checked = buttonOf(doc, lv)) {
  return reader.click(doc, lv, action, token, checked?.path ?? "", checked?.facts ?? null).outcome;
}

function form(prefix: string, lv: string, value: string, disabled = false): { form: FakeElement; submit: FakeElement } {
  const submit = el("input", { type: "submit", name: "action", value, ...(disabled ? { disabled: "" } : {}) });
  return { form: el("form", { name: `${prefix}_${lv}` }, [el("input", { type: "hidden", name: "seed", value: "x" }), submit]), submit };
}

function row(lv: string, free: string, action: FakeElement | null, stamp?: string): FakeElement {
  return el("tr", {}, [
    el("td", { class: "ver_id" }, [el("a", { href: `#LV${lv}` }, [text(lv)]), el("span", {}, [text("Testsemester")])]),
    el("td", { class: "capacity" }, [el("div", { class: "capacity_entry" }, [text(free)])]),
    el("td", { class: "action" }, [
      ...(action ? [action] : []),
      ...(stamp ? [el("div", { class: "timestamp" }, [el("span", {}, [text(stamp)])])] : []),
    ]),
  ]);
}

const register = form("LVA", "9001", "anmelden");
const waitlist = form("WLADD", "9002", "eintragen");
const unregister = form("LVDEL", "9003", "abmelden");
const leave = form("WLDEL", "9004", "austragen");
const locked = form("LVA", "9005", "anmelden", true);
const byLabel = form("XYZ", "9006", "eintragen");
const link = el("a", { href: "DLVO?SPP=1&LV=9007" }, [text("anmelden")]);
const page = root(
  el("div", { class: "b3k_alert_content" }, [text(" Testanmeldung  erfolgreich. ")]),
  el("table", { class: "b3k-data" }, [el("tbody", {}, [
    row("9001", "19 / 25", register.form, "ab 03.12.2026 16:30"),
    row("9002", "0 / 25", waitlist.form),
    row("9003", "18 / 25", unregister.form),
    row("9004", "0 / 25", leave.form),
    row("9005", "25 / 25", locked.form),
    row("9006", "kein Wert", byLabel.form),
    row("9007", "3 / 25", link),
    row("9008", "3 / 25", el("form", { name: "LVA_9008" })),
    row("9009", "3 / 25", null),
    el("tr", {}, [el("td", { class: "ver_title" }, [text("ohne Nummer")])]),
    el("tr", {}, [el("td", { class: "ver_id" }, [text("123")])]),
  ])]),
);

describe("Kursseite lesen", () => {
  test("Positionsfeld und Status stammen aus derselben eindeutigen LV-Zeile", () => {
    const marker = "aktuelle Wartelistenposition / Anzahl Wartelisteneinträge";
    const course = (lv: string, ...positions: FakeElement[]) => el("tr", {}, [
      el("td", { class: "ver_id" }, [text(lv)]),
      el("td", { class: "box active" }, [text("Wartelisteneintrag")]),
      el("td", { class: "capacity" }, positions),
    ]);
    const doc = root(el("table", { class: "b3k-data" }, [
      course("9001", el("div", { title: marker }, [text(" 3 / 2 ")])),
      course("9002", el("div", { title: `${marker}: 1 / 5` })),
      course("9003", el("div", { title: "Anzahl Warteliste" }, [text("2 / 4")])),
      course("9004", el("div", { title: marker }, [text("2 / 5")]), el("div", { title: marker }, [text("3 / 5")])),
    ]));
    const run = Function("document", `return (${courseScanScript("position")});`);
    const { scan } = run(doc) as { scan: ReturnType<typeof reader.scan> };
    if (scan.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    expect(scan.rowsByLv["9001"]).toMatchObject({
      status: "Wartelisteneintrag", waitlistPositionText: "3 / 2", waitlistPositionTitle: marker,
    });
    expect(scan.rowsByLv["9002"]).toMatchObject({ waitlistPositionText: "", waitlistPositionTitle: `${marker}: 1 / 5` });
    expect(scan.rowsByLv["9003"]).not.toHaveProperty("waitlistPositionText");
    expect(scan.rowsByLv["9004"]).not.toHaveProperty("waitlistPositionTitle");
  });

  test("liest Zeilen, Urteile, freie Plätze, Öffnung (Wien) und Hinweis", () => {
    const scan = reader.scan(page);
    expect(scan.kind).toBe("GROUPS");
    if (scan.kind !== "GROUPS") return;
    expect(scan.alert).toBe("Testanmeldung erfolgreich.");
    expect(scan.opensAt).toBe(Date.UTC(2026, 11, 3, 15, 30) / 1000);
    expect(Object.keys(scan.rowsByLv)).toEqual(["9001", "9002", "9003", "9004", "9005", "9006", "9007", "9008", "9009"]);
    expect(scan.rowsByLv["9001"]).toEqual({ lv: "9001", free: 19, button: {
      verdict: "allowed", action: "register", label: "anmelden", enabled: true, path: "9001/1/input",
      facts: {
        tag: "input", attrs: [["type", "submit"], ["name", "action"], ["value", "anmelden"]], text: "",
        form: [["name", "LVA_9001"]],
      },
    } });
    expect(scan.rowsByLv["9002"]?.button).toMatchObject({ verdict: "allowed", action: "waitlist" });
    expect(scan.rowsByLv["9003"]?.button).toMatchObject({ verdict: "forbidden", action: "unregister" });
    expect(scan.rowsByLv["9004"]?.button).toMatchObject({ verdict: "forbidden", action: "leave-waitlist" });
    expect(scan.rowsByLv["9005"]?.button).toMatchObject({ verdict: "allowed", action: "register", label: "anmelden", enabled: false });
    expect(scan.rowsByLv["9006"]).toMatchObject({ lv: "9006", free: null, button: { verdict: "refused", reason: "unknown-signature", label: "eintragen" } });
    expect(scan.rowsByLv["9007"]?.button).toMatchObject({ verdict: "link", action: "register", label: "anmelden", enabled: false });
    expect(scan.rowsByLv["9008"]?.button).toBeNull();
    expect(scan.rowsByLv["9009"]?.button).toBeNull();
  });

  test("Sommerzeit und fehlende Öffnung", () => {
    const summer = reader.scan(root(el("table", { class: "b3k-data" }, [row("9001", "1 / 2", null, "ab 01.07.2026 10:00")])));
    expect(summer.kind === "GROUPS" && summer.opensAt).toBe(Date.UTC(2026, 6, 1, 8, 0) / 1000);
    const closing = reader.scan(root(el("table", { class: "b3k-data" }, [row("9001", "1 / 2", null, "bis 01.07.2026 10:00")])));
    expect(closing.kind === "GROUPS" && closing.opensAt).toBeNull();
    const broken = reader.scan(root(el("table", { class: "b3k-data" }, [row("9001", "1 / 2", null, "ab bald")])));
    expect(broken.kind === "GROUPS" && broken.opensAt).toBeNull();
    expect(broken.kind === "GROUPS" && broken.alert).toBeNull();
  });

  test("Warteseite und fehlende Tabelle", () => {
    expect(reader.scan(root(el("p", {}, [text("Bitte warten …")])))).toEqual({ kind: "BUSY" });
    expect(reader.scan(root(el("table", { class: "anders" })))).toEqual({ kind: "NO_TABLE" });
  });
});

describe("Echter Klick (L1/L2)", () => {
  const token = reader.stamp(page, "doc-1");

  test("klickt nur aktive, erlaubte Absende-Elemente; Links nie (D-054)", () => {
    expect(clickAs(page, "9001", "register", token)).toBe("clicked");
    expect(register.submit.clicks).toBe(1);
    expect(clickAs(page, "9002", "waitlist", token)).toBe("clicked");
    expect(waitlist.submit.clicks).toBe(1);
    expect(clickAs(page, "9007", "register", token)).toBe("refused");
    expect(link.clicks).toBe(0);
  });

  test.each([
    ["9003", "register"], ["9004", "waitlist"], ["9005", "register"], ["9002", "register"], ["9999", "register"],
    ["9008", "register"], ["9007", "register"],
  ] as const)("verweigert LV %s mit Aktion %s", (lv, action) => {
    expect(clickAs(page, lv, action, token)).toBe("refused");
  });

  test("eine nicht freigegebene Aktion wird im Skript abgewiesen, auch wenn der Typ umgangen wird", () => {
    expect(reader.click(page, "9003", "unregister" as "register", token, "9003/1/input", null).outcome).toBe("refused");
  });

  test("Abmelden und Austragen werden nie geklickt", () => {
    expect(unregister.submit.clicks).toBe(0);
    expect(leave.submit.clicks).toBe(0);
    expect(locked.submit.clicks).toBe(0);
  });

  test("In-Page-Skripte sind selbstenthalten (Leser und Urteils-Kit werden mitübertragen)", () => {
    expect(courseScanScript("t")).toMatch(/^\(\(\) => \{ const reader = \(function createCourseReader\(kit, mode[^)]*\)[\s\S]*\(\(function createElementJudge\(signatures[^)]*\)[\s\S]*reader\.stamp\(document, "t"\)[\s\S]*\}\)\(\)$/);
    expect(courseClickScript("9001", "register", "t", "9001/1/input", null)).toMatch(/\.click\(document, "9001", "register", "t", "9001\/1\/input", null\)$/);
  });
});

describe("Dokument-Identität (B2, L1)", () => {
  const fresh = () => {
    const submit = el("input", { type: "submit", name: "action", value: "anmelden" });
    const doc = root(el("table", { class: "b3k-data" }, [row("9001", "3 / 25", el("form", { name: "LVA_9001" }, [submit]))]));
    return { submit, doc };
  };

  test("das Token wird einmal gesetzt; ein zweiter Scan desselben Dokuments liefert dasselbe Token", () => {
    const { doc } = fresh();
    expect(reader.stamp(doc, "a")).toBe("a");
    expect(reader.stamp(doc, "b")).toBe("a");
    expect(Object.keys(doc)).not.toContain("__platzhirschDocumentToken");
  });

  test("Prüfer-Szenario: Navigation zwischen Scan und Klick, gleiche LV und Aktion im neuen Dokument → kein Klick", () => {
    const old = fresh();
    const checked = buttonOf(old.doc, "9001");
    const token = reader.stamp(old.doc, "scan-1");
    const next = fresh();
    expect(clickAs(next.doc, "9001", "register", token, checked)).toBe("stale-snapshot");
    expect(next.submit.clicks).toBe(0);
    reader.stamp(next.doc, "scan-2");
    expect(clickAs(next.doc, "9001", "register", token, checked)).toBe("stale-snapshot");
    expect(next.submit.clicks).toBe(0);
    expect(clickAs(old.doc, "9001", "register", token, checked)).toBe("clicked");
  });
});

describe("Frisches Urteil vor dem Klick (D-061 b)", () => {
  const cellWith = (control: FakeElement) => root(el("table", { class: "b3k-data" }, [row("9001", "3 / 25", control)]));
  const formWith = (name: string, submit: FakeElement, action = "DLVO?SPP=900001") => el("form", { name, action }, [submit]);

  test("harmlose Attributänderung zwischen Scan und Klick (Klasse) → trotzdem Klick; der Unterschied geht in die Timeline", () => {
    const submit = el("input", { type: "submit", name: "action", value: "anmelden" });
    const doc = cellWith(formWith("LVA_9001", submit));
    const checked = buttonOf(doc, "9001");
    const token = reader.stamp(doc, "d");
    const before = checked ? { ...checked, facts: { ...checked.facts, attrs: [...(checked.facts.attrs ?? []), ["class", "focus"] as const] } } : null;
    const result = reader.click(doc, "9001", "register", token, before?.path ?? "", before?.facts ?? null);
    expect(result).toEqual({ outcome: "clicked", diff: ["class"] });
    expect(submit.clicks).toBe(1);
  });

  test("andere Element-Identität (Pfad) → changed, kein Klick", () => {
    const submit = el("input", { type: "submit", value: "anmelden" });
    const doc = cellWith(formWith("LVA_9001", submit));
    buttonOf(doc, "9001");
    const token = reader.stamp(doc, "d");
    expect(reader.click(doc, "9001", "register", token, "9001/0/button", null).outcome).toBe("changed");
    expect(submit.clicks).toBe(0);
  });

  test("frische Fakten tragen jetzt ein Verbotstoken → refused (deny wins auf frischen Fakten)", () => {
    const attrs: Record<string, string> = { type: "submit", value: "anmelden" };
    const submit = el("input", attrs);
    const doc = cellWith(formWith("LVA_9001", submit));
    const checked = buttonOf(doc, "9001");
    const token = reader.stamp(doc, "d");
    Object.defineProperty(submit, "attributes", { value: [...submit.attributes, { name: "data-x", value: "LVDEL" }] });
    expect(clickAs(doc, "9001", "register", token, checked)).toBe("refused");
    expect(submit.clicks).toBe(0);
  });

  test("B8: identischer Ersatzknoten bleibt auch nach erneutem Scan desselben Dokuments changed", () => {
    const attrs = { type: "submit", value: "anmelden" };
    const original = el("input", attrs);
    const replacement = el("input", attrs);
    const children = [original];
    const doc = cellWith(el("form", { name: "LVA_9001" }, children));
    const run = (script: string): unknown => Function("document", `return (${script});`)(doc);
    expect(run(courseScanScript("scanned"))).toMatchObject({ token: "scanned", scan: { kind: "GROUPS" } });
    const checked = buttonOf(doc, "9001");
    children[0] = replacement;
    expect(buttonOf(doc, "9001")).toEqual(checked);
    const result = run(courseClickScript("9001", "register", "scanned", checked?.path ?? "", checked?.facts ?? null));
    expect(result).toEqual({ outcome: "changed", diff: [] });
    expect([original.clicks, replacement.clicks]).toEqual([0, 0]);
  });
});

describe("Zeilen-Urteil, deny wins (B1, L2)", () => {
  const cellWith = (...controls: FakeElement[]) => root(el("table", { class: "b3k-data" }, [row("9001", "3 / 25", controls.length === 1 ? controls[0] ?? null : el("div", {}, controls))]));
  const formWith = (name: string, submit: FakeElement, action = "DLVO?SPP=900001") => el("form", { name, action }, [submit]);

  test.each([
    ["LVA-Präfix, aber Wert abmelden", formWith("LVA_9001", el("input", { type: "submit", name: "action", value: "abmelden" }))],
    ["WLADD-Präfix, aber Beschriftung austragen", formWith("WLADD_9001", el("button", { value: "eintragen" }, [text("austragen")]))],
    ["LVA-Präfix, Formularziel mit WLDEL", formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" }), "/kdcs/x?WLDEL_9001=1")],
    ["LVA-Präfix, name mit LVDEL", formWith("LVA_9001", el("input", { type: "submit", name: "LVDEL_9001", value: "anmelden" }))],
    ["S27: Text anmelden, value abmelden, LVDEL", formWith("LVDEL_9001", el("button", { type: "submit", value: "abmelden" }, [text("anmelden")]))],
    ["zwei Absende-Elemente in der Zeile", el("div", {}, [formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" })), formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" }))])],
    ["Absende-Element und Anmeldelink in derselben Zeile", el("div", {}, [formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" })), el("a", { href: "DLVO?LV=9001" }, [text("anmelden")])])],
    ["Verbotstoken nur im passiven Text der Aktionszelle", el("div", {}, [formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" })), el("span", {}, [text("Abmeldung bis 01.01.2027")])])],
    ["Anmelde- und Abmeldebutton in derselben Zeile", el("div", {}, [formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" })), formWith("LVDEL_9001", el("input", { type: "submit", value: "abmelden" }))])],
  ] as const)("%s → mehrdeutig, nie Erfolg, kein Klick", (_name, control) => {
    const doc = cellWith(control);
    const button = buttonOf(doc, "9001");
    expect(button?.verdict).toBe("ambiguous");
    const token = reader.stamp(doc, "d");
    expect(clickAs(doc, "9001", "register", token, button)).toBe("refused");
    expect(clickAs(doc, "9001", "waitlist", token, button)).toBe("refused");
  });

  test("eindeutiges Abmeldeformular → forbidden (angemeldet), eindeutiges Anmeldeformular → allowed", () => {
    expect(buttonOf(cellWith(formWith("LVDEL_9001", el("input", { type: "submit", value: "abmelden" }))), "9001")).toMatchObject({ verdict: "forbidden", action: "unregister" });
    expect(buttonOf(cellWith(formWith("WLDEL_9001", el("input", { type: "submit", value: "austragen" }))), "9001")).toMatchObject({ verdict: "forbidden", action: "leave-waitlist" });
    expect(buttonOf(cellWith(formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" }))), "9001")).toMatchObject({ verdict: "allowed", action: "register" });
  });

  test("ein Element ohne aufzählbare Attribute ist immer mehrdeutig (fail safe)", () => {
    const blind = { ...el("input", { type: "submit", value: "anmelden" }), attributes: undefined } as unknown as FakeElement;
    expect(buttonOf(cellWith(formWith("LVA_9001", blind)), "9001")?.verdict).toBe("ambiguous");
  });

  test("Zusammenspiel mit der Klicksperre: freigegeben vs. gesperrt", () => {
    const snapshot = (control: FakeElement): PageSnapshot => {
      const scan = reader.scan(cellWith(control));
      if (scan.kind !== "GROUPS") throw new Error("keine Gruppenseite");
      return snapshotFromScan(scan, 1);
    };
    expect(checkClick(snapshot(formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" }))), null, { snapshotId: 1, lv: "9001", action: "register" }).ok).toBe(true);
    expect(checkClick(snapshot(el("a", { href: "DLVO?LV=9001" }, [text("anmelden")])), null, { snapshotId: 1, lv: "9001", action: "register" }))
      .toEqual({ ok: false, error: { code: "invalid-state", details: "link-not-clickable" } });
  });
});

describe("PR-04: Formular und Zeile gehören zur Klicksignatur", () => {
  const table = (...rows: FakeElement[]) => el("table", { class: "b3k-data" }, rows);

  test.each(["LV doppelt", "zwei Submits"])("D-087: WLADD bei %s → ambiguous, kein Klick", (collision) => {
    const first = form("WLADD", "9001", "eintragen");
    const second = form("WLADD", "9001", "eintragen");
    const doc = collision === "LV doppelt"
      ? root(table(row("9001", "0 / 25", first.form), row("9001", "0 / 25", second.form)))
      : root(table(row("9001", "0 / 25", el("div", {}, [first.form, second.form]))));
    const snapshot = snapshotFromScan(reader.scan(doc), 1);
    expect(checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action: "waitlist" })).toEqual({
      ok: false, error: { code: "invalid-state", details: "ambiguous-button-text" },
    });
    expect(clickAs(doc, "9001", "waitlist", reader.stamp(doc, "scan"))).toBe("refused");
    expect([first.submit.clicks, second.submit.clicks]).toEqual([0, 0]);
  });

  test.each([null, "OTHER_9001"])("B1: Anmeldelabel ohne LVA-Aktionscode im Formular %s wird abgelehnt", (name) => {
    const submit = el("button", { type: "submit" }, [text("anmelden")]);
    const doc = root(table(row("9001", "3 / 25", el("form", name === null ? {} : { name }, [submit]))));
    const token = reader.stamp(doc, "scan");
    const checked = buttonOf(doc, "9001");
    expect(checked).toMatchObject({ verdict: "refused", reason: "unknown-signature" });
    expect(clickAs(doc, "9001", "register", token, checked)).toBe("refused");
    expect(submit.clicks).toBe(0);
  });

  test("B2: zweiter Submit in einem anderen Formular derselben Zeile zählt auch mit neutralem Label", () => {
    const first = form("LVA", "9001", "anmelden");
    const second = el("form", {}, [el("button", {}, [text("Weiter")])]);
    const doc = root(table(row("9001", "3 / 25", el("div", {}, [first.form, second]))));
    expect(buttonOf(doc, "9001")).toMatchObject({ verdict: "ambiguous", reason: "multiple-submits" });
    expect(clickAs(doc, "9001", "register", reader.stamp(doc, "scan"))).toBe("refused");
    expect(first.submit.clicks).toBe(0);
  });

  test("B3: das Formular um die Tabelle wird auch für Links erfasst und verbietet den Klick", () => {
    const link = el("a", { href: "DLVO?LV=9001" }, [text("anmelden")]);
    const doc = root(el("form", { name: "WLDEL_9001" }, [table(row("9001", "3 / 25", link))]));
    expect(buttonOf(doc, "9001")).toMatchObject({ verdict: "ambiguous", facts: { form: [["name", "WLDEL_9001"]] } });
    expect(clickAs(doc, "9001", "register", reader.stamp(doc, "scan"))).toBe("refused");
    expect(link.clicks).toBe(0);
  });

  test("B3: extern zugeordnetes Formular und verbotenes Formular um die Tabelle werden beide geprüft", () => {
    const owner = el("form", { id: "registration", name: "LVA_9001" });
    const submit = Object.assign(el("input", { form: "registration", type: "submit", value: "anmelden" }), { form: owner });
    const plainRow = el("tr", {}, [
      el("td", { class: "ver_id" }, [text("9001")]),
      el("td", { class: "action" }, [submit]),
    ]);
    const doc = root(owner, el("form", { name: "WLDEL_9001" }, [table(plainRow)]));
    expect(buttonOf(doc, "9001")).toMatchObject({
      verdict: "ambiguous",
      facts: { form: [["id", "registration"], ["name", "LVA_9001"]], ancestorFormAttrs: [["name", "WLDEL_9001"]] },
    });
    expect(clickAs(doc, "9001", "register", reader.stamp(doc, "scan"))).toBe("refused");
    expect(submit.clicks).toBe(0);
  });

  test("B4: eine zweite LV-Zeile in anderer Tabelle sperrt die bekannte Signatur", () => {
    const first = form("LVA", "9001", "anmelden");
    const doc = root(table(row("9001", "3 / 25", first.form)), table(row("9001", "3 / 25", null)));
    const snapshot = snapshotFromScan(reader.scan(doc), 1);
    expect(snapshot).toMatchObject({ rowsByLv: { "9001": { ambiguous: "duplicate-lv", button: null } } });
    expect(checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action: "register" })).toMatchObject({
      ok: false, error: { details: "ambiguous-button-text" },
    });
    expect(clickAs(doc, "9001", "register", reader.stamp(doc, "scan"))).toBe("refused");
    expect(first.submit.clicks).toBe(0);
  });
});
