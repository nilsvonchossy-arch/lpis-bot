import { describe, expect, test } from "vitest";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import { courseReader, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import { createElementJudge } from "../../src/core/lpis/element-facts.js";
import type { ButtonAction, ClickTarget, ElementFacts, GroupRow, PageSnapshot } from "../../src/core/lpis/model.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import cases from "../gemeinsam/klick-faelle.json" with { type: "json" };
import { rowControl } from "../gemeinsam/row-control.js";

const kit = createElementJudge();
const reader = courseReader();

function row(lv: string, action: ButtonAction | null, enabled = true): GroupRow {
  return { lv, free: 3, button: action ? rowControl(action, enabled, { lv }) : null };
}

function page(snapshotId: number, rows: readonly GroupRow[]): PageSnapshot {
  return { kind: "GROUPS", snapshotId, opensAt: null, alert: null, rowsByLv: Object.fromEntries(rows.map((entry) => [entry.lv, entry])) };
}

const current = page(7, [
  row("1001", "register"),
  row("1002", "waitlist"),
  row("1003", "register", false),
  row("1004", "unregister"),
  row("1005", "leave-waitlist"),
  row("1006", null),
]);

function target(lv: string, action: ClickTarget["action"] = "register", snapshotId = 7): ClickTarget {
  return { lv, action, snapshotId };
}

type Case = (typeof cases)[number];
const facts = (element: Case["element"]): ElementFacts => ({
  tag: element.tag,
  attrs: Object.entries(element.attrs as Record<string, string>),
  text: element.text,
  form: element.form ? Object.entries(element.form as Record<string, string>) : null,
});

/** Die ganze Kette: Handknoten → Leser (Erhebung, Urteil, Zeile) → Snapshot → Klicksperre. */
function scanned(element: Case["element"]): PageSnapshot {
  const control = el(element.tag, element.attrs as Record<string, string>, element.text ? [text(element.text)] : []);
  const cell = element.form ? el("form", element.form as Record<string, string>, [control]) : control;
  const scan = reader.scan(root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [cell]),
  ])])));
  if (scan.kind !== "GROUPS") throw new Error("keine Gruppenseite");
  return snapshotFromScan(scan, 7);
}

describe("Klicksperre (L1, L2), dünn", () => {
  test("erlaubt eine passende Anmeldung und verweigert WLADD ohne Signatur", () => {
    expect(checkClick(current, null, target("1001"))).toEqual({ ok: true, value: row("1001", "register") });
    expect(checkClick(current, 6, target("1002", "waitlist"))).toEqual({ ok: false, error: { code: "invalid-state", details: "unknown-signature" } });
  });

  test.each([
    { name: "ohne Dokument", snapshot: null, last: null, wish: target("1001"), reason: "no-groups-page" },
    { name: "auf ausgeloggter Seite", snapshot: { kind: "LOGGED_OUT" } as const, last: null, wish: target("1001"), reason: "no-groups-page" },
    { name: "auf veraltetem Dokument", snapshot: current, last: null, wish: target("1001", "register", 6), reason: "stale-snapshot" },
    { name: "zweimal auf demselben Dokument", snapshot: current, last: 7, wish: target("1001"), reason: "already-clicked" },
    { name: "für eine fremde LV", snapshot: current, last: null, wish: target("9999"), reason: "unknown-lv" },
    { name: "für geerbte Objektschlüssel", snapshot: current, last: null, wish: target("toString"), reason: "unknown-lv" },
    { name: "ohne Button", snapshot: current, last: null, wish: target("1006"), reason: "no-button" },
    { name: "auf abmelden", snapshot: current, last: null, wish: target("1004"), reason: "forbidden-action" },
    { name: "auf austragen", snapshot: current, last: null, wish: target("1005"), reason: "forbidden-action" },
    { name: "bei falscher Aktion", snapshot: current, last: null, wish: target("1001", "waitlist"), reason: "action-mismatch" },
    { name: "auf deaktiviertem Button", snapshot: current, last: null, wish: target("1003"), reason: "button-disabled" },
  ])("verweigert den Klick $name", ({ snapshot, last, wish, reason }) => {
    expect(checkClick(snapshot, last, wish)).toEqual({ ok: false, error: { code: "invalid-state", details: reason } });
  });

  test("verweigert eine Abmeldeaktion auch dann, wenn der Typ umgangen wird", () => {
    const forced = { lv: "1001", action: "unregister", snapshotId: 7 } as unknown as ClickTarget;
    expect(checkClick(current, null, forced)).toEqual({ ok: false, error: { code: "invalid-state", details: "forbidden-action" } });
  });

  test("deny wins auf den Fakten: ein von Hand gesetztes allowed mit verbotenen Fakten wird abgelehnt, auch bei altem Snapshot", () => {
    const forged: GroupRow = { lv: "1001", free: 3, button: { ...rowControl("register"), facts: { ...rowControl("register").facts, attrs: [["type", "submit"], ["value", "anmelden"], ["data-x", "LVDEL"]] } } };
    expect(checkClick(page(7, [forged]), null, target("1001", "register", 6))).toEqual({ ok: false, error: { code: "invalid-state", details: "forbidden-action" } });
  });
});

describe("Gemeinsame Klick-Fälle (tests/gemeinsam/klick-faelle.json)", () => {
  test.each(cases)("$name", (entry) => {
    const verdict = kit.judge(facts(entry.element));
    expect(verdict.kind).toBe(entry.verdict);
    if ("action" in entry && (verdict.kind === "allowed" || verdict.kind === "link")) {
      expect(verdict.action).toBe(entry.action);
    }
    const snapshot = scanned(entry.element);
    const decision = checkClick(snapshot, null, target("9001", entry.targetAction as ClickTarget["action"]));
    if (entry.refusal === null) {
      expect(decision.ok).toBe(true);
    } else {
      expect(decision).toEqual({ ok: false, error: { code: "invalid-state", details: entry.refusal } });
    }
  });

  test("jeder Fall ohne Freigabe endet nie mit ok (L2)", () => {
    for (const entry of cases.filter((item) => item.verdict !== "allowed")) {
      expect(checkClick(scanned(entry.element), null, target("9001", "register")).ok).toBe(false);
      expect(checkClick(scanned(entry.element), null, target("9001", "waitlist")).ok).toBe(false);
    }
  });
});

describe("D-087: Wartelisten-Signaturen", () => {
  test.each([
    ["WLDEL", "eintragen", "waitlist", "forbidden-action"],
    ["WLADD", "austragen", "waitlist", "forbidden-action"],
    ["WLADD", "Weiter", "waitlist", "unknown-signature"],
    ["WLADD", "Eintragen", "waitlist", "unknown-signature"],
    ["WLADD", "eintragen", "register", "action-mismatch"],
    ["LVA", "anmelden", "waitlist", "action-mismatch"],
  ] as const)("%s/%s bei Ziel %s wird mit %s abgelehnt", (prefix, value, action, details) => {
    const snapshot = scanned({
      tag: "input", attrs: { type: "submit", value }, text: "", form: { name: `${prefix}_9001` },
    } as Case["element"]);
    expect(checkClick(snapshot, null, target("9001", action))).toEqual({ ok: false, error: { code: "invalid-state", details } });
  });
});
