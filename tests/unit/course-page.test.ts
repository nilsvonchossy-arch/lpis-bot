import { describe, expect, test } from "vitest";
import { courseClickScript, courseScanScript, createCourseReader } from "../../src/core/lpis/course-page.js";
import { el, root, text, type FakeElement } from "../gemeinsam/dom-nodes.js";

const reader = createCourseReader();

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
    expect(scan.rowsByLv["9001"]).toEqual({ lv: "9001", free: 19, button: { action: "register", label: "anmelden", enabled: true } });
    expect(scan.rowsByLv["9002"]?.button?.action).toBe("waitlist");
    expect(scan.rowsByLv["9003"]?.button?.action).toBe("unregister");
    expect(scan.rowsByLv["9004"]?.button?.action).toBe("leave-waitlist");
    expect(scan.rowsByLv["9005"]?.button).toEqual({ action: "register", label: "anmelden", enabled: false });
    expect(scan.rowsByLv["9006"]).toEqual({ lv: "9006", free: null, button: { action: "waitlist", label: "eintragen", enabled: true } });
    expect(scan.rowsByLv["9007"]?.button).toEqual({ action: "register", label: "anmelden", enabled: true });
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
  test("klickt nur aktive Anmelde- und Warteliste-Bedienelemente", () => {
    expect(reader.click(page, "9001", "register")).toBe(true);
    expect(register.submit.clicks).toBe(1);
    expect(reader.click(page, "9002", "waitlist")).toBe(true);
    expect(reader.click(page, "9007", "register")).toBe(true);
    expect(link.clicks).toBe(1);
  });

  test.each([
    ["9003", "register"], ["9004", "waitlist"], ["9005", "register"], ["9002", "register"], ["9999", "register"],
    ["9008", "register"], ["9003", "unregister"],
  ] as const)("verweigert LV %s mit Aktion %s", (lv, action) => {
    expect(reader.click(page, lv, action as "register")).toBe(false);
  });

  test("Abmelden und Austragen werden nie geklickt", () => {
    expect(unregister.submit.clicks).toBe(0);
    expect(leave.submit.clicks).toBe(0);
    expect(locked.submit.clicks).toBe(0);
  });

  test("In-Page-Skripte sind selbstenthalten", () => {
    expect(courseScanScript()).toMatch(/^\(function createCourseReader\(\)[\s\S]*\)\(\)\.scan\(document\)$/);
    expect(courseClickScript("9001", "register")).toMatch(/\.click\(document, "9001", "register"\)$/);
  });
});
