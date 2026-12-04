import { describe, expect, test } from "vitest";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import { courseReader, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import { createElementJudge } from "../../src/core/lpis/element-facts.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { ambiguousMatrix, forbiddenMatrix, forbiddenTokens, locations, tags, variants, type MatrixElement } from "../gemeinsam/klick-matrix.js";

const kit = createElementJudge();
const reader = courseReader();

function page(element: MatrixElement): PageSnapshot {
  const control = el(element.tag, element.attrs, element.text ? [text(element.text)] : []);
  const cell = element.form ? el("form", element.form, [control]) : control;
  const scan = reader.scan(root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [cell]),
  ])])));
  if (scan.kind !== "GROUPS") throw new Error("keine Gruppenseite");
  return snapshotFromScan(scan, 1);
}

describe("Klick-Matrix: Verbot × Fundort × Variante × Element (L2, deny wins)", () => {
  const cases = forbiddenMatrix();

  test("Umfang der Matrix ist vollständig (6 Token × 11 Fundorte × 7 Varianten × 3 Elemente)", () => {
    expect(cases).toHaveLength(forbiddenTokens.length * locations.length * variants.length * tags.length);
    expect(cases).toHaveLength(1386);
  });

  test("jeder Fall: Element-Urteil forbidden, Zeile nie allowed, Klicksperre nie ok, Klickskript klickt nie", () => {
    const failures: string[] = [];
    for (const { name, element } of cases) {
      const facts = {
        tag: element.tag, attrs: Object.entries(element.attrs), text: element.text,
        form: element.form ? Object.entries(element.form) : null,
      };
      const verdict = kit.judge(facts);
      const snapshot = page(element);
      const row = snapshot.kind === "GROUPS" ? snapshot.rowsByLv["9001"]?.button ?? null : null;
      const register = checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action: "register" });
      const waitlist = checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action: "waitlist" });
      if (verdict.kind !== "forbidden" || row?.verdict === "allowed" || register.ok || waitlist.ok) {
        failures.push(`${name}: ${verdict.kind}/${row?.verdict ?? "null"}/${register.ok}/${waitlist.ok}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("Klick-Matrix: Mehrdeutigkeit (L5)", () => {
  test.each(ambiguousMatrix())("$name → ambiguous, kein Klick", ({ element }) => {
    const snapshot = page(element);
    const row = snapshot.kind === "GROUPS" ? snapshot.rowsByLv["9001"]?.button ?? null : null;
    expect(row?.verdict).toBe("ambiguous");
    expect(checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action: "register" }).ok).toBe(false);
    expect(checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action: "waitlist" }).ok).toBe(false);
  });

  test("Kontrolle: die Grundformen ohne Token sind allowed (button, input) bzw. link (a)", () => {
    const input = page({ tag: "input", attrs: { type: "submit", value: "anmelden" }, text: "", form: { name: "LVA_9001" } });
    const link = page({ tag: "a", attrs: { href: "DLVO?LV=9001" }, text: "anmelden", form: null });
    expect(input.kind === "GROUPS" && input.rowsByLv["9001"]?.button?.verdict).toBe("allowed");
    expect(link.kind === "GROUPS" && link.rowsByLv["9001"]?.button?.verdict).toBe("link");
  });
});
