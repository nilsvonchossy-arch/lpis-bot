import { describe, expect, test } from "vitest";
import { courseClickScript, courseScanScript, createCourseReader, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { el, root, text, type FakeElement } from "../gemeinsam/dom-nodes.js";

const reader = createCourseReader();

/** Button der Zeile laut Scan, wie ihn der Adapter nach checkClick an den Klick weitergibt. */
function buttonOf(doc: Parameters<typeof reader.scan>[0], lv: string) {
  const scan = reader.scan(doc);
  return scan.kind === "GROUPS" ? scan.rowsByLv[lv]?.button ?? null : null;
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
  test("liest Zeilen, Aktionen, freie Plätze, Öffnung (Wien) und Hinweis", () => {
    const scan = reader.scan(page);
    expect(scan.kind).toBe("GROUPS");
    if (scan.kind !== "GROUPS") return;
    expect(scan.alert).toBe("Testanmeldung erfolgreich.");
    expect(scan.opensAt).toBe(Date.UTC(2026, 11, 3, 15, 30) / 1000);
    expect(Object.keys(scan.rowsByLv)).toEqual(["9001", "9002", "9003", "9004", "9005", "9006", "9007", "9008", "9009"]);
    expect(scan.rowsByLv["9001"]).toEqual({ lv: "9001", free: 19, button: {
      action: "register", label: "anmelden", enabled: true, value: "anmelden", name: "action", id: null, formAction: null, formName: "LVA_9001",
    } });
    expect(scan.rowsByLv["9002"]?.button?.action).toBe("waitlist");
    expect(scan.rowsByLv["9003"]?.button?.action).toBe("unregister");
    expect(scan.rowsByLv["9004"]?.button?.action).toBe("leave-waitlist");
    expect(scan.rowsByLv["9005"]?.button).toMatchObject({ action: "register", label: "anmelden", enabled: false });
    expect(scan.rowsByLv["9006"]).toMatchObject({ lv: "9006", free: null, button: { action: "waitlist", label: "eintragen", enabled: true, formName: "XYZ_9006" } });
    expect(scan.rowsByLv["9007"]?.button).toEqual({ action: "register", label: "anmelden", enabled: true, id: null, href: "DLVO?SPP=1&LV=9007" });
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

  test("klickt nur aktive Anmelde- und Warteliste-Bedienelemente", () => {
    expect(reader.click(page, "9001", "register", token, buttonOf(page, "9001"))).toBe("clicked");
    expect(register.submit.clicks).toBe(1);
    expect(reader.click(page, "9002", "waitlist", token, buttonOf(page, "9002"))).toBe("clicked");
    expect(reader.click(page, "9007", "register", token, buttonOf(page, "9007"))).toBe("clicked");
    expect(link.clicks).toBe(1);
  });

  test.each([
    ["9003", "register"], ["9004", "waitlist"], ["9005", "register"], ["9002", "register"], ["9999", "register"],
    ["9008", "register"], ["9003", "unregister"],
  ] as const)("verweigert LV %s mit Aktion %s", (lv, action) => {
    expect(reader.click(page, lv, action as "register", token, buttonOf(page, lv))).toBe("refused");
  });

  test("Abmelden und Austragen werden nie geklickt", () => {
    expect(unregister.submit.clicks).toBe(0);
    expect(leave.submit.clicks).toBe(0);
    expect(locked.submit.clicks).toBe(0);
  });

  test("In-Page-Skripte sind selbstenthalten", () => {
    expect(courseScanScript("t")).toMatch(/^\(\(\) => \{ const reader = \(function createCourseReader\(\)[\s\S]*reader\.stamp\(document, "t"\)[\s\S]*\}\)\(\)$/);
    expect(courseClickScript("9001", "register", "t", null)).toMatch(/\.click\(document, "9001", "register", "t", null\)$/);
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
    const token = reader.stamp(old.doc, "scan-1");
    const next = fresh(); // eigenständig navigiert: neues Dokument mit gleicher Zeile, ohne Token
    expect(reader.click(next.doc, "9001", "register", token, buttonOf(next.doc, "9001"))).toBe("stale-snapshot");
    expect(next.submit.clicks).toBe(0);
    reader.stamp(next.doc, "scan-2");
    expect(reader.click(next.doc, "9001", "register", token, buttonOf(next.doc, "9001"))).toBe("stale-snapshot");
    expect(next.submit.clicks).toBe(0);
    expect(reader.click(old.doc, "9001", "register", token, buttonOf(old.doc, "9001"))).toBe("clicked");
  });
});

describe("Zusammenspiel mit der Klicksperre (D-033, L2)", () => {
  const snapshot = (lvRow: FakeElement): PageSnapshot => {
    const scan = reader.scan(root(el("table", { class: "b3k-data" }, [lvRow])));
    if (scan.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    return snapshotFromScan(scan, 1);
  };
  const formWith = (name: string, submit: FakeElement, action = "DLVO?SPP=900001") => el("form", { name, method: "post", action }, [submit]);

  test("normales Anmeldeformular wird freigegeben", () => {
    const current = snapshot(row("9001", "3 / 25", formWith("LVA_9001", el("input", { type: "submit", name: "action", value: "anmelden" }))));
    expect(checkClick(current, null, { snapshotId: 1, lv: "9001", action: "register" }).ok).toBe(true);
  });

  test("S27: <button> mit Label anmelden, value abmelden im LVDEL-Formular wird erkannt und gesperrt", () => {
    const button = el("button", { type: "submit", name: "action", value: "abmelden" }, [text("anmelden")]);
    const current = snapshot(row("9001", "24 / 25", formWith("LVDEL_9001", button)));
    expect(current.kind === "GROUPS" && current.rowsByLv["9001"]?.button).toEqual({
      action: "unregister", label: "anmelden", enabled: true, value: "abmelden", name: "action", id: null,
      formAction: "DLVO?SPP=900001", formName: "LVDEL_9001", ambiguous: true,
    });
    expect(checkClick(current, null, { snapshotId: 1, lv: "9001", action: "register" })).toEqual({
      ok: false, error: { code: "invalid-state", details: "forbidden-action" },
    });
  });

  test("Verbotstoken im formaction des Buttons oder im Formularziel erreicht die Sperre", () => {
    for (const [submitAttributes, formAction] of [
      [{ formaction: "/kdcs/x?WLDEL_9001=1" }, "DLVO"],
      [{}, "/kdcs/x?do=%61bmelden"],
    ] as const) {
      const submit = el("button", { name: "action", value: "anmelden", ...submitAttributes }, [text("anmelden")]);
      const current = snapshot(row("9001", "3 / 25", formWith("LVA_9001", submit, formAction)));
      expect(checkClick(current, null, { snapshotId: 1, lv: "9001", action: "register" })).toEqual({
        ok: false, error: { code: "invalid-state", details: "forbidden-action" },
      });
    }
  });

  test("Verbotstoken in href oder id eines Aktionslinks erreicht die Sperre", () => {
    for (const attributes of [{ href: "DLVO?WLDEL=9001" }, { href: "DLVO?LV=9001", id: "abmelden_9001" }] as Record<string, string>[]) {
      const current = snapshot(row("9001", "3 / 25", el("a", attributes, [text("anmelden")])));
      expect(checkClick(current, null, { snapshotId: 1, lv: "9001", action: "register" })).toEqual({
        ok: false, error: { code: "invalid-state", details: "forbidden-action" },
      });
    }
  });

  test("<button type=button> ist kein Absende-Element; <button> ohne type schon", () => {
    const plain = snapshot(row("9001", "3 / 25", formWith("LVA_9001", el("button", { type: "button" }, [text("anmelden")]))));
    expect(plain.kind === "GROUPS" && plain.rowsByLv["9001"]?.button).toBeNull();
    const implicit = snapshot(row("9001", "3 / 25", formWith("LVA_9001", el("button", {}, [text("anmelden")]))));
    expect(implicit.kind === "GROUPS" && implicit.rowsByLv["9001"]?.button?.action).toBe("register");
  });
});

describe("Aktion aus allen Quellen, deny wins (B1, L2)", () => {
  const cellWith = (control: FakeElement) => root(el("table", { class: "b3k-data" }, [row("9001", "3 / 25", control)]));
  const formWith = (name: string, submit: FakeElement, action = "DLVO?SPP=900001") => el("form", { name, action }, [submit]);

  test.each([
    ["LVA-Präfix, aber Wert abmelden", formWith("LVA_9001", el("input", { type: "submit", name: "action", value: "abmelden" })), "unregister"],
    ["WLADD-Präfix, aber Beschriftung austragen", formWith("WLADD_9001", el("button", { value: "eintragen" }, [text("austragen")])), "leave-waitlist"],
    ["LVA-Präfix, Formularziel mit WLDEL", formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" }), "/kdcs/x?WLDEL_9001=1"), "leave-waitlist"],
    ["LVA-Präfix, name mit LVDEL", formWith("LVA_9001", el("input", { type: "submit", name: "LVDEL_9001", value: "anmelden" })), "unregister"],
    ["Link mit Text anmelden, href mit doppelt kodiertem abmelden", el("a", { href: "DLVO?do=%2561bmelden" }, [text("anmelden")]), "unregister"],
    ["Link mit Text anmelden, id mit Kombinationszeichen", el("a", { href: "DLVO?LV=9001", id: "abme\u0301lden" }, [text("anmelden")]), "unregister"],
  ] as const)("%s → verbotene Aktion, mehrdeutig, kein Klick", (_name, control, action) => {
    const doc = cellWith(control);
    const button = buttonOf(doc, "9001");
    expect(button).toMatchObject({ action, ambiguous: true });
    const token = reader.stamp(doc, "d");
    expect(reader.click(doc, "9001", "register", token, button)).toBe("refused");
    expect(reader.click(doc, "9001", "waitlist", token, button)).toBe("refused");
  });

  test("Anmelde-Präfix mit Wartelisten-Wert ist mehrdeutig und wird nicht geklickt", () => {
    const submit = el("input", { type: "submit", value: "eintragen" });
    const doc = cellWith(formWith("LVA_9001", submit));
    const button = buttonOf(doc, "9001");
    expect(button).toMatchObject({ action: "register", ambiguous: true });
    expect(reader.click(doc, "9001", "register", reader.stamp(doc, "d"), button)).toBe("refused");
    expect(submit.clicks).toBe(0);
  });

  test("übereinstimmende Quellen sind eindeutig", () => {
    const button = buttonOf(cellWith(formWith("LVA_9001", el("input", { type: "submit", value: "anmelden" }))), "9001");
    expect(button?.action).toBe("register");
    expect(button).not.toHaveProperty("ambiguous");
  });

  test("letzte Entscheidung: weicht ein DOM-Feld vom geprüften Snapshot ab, wird nicht geklickt", () => {
    const submit = el("input", { type: "submit", name: "action", value: "anmelden" });
    const doc = cellWith(formWith("LVA_9001", submit));
    const token = reader.stamp(doc, "d");
    const checked = buttonOf(doc, "9001");
    for (const changed of [{ ...checked, formAction: "/kdcs/anders" }, { ...checked, id: "neu" }, { ...checked, label: "Anmelden" }, null]) {
      expect(reader.click(doc, "9001", "register", token, changed as typeof checked)).toBe("changed");
    }
    expect(submit.clicks).toBe(0);
    expect(reader.click(doc, "9001", "register", token, checked)).toBe("clicked");
    expect(submit.clicks).toBe(1);
  });
});
