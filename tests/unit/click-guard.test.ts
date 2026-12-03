import { describe, expect, test } from "vitest";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import type { ButtonAction, ClickTarget, GroupRow, PageSnapshot } from "../../src/core/lpis/model.js";
import cases from "../gemeinsam/klick-faelle.json" with { type: "json" };

const labels: Record<ButtonAction, string> = {
  register: "anmelden",
  waitlist: "eintragen",
  unregister: "abmelden",
  "leave-waitlist": "austragen",
};

function row(lv: string, action: ButtonAction | null, enabled = true): GroupRow {
  return { lv, free: 3, button: action ? { action, label: labels[action], enabled } : null };
}

function page(snapshotId: number, rows: readonly GroupRow[]): PageSnapshot {
  return {
    kind: "GROUPS",
    snapshotId,
    opensAt: null,
    alert: null,
    rowsByLv: Object.fromEntries(rows.map((entry) => [entry.lv, entry])),
  };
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

describe("Klicksperre (L1, L2)", () => {
  test("erlaubt einen aktiven Anmelde- oder Warteliste-Button im aktuellen Dokument", () => {
    expect(checkClick(current, null, target("1001"))).toEqual({ ok: true, value: row("1001", "register") });
    expect(checkClick(current, 6, target("1002", "waitlist")).ok).toBe(true);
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
    { name: "bei falscher Aktion", snapshot: current, last: null, wish: target("1002", "register"), reason: "action-mismatch" },
    { name: "auf deaktiviertem Button", snapshot: current, last: null, wish: target("1003"), reason: "button-disabled" },
  ])("verweigert den Klick $name", ({ snapshot, last, wish, reason }) => {
    expect(checkClick(snapshot, last, wish)).toEqual({ ok: false, error: { code: "invalid-state", details: reason } });
  });

  test("verweigert eine Abmeldeaktion auch dann, wenn der Typ umgangen wird", () => {
    const forced = { lv: "1001", action: "unregister", snapshotId: 7 } as unknown as ClickTarget;
    expect(checkClick(current, null, forced)).toEqual({
      ok: false,
      error: { code: "invalid-state", details: "forbidden-action" },
    });
  });

  test.each(cases)("$name", ({ button, targetAction, snapshotId, lastClickedSnapshotId, refusal }) => {
    const entry: GroupRow = { ...row("1001", null), button: button as NonNullable<GroupRow["button"]> };
    const wish = target("1001", targetAction as ClickTarget["action"], snapshotId);
    const decision = checkClick(page(7, [entry]), lastClickedSnapshotId, wish);
    const expected = refusal === null
      ? { ok: true, value: entry }
      : { ok: false, error: { code: "invalid-state", details: refusal } };
    expect(decision).toEqual(expected);
  });
});
