import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { courseMarkup, studyPlanPage } from "../../fakelpis/pages.js";
import { loadScenario, standardScenario } from "../../fakelpis/scenario.js";
import { courseReader, createCourseReader } from "../../src/core/lpis/course-page.js";
import type { CourseGroups } from "../../src/core/lpis/model.js";
import { buildPlanView } from "../../src/core/lpis/plan-view.js";
import { parseStudyPlanPage } from "../../src/core/lpis/study-plan-page.js";
import type { Result } from "../../src/core/ports.js";
import { planLimits } from "../../src/shared/app-bridge.js";
import { isPlanView } from "../../src/shared/ipc-contract.js";
import { elements, parseHtml } from "../gemeinsam/html-tree.js";

function value<T>(result: Result<T, { code: string }>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/lpis/synthetisch/${name}.html`, import.meta.url), "utf8");
const { readPlanGroups } = courseReader();
const read = (html: string) => readPlanGroups(parseHtml(html));
const open = fixture("lv-offen");
const locked = fixture("lv-gesperrt");
const booked = fixture("lv-gebucht");
const plan = value(parseStudyPlanPage(parseHtml(fixture("studienplan"))));
const fetchedAt = Date.UTC(2026, 11, 1) / 1000;
const opening = Date.UTC(2026, 11, 3, 15, 30) / 1000;
const closing = Date.UTC(2026, 11, 10, 11) / 1000;
const empty = value(read(courseMarkup(standardScenario.planPoints[0], [], 0, true, false)));
const courses = (first: CourseGroups, second = empty) => new Map([["900002", second], ["900001", first]]);

describe("Gruppen für den Studienplan lesen (D-361)", () => {
  test("offen mit bis-Frist, Warteliste und Link, ohne Seiteneffekte oder Formulardaten", () => {
    const doc = parseHtml(open);
    const keys = Reflect.ownKeys(doc);
    // Auch als in die Seite übertragene Funktion ohne Urteils-Kit nutzbar.
    const run = Function("document", `return (${createCourseReader.toString()})().readPlanGroups(document);`);
    expect(run(doc)).toEqual({
      ok: true, value: {
        opensAt: null, closesAt: closing,
        groups: [
          { lv: "9001", free: 19, capacity: 25, waitlist: 0, waitlistPosition: null },
          { lv: "9002", free: 0, capacity: 25, waitlist: 2, waitlistPosition: null },
        ],
      },
    });
    expect(Reflect.ownKeys(doc)).toEqual(keys);
    expect([...elements(doc)].some((element) => element.clicked)).toBe(false);
  });

  test("gesperrt mit ab ohne bis", () => {
    expect(value(read(locked))).toEqual({
      opensAt: opening, closesAt: null,
      groups: [{ lv: "9001", free: 25, capacity: 25, waitlist: 0, waitlistPosition: null }],
    });
  });

  test("gebucht mit eigener Position 2 von 3, in der PlanView nur die Größe", () => {
    const result = value(read(booked));
    expect(result).toEqual({
      opensAt: null, closesAt: null,
      groups: [
        { lv: "9001", free: 18, capacity: 25, waitlist: null, waitlistPosition: null },
        { lv: "9002", free: 0, capacity: 25, waitlist: 3, waitlistPosition: 2 },
      ],
    });
    const view = value(buildPlanView(plan, courses(result), fetchedAt));
    expect(view.planPoints[0].groups[1]).toEqual({ lv: "9002", free: 0, capacity: 25, waitlist: 3 });
  });

  test.each([
    ["?", null, null], ["? / 25", null, 25], ["3 / —", 3, null], ["-2 / 4", null, 4],
    ["1.5 / 4", null, 4], ["0 / 0", 0, 0], ["2 / 9007199254740992", 2, null],
  ])("fehlende oder unbekannte Zahlen bei %s", (pair, free, capacity) => {
    const result = value(read(locked.replace("25 / 25", pair).replace(">0</div>", ">?</div>")));
    expect(result.groups[0]).toEqual({ lv: "9001", free, capacity, waitlist: null, waitlistPosition: null });
  });

  test("einzelne Position ist keine Größe, reines Zahlenpaar ohne Beschriftung keine Warteliste", () => {
    const html = booked.replace(" / Anzahl Wartelisteneinträge", "").replace("2 / 3", "2")
      .replace("18 / 25</div>", "18 / 25</div><div>3 / 7</div>");
    expect(value(read(html)).groups).toMatchObject([
      { waitlistPosition: null, waitlist: null }, { waitlistPosition: 2, waitlist: null },
    ]);
  });

  test("kombiniertes Feld mit nur einer Zahl bleibt unbekannt, ein Paar im Titel ist eindeutig", () => {
    expect(value(read(booked.replace("2 / 3", "2"))).groups[1]).toMatchObject({ waitlistPosition: null, waitlist: null });
    const inTitle = booked.replace('einträge">2 / 3', 'einträge: 2 / 3">');
    expect(value(read(inTitle)).groups[1]).toMatchObject({ waitlistPosition: 2, waitlist: 3 });
  });

  test("beide Zeitarten bleiben getrennt, Anmeldezeit im Status zählt nicht", () => {
    const html = locked.replace("</form>", '</form><div class="timestamp">bis 10.12.2026 12:00</div>')
      .replace("Anmeldung nicht möglich", '<div class="timestamp">ab 01.01.2026 00:00</div>');
    expect(value(read(html))).toMatchObject({ opensAt: opening, closesAt: closing });
  });

  test.each(["ab bald", "ab 31.02.2026 10:00", "ab 03.12.2026 16:30:01", "bis 01.12.2026 25:00",
    "ab 29.03.2026 02:30", "ab 25.10.2026 02:30"])("keine geratene Zeit bei %s", (stamp) => {
    expect(read(locked.replace("ab 03.12.2026 16:30", stamp))).toEqual({ ok: false, error: { code: "invalid-time" } });
  });

  test.each([
    ["fehlende Tabelle", "<p>Bitte warten</p>", "layout-unknown"],
    ["zweite Tabelle", open + locked, "layout-unknown"],
    ["fehlende zweite LV trotz Semesterzahl", open.replace(">9002</a>", "></a>"), "layout-unknown"],
    ["mehrere Nummern in einer Zelle", open.replace(">9002</a>", ">9002</a><a>9003</a>"), "layout-unknown"],
    ["doppelte LV", open.replaceAll("9002", "9001"), "duplicate-lv"],
    ["mehr frei als gesamt", open.replace("19 / 25", "26 / 25"), "conflicting-counts"],
    ["Position über Größe", booked.replace("2 / 3", "4 / 3"), "conflicting-counts"],
    ["zwei Größen", booked.replace("2 / 3</div>", '2 / 3</div><div title="Anzahl Warteliste">4</div>'), "conflicting-counts"],
    ["Titel und Text verschieden", booked.replace('einträge">', 'einträge: 2 / 5">'), "conflicting-counts"],
    ["zwei Öffnungen", locked.replace("</form>", '</form><div class="timestamp">ab 03.12.2026 16:31</div>'), "invalid-time"],
    ["Ende vor Öffnung", locked.replace("</form>", '</form><div class="timestamp">bis 01.12.2026 16:30</div>'), "invalid-time"],
  ])("%s verwirft die ganze Seite", (_name, html, code) => {
    expect(read(html)).toEqual({ ok: false, error: { code } });
  });
});

describe("Studienplan und gelesene Gruppen → PlanView", () => {
  test("SPP-Zuordnung in Planreihenfolge, explizit leerer Planpunkt und Unix-Sekunden", () => {
    const view = value(buildPlanView(plan, courses(value(read(locked))), fetchedAt));
    expect(isPlanView(view)).toBe(true);
    expect(view).toEqual({
      fetchedAt, planPoints: [
        { sppId: "900001", title: "Test-Planpunkt", opensAt: opening,
          groups: [{ lv: "9001", free: 25, capacity: 25, waitlist: 0 }] },
        { sppId: "900002", title: "Test-Unterpunkt", opensAt: null, groups: [] },
      ],
    });
  });

  test.each(["standard", "S24"])("Übungs-LPIS %s mit Wiener Sommerzeit und Tabellenreihenfolge", (id) => {
    const scenario = id === "S24" ? loadScenario(id) : standardScenario;
    const point = scenario.planPoints[0];
    const study = value(parseStudyPlanPage(parseHtml(studyPlanPage(scenario.planPoints, "demo"))));
    const start = Date.UTC(2026, 6, 1, 8);
    const end = scenario.closesAfterSec === undefined ? undefined : start + scenario.closesAfterSec * 1000;
    const rows = [...point.groups].reverse().map(({ lv, free, capacity }) => ({ lv, free, capacity, waiting: null }));
    const result = value(read(courseMarkup(point, rows, start, scenario.opensInSec < 0, false, undefined, end)));
    expect(result.closesAt).toBe(id === "S24" ? start / 1000 + 1800 : null);
    const view = value(buildPlanView(study, new Map([[point.sppId, result]]), fetchedAt));
    expect(view.planPoints).toEqual([{
      sppId: point.sppId, title: point.name, opensAt: id === "S24" ? null : start / 1000,
      groups: rows.map(({ lv, free, capacity }) => ({ lv, free, capacity, waitlist: null })),
    }]);
  });

  test("fehlende oder fremde Seite ist kein leerer Planpunkt", () => {
    const maps = [new Map([["900001", empty]]), courses(empty).set("900003", empty)];
    for (const map of maps) {
      expect(buildPlanView(plan, map, fetchedAt)).toEqual({ ok: false, error: { code: "course-mismatch" } });
    }
  });

  test("doppelte Planpunkt- und Gruppen-IDs ergeben keinen Teilplan", () => {
    const first = value(read(locked));
    const duplicate = { ok: false, error: { code: "duplicate-id" } };
    expect(buildPlanView({ ...plan, planPoints: [plan.planPoints[0], plan.planPoints[0]] }, courses(first), fetchedAt)).toEqual(duplicate);
    expect(buildPlanView(plan, courses(first, first), fetchedAt)).toEqual(duplicate);
    expect(buildPlanView(plan, courses({ ...first, groups: [...first.groups, ...first.groups] }), fetchedAt)).toEqual(duplicate);
  });

  test("Listen und Zeitpunkte an den Host-Grenzen, nie abschneiden", () => {
    const points = Array.from({ length: planLimits.planPoints }, (_, i) => ({ ...plan.planPoints[0], sppId: String(i) }));
    const map = new Map(points.map(({ sppId }) => [sppId, empty]));
    const groups = Array.from({ length: planLimits.groupsPerPoint }, (_, i) => ({
      lv: String(1000 + i), free: null, capacity: null, waitlist: null, waitlistPosition: null,
    }));
    map.set("0", { ...empty, groups, opensAt: planLimits.maxInstantSec });
    const full = { ...plan, planPoints: points };
    expect(buildPlanView(full, map, planLimits.maxInstantSec).ok).toBe(true);
    expect(buildPlanView({ ...plan, planPoints: [...points, plan.planPoints[0]] }, map, fetchedAt).ok).toBe(false);
    expect(buildPlanView(plan, courses({ ...empty, groups: [...groups, { ...groups[0], lv: "9999" }] }), fetchedAt).ok).toBe(false);
    for (const invalid of [-1, NaN, Infinity, planLimits.maxInstantSec + 60]) {
      expect(buildPlanView(plan, courses(empty), invalid).ok).toBe(false);
      expect(buildPlanView(plan, courses({ ...empty, opensAt: invalid }), fetchedAt).ok).toBe(false);
    }
  });

  test("Host-Schema und Widersprüche auch bei direkt übergebenen Gruppen prüfen", () => {
    const first = value(read(locked));
    for (const patch of [{ lv: "12345" }, { free: -1 }, { free: 26 }, { waitlist: 0.1 }, { waitlistPosition: 1 }]) {
      const bad = { ...first, groups: [{ ...first.groups[0], ...patch }] };
      expect(buildPlanView(plan, courses(bad), fetchedAt).ok).toBe(false);
    }
    const long = { ...plan.planPoints[0], name: "x".repeat(2001) };
    expect(buildPlanView({ ...plan, planPoints: [long, plan.planPoints[1]] }, courses(empty), fetchedAt).ok).toBe(false);
    expect(buildPlanView(plan, courses({ ...first, opensAt: opening + 1 }), fetchedAt).ok).toBe(false);
  });
});
