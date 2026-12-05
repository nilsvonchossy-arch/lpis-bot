import { describe, expect, test } from "vitest";
import { courseMarkup } from "../../fakelpis/pages.js";
import { evaluateDocument, type DocumentContext } from "../../src/core/engine/evaluate-document.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { courseReader, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import type { ButtonAction, GroupRow, PageSnapshot, RowControl } from "../../src/core/lpis/model.js";
import type { PageAdapter, Result } from "../../src/core/ports.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { parseHtml } from "../gemeinsam/html-tree.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { ambiguousMatrix, forbiddenMatrix, type MatrixElement } from "../gemeinsam/klick-matrix.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";

/** Alle vier Kontexte (Skizze §2, D-061 f). */
const contexts: readonly DocumentContext[] = ["initial", "click-response", "after-busy", "recovering"];
const job = { groups: ["9001", "9002"], waitlist: "firstChoice" } as const;
const reader = courseReader();

function snapshot(rows: Record<string, RowControl | null>, alert: string | null = null, id = 1): PageSnapshot {
  const rowsByLv: Record<string, GroupRow> = {};
  for (const [lv, button] of Object.entries(rows)) rowsByLv[lv] = { lv, free: 3, button };
  return { kind: "GROUPS", snapshotId: id, opensAt: null, alert, rowsByLv };
}
const ambiguous = (action: ButtonAction): RowControl => ({ ...rowControl(action), verdict: "ambiguous", reason: "test" });

function scanned(element: MatrixElement): PageSnapshot {
  const control = el(element.tag, element.attrs, element.text ? [text(element.text)] : []);
  const cell = element.form ? el("form", element.form, [control]) : control;
  const scan = reader.scan(root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]), el("td", { class: "action" }, [cell]),
  ])])));
  if (scan.kind !== "GROUPS") throw new Error("keine Gruppenseite");
  return snapshotFromScan(scan, 1);
}

describe("evaluateDocument: eine Auswertung für alle Kontexte (K1.2)", () => {
  test.each(contexts)("B4: doppelte LV kann weder Ziel noch Erfolg werden (%s)", (context) => {
    const row = (formName: string, value: string) => el("tr", {}, [
      el("td", { class: "ver_id" }, [text("9001")]),
      el("td", { class: "action" }, [el("form", { name: formName }, [el("input", { type: "submit", value })])]),
    ]);
    const scan = reader.scan(root(el("table", { class: "b3k-data" }, [
      row("LVA_9001", "anmelden"), row("LVDEL_9001", "abmelden"),
    ])));
    expect(evaluateDocument(snapshotFromScan(scan, 1), job, new Map(), context))
      .toEqual({ kind: "refused", lv: "9001", reason: "ambiguous-button" });
  });

  test.each(contexts)("S31: reine Link-Zeile vom DOM bis zur Auswertung abgelehnt (%s)", (context) => {
    const page = scanned({ tag: "a", attrs: { href: "DLVO?LV=9001" }, text: "anmelden", form: null });
    expect(evaluateDocument(page, job, new Map(), context)).toEqual({ kind: "refused", lv: "9001", reason: "link-only" });
  });

  test.each(contexts)("PR-03a K1.2: mehrdeutige Zielzeile mit Aktionscode unregister → refused, nie REGISTERED (%s)", (context) => {
    const verdict = evaluateDocument(snapshot({ "9001": ambiguous("unregister") }, "Testanmeldung erfolgreich."), job, new Map(), context, true);
    expect(verdict).toEqual({ kind: "refused", lv: "9001", reason: "ambiguous-button" });
  });

  test.each(contexts)("Mehrdeutigkeit einer Wunschzeile gewinnt vor Erfolg einer anderen (%s)", (context) => {
    const verdict = evaluateDocument(snapshot({ "9001": rowControl("unregister"), "9002": ambiguous("register") }), job, new Map(), context);
    expect(verdict.kind).toBe("refused");
  });

  test.each(contexts)("Link-Zeile wird nie Ziel; ohne anderes Ziel laut abgelehnt (%s)", (context) => {
    expect(evaluateDocument(snapshot({ "9001": rowControl("register", true, { verdict: "link" }) }), job, new Map(), context))
      .toEqual({ kind: "refused", lv: "9001", reason: "link-only" });
    expect(evaluateDocument(snapshot({ "9001": rowControl("register", true, { verdict: "link" }), "9002": rowControl("register", true, { lv: "9002" }) }), job, new Map(), context))
      .toEqual({ kind: "target", lv: "9002", action: "register" });
  });

  test.each(contexts)("Wartelistenlabel mit XYZ-Präfix wird nie Ziel und blockiert keine passende Alternativgruppe (%s)", (context) => {
    const page = scanned({
      tag: "input", attrs: { type: "submit", value: "eintragen" }, text: "", form: { name: "XYZ_9001" },
    });
    expect(evaluateDocument(page, job, new Map(), context)).toEqual({ kind: "refused", lv: "9001", reason: "unknown-signature" });
    if (page.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    const alternate = { lv: "9002", free: 3, button: rowControl("register", true, { lv: "9002" }) };
    expect(evaluateDocument({ ...page, rowsByLv: { ...page.rowsByLv, "9002": alternate } }, job, new Map(), context))
      .toEqual({ kind: "target", lv: "9002", action: "register" });
  });

  test("Zustände ohne Gruppen", () => {
    expect(evaluateDocument({ kind: "BUSY" }, job, new Map(), "initial")).toEqual({ kind: "busy" });
    expect(evaluateDocument({ kind: "LOGGED_OUT", evidence: "login-document" }, job, new Map(), "recovering")).toEqual({ kind: "logged-out" });
    expect(evaluateDocument({ kind: "NO_TABLE" }, job, new Map(), "after-busy")).toEqual({ kind: "layout" });
    expect(evaluateDocument(snapshot({ "9001": rowControl("register", false) }), job, new Map(), "initial")).toEqual({ kind: "none", allLocked: true });
  });
});

describe("Einstufung der Zielzeile innerhalb der Auswertung (AC-09, vorher in outcomeOf)", () => {
  test.each([
    { displayed: "3 / 5", expected: { position: 3, total: 5 } },
    { displayed: "3 / 2", expected: null },
    { displayed: "03/02/2026", expected: null },
    { displayed: "3,5 / 4", expected: null },
    { displayed: null, expected: null },
  ])("F1: Wartelistenposition aus Fake-Seitenpaar ($displayed)", ({ displayed, expected }) => {
    const plan = { sppId: "900001", name: "Synthetischer Planpunkt", type: "PI", groups: [] } as const;
    const group = { lv: "9001", free: 0, capacity: 25, waiting: 5 };
    const form = { seed: "fake", fieldName: "arg", fieldValue: "fake", enabled: true };
    const before = courseMarkup(plan, [{ ...group, form: { ...form, action: "eintragen" } }], 0, true, false);
    const after = courseMarkup(plan, [
      { ...group, position: displayed === null ? undefined : 3, form: { ...form, action: "austragen" } },
      { ...group, lv: "9002", position: 2, form: { ...form, action: "austragen" } },
    ], 0, true, false);
    const first = snapshotFromScan(reader.scan(parseHtml(before)), 1);
    expect(evaluateDocument(first, job, new Map(), "initial")).toEqual({ kind: "target", lv: "9001", action: "waitlist" });
    const reply = snapshotFromScan(reader.scan(parseHtml(after.replace("3 / 5</div>", `${displayed}</div>`))), 2);
    expect(evaluateDocument(reply, job, new Map(), "click-response")).toEqual({
      kind: "settled", lv: "9001", row: "WAITLISTED", classification: { kind: "WAITLISTED", position: expected, alert: null },
    });
  });

  test("F1: Wartelistenstatus der Zielzeile widerspricht einem Abmeldebutton", () => {
    const plan = { sppId: "900001", name: "Synthetischer Planpunkt", type: "PI", groups: [] } as const;
    const response = courseMarkup(plan, [{
      lv: "9001", free: 0, capacity: 25, waiting: null,
      form: { action: "abmelden", enabled: true, seed: "fake", fieldName: "arg", fieldValue: "fake" },
    }], 0, true, false).replace("<div>Angemeldet</div>", "<div>Wartelisteneintrag</div>");
    const reply = snapshotFromScan(reader.scan(parseHtml(response)), 2);
    expect(evaluateDocument(reply, job, new Map(), "click-response")).toMatchObject({
      kind: "settled", lv: "9001", classification: { kind: "UNCLEAR" },
    });
  });

  test.each([
    ["Abmeldebutton nach Klick mit Erfolgsmeldung", "unregister", "Testanmeldung erfolgreich.", "click-response", false, "REGISTERED"],
    ["Abmeldebutton schon beim ersten Laden", "unregister", null, "initial", false, "ALREADY_REGISTERED"],
    ["Austragebutton mit Wartelistenmeldung", "leave-waitlist", "Testeintrag auf der Warteliste.", "click-response", false, "WAITLISTED"],
    ["Fehlermeldung trotz Abmeldebutton", "unregister", "Anmeldung nicht möglich.", "click-response", false, "UNCLEAR"],
    ["nach der Erholung, Klick vor dem Logout ging durch (D-056)", "unregister", null, "recovering", true, "REGISTERED"],
    ["nach der Erholung ohne vorherigen Klick", "unregister", null, "recovering", false, "ALREADY_REGISTERED"],
  ] as const)("%s → %s", (_name, action, alert, context, clicked, expected) => {
    const verdict = evaluateDocument(snapshot({ "9001": rowControl(action) }, alert), job, new Map(), context, clicked);
    expect(verdict).toMatchObject({ kind: "settled", lv: "9001", classification: { kind: expected } });
  });
});

describe("Matrix: Verbot und Mehrdeutigkeit × Element × Kontext (L2: 0 Klickziele)", () => {
  const cases = [...forbiddenMatrix(), ...ambiguousMatrix()];

  test(`${cases.length} Fälle × ${contexts.length} Kontexte: nie ein Klickziel, nie ein Erfolg aus mehrdeutiger Zeile`, () => {
    const failures: string[] = [];
    for (const { name, element } of cases) {
      const page = scanned(element);
      const row = page.kind === "GROUPS" ? page.rowsByLv["9001"]?.button : null;
      for (const context of contexts) {
        const verdict = evaluateDocument(page, { groups: ["9001"], waitlist: "firstChoice" }, new Map(), context, true);
        const successFromUnclear = verdict.kind === "settled" && row?.verdict !== "forbidden";
        if (verdict.kind === "target" || successFromUnclear) {
          failures.push(`${name} @ ${context}: ${verdict.kind}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(cases.length * contexts.length).toBe((1386 + 8) * 4);
  });
});

describe("Feuer-Schleife nutzt die Auswertung auch für Klickantwort und Seite nach BUSY (K1.2)", () => {
  const fireJob = { target: course("https://lpis.test/DLVO?SPP=1"), groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" } as const;
  const gateOf = (clock: JumpClock, load: () => Result<PageSnapshot>, click: () => Result<PageSnapshot>, scan?: () => Result<PageSnapshot>) =>
    boundGate(page(load, click, scan), clock, { fireAt: 1000 }).gate;
  function page(load: () => Result<PageSnapshot>, click: () => Result<PageSnapshot>, scan?: () => Result<PageSnapshot>): PageAdapter {
    return {
      loadAndScan: (_url, admit) => viaAdmission(admit, load),
      scan: async () => (scan ? scan() : load()),
      clickAndWait: (_target, admit) => viaAdmission(admit, click, "click"),
    };
  }

  test("Klickantwort mit mehrdeutiger Zeile (Aktionscode unregister) → CLICK_REFUSED statt REGISTERED", async () => {
    const clock = new JumpClock(1000);
    const report = await runFireLoop(fireJob, gateOf(clock, 
      () => ({ ok: true, value: snapshot({ "9001": rowControl("register") }) }),
      () => ({ ok: true, value: snapshot({ "9001": ambiguous("unregister") }, "Testanmeldung erfolgreich.", 2) }),
    ), clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "ambiguous-button" });
    expect(report.clicks).toBe(1);
  });

  test("Seite nach BUSY mit mehrdeutiger Zeile → CLICK_REFUSED, kein Klick", async () => {
    const clock = new JumpClock(1000);
    let clicked = 0;
    const report = await runFireLoop(fireJob, gateOf(clock, 
      () => ({ ok: true, value: { kind: "BUSY" } }),
      () => {
        clicked += 1;
        return { ok: false, error: { code: "io" } };
      },
      () => ({ ok: true, value: snapshot({ "9001": ambiguous("unregister") }) }),
    ), clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "ambiguous-button" });
    expect(clicked).toBe(0);
  });

  test("Link-Zeile zur Feuerzeit → laut abgelehnt, 0 Klicks (D-054)", async () => {
    const clock = new JumpClock(1000);
    let clicked = 0;
    const report = await runFireLoop(fireJob, gateOf(clock, 
      () => ({ ok: true, value: snapshot({ "9001": rowControl("register", true, { verdict: "link" }) }) }),
      () => {
        clicked += 1;
        return { ok: false, error: { code: "io" } };
      },
    ), clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "link-only" });
    expect(clicked).toBe(0);
  });
});
