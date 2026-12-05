import { describe, expect, test } from "vitest";
import { chooseTarget, nextLoadAt, retryPause, runFireLoop } from "../../src/core/engine/fire-loop.js";
import type { ButtonAction, ClickTarget, GroupRow, PageSnapshot } from "../../src/core/lpis/model.js";
import type { PageAdapter, Result } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";

function groups(id: number, rows: Record<string, [ButtonAction | null, boolean, number | null]>): PageSnapshot {
  const rowsByLv: Record<string, GroupRow> = {};
  for (const [lv, [action, enabled, free]] of Object.entries(rows)) {
    rowsByLv[lv] = { lv, free, button: action ? rowControl(action, enabled, { lv }) : null };
  }
  return { kind: "GROUPS", snapshotId: id, opensAt: null, alert: null, rowsByLv };
}

/** Skriptbarer Adapter: liefert Ladeergebnisse nacheinander, protokolliert Zeitpunkte und Klicks. */
function adapter(
  clock: JumpClock,
  loads: (index: number) => Result<PageSnapshot>,
  clicks: (target: ClickTarget) => Result<PageSnapshot>,
  options: { loadTime?: number; scans?: () => Result<PageSnapshot> } = {},
) {
  const log = { loadTimes: [] as number[], clicks: [] as ClickTarget[], clickTimes: [] as number[], scanTimes: [] as number[], active: 0, maxActive: 0 };
  const track = async <T>(run: () => T) => {
    log.active += 1;
    log.maxActive = Math.max(log.maxActive, log.active);
    clock.advance(options.loadTime ?? 0.03);
    const value = run();
    log.active -= 1;
    return value;
  };
  const page: PageAdapter = {
    loadAndScan: (_url, admit) => viaAdmission(admit, () => {
      log.loadTimes.push(clock.time);
      return track(() => loads(log.loadTimes.length - 1));
    }),
    scan: () => {
      log.scanTimes.push(clock.time);
      return options.scans ? Promise.resolve(options.scans()) : track(() => loads(0));
    },
    clickAndWait: (target, admit) => viaAdmission(admit, () => {
      log.clicks.push(target);
      log.clickTimes.push(clock.time);
      return track(() => clicks(target));
    }, "click"),
  };
  return { page, log };
}

/** AC-08: Sanftheits-Zähler, höchstens 15 Seitenaufrufe je Auftrag in den ersten 10 s. Nie aus der Implementierung ableiten. */
const acLoadLimit = 15;
/** 04 §10 und AC-08 als feste Sollwerte (L3.3): nie aus der Konfiguration übernehmen. */
const acMinPause = 0.15;
const acTriesPerGroup = 3;
const acGiveUpAfter = 120;

const job = { target: course("https://fake/DLVO"), groups: ["9001", "9002"], fireAt: 1100, waitlist: "firstChoice" as const };
const open = (id: number) => groups(id, { "9001": ["register", true, 5], "9002": ["register", true, 5] });

describe("Feuer-Schleife", () => {
  test("lädt zur Feuerzeit frisch, klickt die Erstwahl und endet angemeldet", async () => {
    const clock = new JumpClock(1000);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }),
      (target) => ({ ok: true, value: groups(99, { [target.lv]: ["unregister", true, 4] }) }));
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toMatchObject({ kind: "REGISTERED", lv: "9001" });
    expect(log.loadTimes[0]).toBeGreaterThanOrEqual(job.fireAt);
    expect(log.clicks).toEqual([{ snapshotId: 1, lv: "9001", action: "register" }]);
    expect(report).toMatchObject({ loads: 1, clicks: 1 });
    expect(report.firstLoadLate).toBeGreaterThanOrEqual(0);
  });

  test("erkennt eine bestehende Anmeldung oder Warteliste ohne Klick", async () => {
    for (const [action, kind] of [["unregister", "REGISTERED"], ["leave-waitlist", "WAITLISTED"]] as const) {
      const clock = new JumpClock(1000);
      const { page, log } = adapter(clock, () => ({ ok: true, value: groups(1, { "9002": [action, true, 0] }) }), () => {
        throw new Error("kein Klick erwartet");
      });
      expect((await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock)).result).toMatchObject({ kind, lv: "9002", classification: { kind: kind === "REGISTERED" ? "ALREADY_REGISTERED" : "WAITLISTED" } });
      expect(log.clicks).toEqual([]);
    }
  });

  test("Warteliste der Erstwahl, wenn alle voll sind", async () => {
    const clock = new JumpClock(1000);
    const full = () => groups(1, { "9001": ["waitlist", true, 0], "9002": ["register", true, 0] });
    const { page, log } = adapter(clock, () => ({ ok: true, value: full() }),
      () => ({ ok: true, value: groups(2, { "9001": ["leave-waitlist", true, 0] }) }));
    expect((await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock)).result).toMatchObject({ kind: "WAITLISTED", lv: "9001" });
    expect(log.clicks[0]?.action).toBe("waitlist");
  });

  test("gesperrt: Backoff nach AC-08, nie parallel, NEVER_OPENED nach 30 s", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: groups(i + 1, { "9001": ["register", false, 5] }) }),
      () => ({ ok: false, error: { code: "invalid-state" } }));
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toEqual({ kind: "NEVER_OPENED" });
    expect(log.maxActive).toBe(1);
    const gaps = log.loadTimes.slice(1).map((time, i) => time - (log.loadTimes[i] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(acMinPause - 1e-9);
    const firstTen = log.loadTimes.filter((time) => time < job.fireAt + 10).length;
    expect(firstTen).toBeLessThanOrEqual(acLoadLimit);
    expect(log.loadTimes.filter((time) => time < job.fireAt + 2).length).toBeLessThanOrEqual(Math.ceil(2 / 0.15));
  });

  // AC-08 / fakelpis/gentleness.ts: höchstens 15 Seitenaufrufe je Auftrag in den ersten 10 s (fester Sollwert).
  test.each([0, 0.03, 0.1, 0.2, 0.6])("B3: gesperrte Gruppe, Ladezeit %s s → ≤ 15 Aufrufe in 10 s, Takt ≥ 0,15 s, 0,15 s nur in den ersten 2 s", async (loadTime) => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: groups(i + 1, { "9001": ["register", false, 5] }) }),
      () => ({ ok: false, error: { code: "io" } }), { loadTime });
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toEqual({ kind: "NEVER_OPENED" });
    expect(log.loadTimes.filter((time) => time < job.fireAt + 10).length).toBeLessThanOrEqual(acLoadLimit);
    const gaps = log.loadTimes.slice(1).map((time, i) => [time - (log.loadTimes[i] ?? 0), (log.loadTimes[i] ?? 0) - job.fireAt] as const);
    for (const [gap, since] of gaps) {
      expect(gap).toBeGreaterThanOrEqual(0.15 - 1e-9);
      if (since >= 2) expect(gap).toBeGreaterThanOrEqual(0.5 - 1e-9);
      if (since >= 10) expect(gap).toBeGreaterThanOrEqual(2 - 1e-9);
    }
    // Auch nach dem Burst wird im Fenster weiter (sanft) geladen, nicht erst nach 10 s.
    expect(log.loadTimes.some((time) => time >= job.fireAt + 2 && time < job.fireAt + 10)).toBe(true);
    expect(log.maxActive).toBe(1);
  });

  /** Prüft L3 nach AC-08 an den Startzeiten der Seitenaufrufe (Sollwerte fest, nicht aus der Konfiguration). */
  function expectGentle(loadTimes: readonly number[], fireAt: number) {
    expect(loadTimes.filter((time) => time >= fireAt && time < fireAt + 10).length).toBeLessThanOrEqual(acLoadLimit);
    for (let i = 1; i < loadTimes.length; i++) {
      const since = (loadTimes[i - 1] ?? 0) - fireAt;
      const gap = (loadTimes[i] ?? 0) - (loadTimes[i - 1] ?? 0);
      expect(gap).toBeGreaterThanOrEqual(0.15 - 1e-9);
      if (since >= 2) expect(gap).toBeGreaterThanOrEqual(0.5 - 1e-9);
      if (since >= 10) expect(gap).toBeGreaterThanOrEqual(2 - 1e-9);
    }
  }

  // D-043 Auflage: Reloads nach stale-snapshot zählen in dieselben Grenzen und bilden keine Umgehungsschleife.
  test.each([0, 0.03, 0.2])("D-043: Dauer-Navigation (jeder Klick stale), Ladezeit %s s → ≤ 15 in 10 s, Backoff, 0 Klicks, Ende mit 120 s", async (loadTime) => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }),
      () => ({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }), { loadTime });
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toEqual({ kind: "GAVE_UP" });
    expect(report.clicks).toBe(0);
    // L3.1: Absenden zählt ins selbe Fensterbudget; Laden + Absenden zusammen ≤ 15 in den ersten 10 s (AC-08).
    // Ein Klick auf ein veraltetes Dokument wird vor dem Auslösen abgelehnt und sendet nichts (D-128: keine Buchung);
    // gegen die Grenze zählen deshalb die tatsächlichen Navigationen (Loads).
    expect(log.clicks.length).toBeLessThanOrEqual(log.loadTimes.length);
    const navigations = [...log.loadTimes];
    expect(navigations.filter((time) => time >= job.fireAt && time < job.fireAt + 10).length).toBeLessThanOrEqual(acLoadLimit);
    expectGentle(log.loadTimes, job.fireAt);
    expect(Math.max(...log.loadTimes)).toBeLessThan(job.fireAt + 120);
    expect(clock.time).toBeLessThan(job.fireAt + 120 + 2 + loadTime * 2 + 1e-9);
    expect(log.maxActive).toBe(1);
  });

  test("LB-FIRE-REASON / LB-28 2b: Dauertausch, 0 Klicks, gleicher Takt und dieselbe Frist", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }),
      () => ({ ok: false, error: { code: "invalid-state", details: "button-changed" } }));
    let clicks = 0;
    const report = await runFireLoop({ ...job, onClick: () => { clicks += 1; } }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report).toMatchObject({ result: { kind: "GAVE_UP" }, clicks: 0, lastAnswer: "button-changed" });
    expect(log.clicks.length).toBeGreaterThan(0);
    expect(clicks).toBe(0);
    expectGentle(log.loadTimes, job.fireAt);
    expect(log.maxActive).toBe(1);
    expect(Math.max(...log.loadTimes)).toBeLessThan(job.fireAt + acGiveUpAfter);
    expect(clock.time).toBe(job.fireAt + acGiveUpAfter);
  });

  test("LB-FIRE-REASON: eine frühe Vollmeldung wird durch spätere Netzfehler ersetzt", async () => {
    const clock = new JumpClock(1000, 0);
    const { page } = adapter(clock, (i) => i === 0
      ? { ok: true, value: groups(1, { "9001": ["register", true, 0], "9002": ["register", true, 0] }) }
      : { ok: false, error: { code: "io" } },
    () => { throw new Error("kein Klick erwartet"); });
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report).toMatchObject({ result: { kind: "GAVE_UP" }, clicks: 0, lastAnswer: "network" });
  });

  test("D-043: abwechselnd stale und gesperrte Gruppe → dieselben Grenzen, 0 Klicks", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock,
      (i) => ({ ok: true, value: i % 2 === 0 ? open(i + 1) : groups(i + 1, { "9001": ["register", false, 5], "9002": ["register", false, 5] }) }),
      () => ({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }));
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    // Jeder zweite Scan zeigt alles gesperrt: nach GIVE_UP_IF_LOCKED (30 s) endet der Lauf mit NEVER_OPENED.
    expect(report.result).toEqual({ kind: "NEVER_OPENED" });
    expect(clock.time).toBeGreaterThan(job.fireAt + 30);
    expect(report.clicks).toBe(0);
    expectGentle(log.loadTimes, job.fireAt);
  });

  test("B3: nextLoadAt hält das Budget auch bei Aufrufen ohne Ladezeit", () => {
    let now = job.fireAt;
    let inWindow = 0;
    while (now < job.fireAt + 10) {
      inWindow += 1;
      now = nextLoadAt(job.fireAt, now, now, inWindow);
    }
    expect(inWindow).toBeLessThanOrEqual(acLoadLimit);
    expect(nextLoadAt(job.fireAt, job.fireAt + 3, job.fireAt + 3, acLoadLimit)).toBe(job.fireAt + 10);
    expect(nextLoadAt(job.fireAt, job.fireAt + 20, job.fireAt + 20, acLoadLimit)).toBe(job.fireAt + 22);
  });

  test("B6: Laden beginnt vor 120 s und endet danach → kein Klick mehr, GAVE_UP", async () => {
    const clock = new JumpClock(1000, 0);
    const deadline = job.fireAt + 120;
    const { page, log } = adapter(clock,
      // Aktiv, aber voll (Regel none: kein Ziel); ein Platz wird erst nach der Frist frei.
      (i) => ({ ok: true, value: groups(i + 1, { "9001": ["register", true, clock.time > deadline ? 5 : 0] }) }),
      () => ({ ok: false, error: { code: "io" } }), { loadTime: 2.5 });
    const report = await runFireLoop({ ...job, groups: ["9001"], waitlist: "none" }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toEqual({ kind: "GAVE_UP" });
    expect(log.clicks).toEqual([]);
    expect(Math.max(...log.loadTimes)).toBeLessThan(deadline);
  });

  test("B8: Uhrwarnungen des Auftrags stehen unverändert im Bericht", async () => {
    const clock = new JumpClock(1000);
    const { page } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }),
      (target) => ({ ok: true, value: groups(99, { [target.lv]: ["unregister", true, 4] }) }));
    const report = await runFireLoop({ ...job, clockWarnings: ["web-outliers", "web-clamped"] }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.clockWarnings).toEqual(["web-outliers", "web-clamped"]);
    const other = new JumpClock(1000);
    const second = adapter(other, (i) => ({ ok: true, value: open(i + 1) }),
      (target) => ({ ok: true, value: groups(99, { [target.lv]: ["unregister", true, 4] }) }));
    expect((await runFireLoop(job, boundGate(second.page, other, { fireAt: job.fireAt }).gate, other)).clockWarnings).toEqual([]);
  });

  test("B4/S12: Warteseite 20 s wird auf dem geladenen Dokument abgewartet, kein Zusatz-Reload", async () => {
    const clock = new JumpClock(1000, 0);
    const busyUntil = job.fireAt + 20;
    const table = (id: number) => groups(id, { "9001": ["register", true, 5] });
    const { page, log } = adapter(clock, (i) => (i === 0 ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: table(i + 1) }),
      (target) => ({ ok: true, value: groups(99, { [target.lv]: ["unregister", true, 4] }) }),
      { scans: () => (clock.time < busyUntil ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: table(1) }) });
    const report = await runFireLoop({ ...job, groups: ["9001"] }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(log.loadTimes.filter((time) => time < busyUntil)).toHaveLength(1);
    expect(report).toMatchObject({ result: { kind: "REGISTERED", lv: "9001" }, loads: 1, clicks: 1 });
    expect(log.clicks).toEqual([{ snapshotId: 1, lv: "9001", action: "register" }]);
    expect(log.scanTimes.length).toBeGreaterThan(0);
  });

  test("B4: Warteseite länger als BUSY_TIMEOUT (90 s) → danach erst neu laden", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => (i === 0 ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: { kind: "NO_TABLE" } }),
      () => ({ ok: false, error: { code: "io" } }), { scans: () => ({ ok: true, value: { kind: "BUSY" } }) });
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toEqual({ kind: "LAYOUT" });
    expect(log.loadTimes).toHaveLength(2);
    expect((log.loadTimes[1] ?? 0) - job.fireAt).toBeGreaterThanOrEqual(90);
  });

  test("höchstens 3 Klicks je Gruppe, dann Aufgabe nach 120 s", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: groups(i + 1, { "9001": ["register", true, 5] }) }),
      (target) => ({ ok: true, value: groups(500, { [target.lv]: ["register", true, 5] }) }));
    const report = await runFireLoop({ ...job, groups: ["9001"] }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(log.clicks).toHaveLength(acTriesPerGroup);
    expect(report.result).toEqual({ kind: "GAVE_UP" });
    expect(clock.time).toBeGreaterThanOrEqual(job.fireAt + acGiveUpAfter);
  });

  test("ausgeloggt, Layoutfehler, Warteseite und Ladefehler", async () => {
    const cases: [Result<PageSnapshot>[], string][] = [
      [[{ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }], "LOGGED_OUT"],
      [[{ ok: true, value: { kind: "NO_TABLE" } }], "LAYOUT"],
      [[{ ok: true, value: { kind: "BUSY" } }, { ok: false, error: { code: "timeout" } }, { ok: true, value: { kind: "NO_TABLE" } }], "LAYOUT"],
    ];
    for (const [sequence, kind] of cases) {
      const clock = new JumpClock(1000, 0);
      const logged: string[] = [];
      const { page } = adapter(clock, (i) => sequence[Math.min(i, sequence.length - 1)] as Result<PageSnapshot>, () => ({ ok: false, error: { code: "io" } }));
      const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock, undefined, { log: (event) => logged.push(event) });
      expect(report.result.kind).toBe(kind);
      expect(logged.at(-1)).toBe("fire.finished");
    }
  });

  test("verweigerte Klickfreigabe bricht sofort und laut ab, ohne Wiederholung (D-033 c, L5)", async () => {
    const clock = new JumpClock(1000);
    const events: { event: string; data: unknown }[] = [];
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }),
      () => ({ ok: false, error: { code: "invalid-state", details: "forbidden-action" } }));
    const report = await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock, undefined, { log: (event, data) => events.push({ event, data }) });
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "forbidden-action" });
    expect(report).toMatchObject({ loads: 1, clicks: 0 });
    expect(log.clicks).toHaveLength(1);
    expect(events.map(({ event }) => event)).toEqual(["fire.load", "fire.verdict", "fire.click-refused", "fire.finished"]);
    expect(events[2]?.data).toEqual({ lv: "9001", action: "register", reason: "forbidden-action" });
  });

  test.each(["stale-snapshot", "button-changed"])("B2/B9: %s → kein Klick gezählt, Reload mit Backoff", async (details) => {
    const clock = new JumpClock(1000);
    let attempt = 0;
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }), (target) => {
      attempt += 1;
      return attempt === 1
        ? { ok: false, error: { code: "invalid-state", details } }
        : { ok: true, value: groups(99, { [target.lv]: ["unregister", true, 4] }) };
    });
    const report = await runFireLoop({ ...job, groups: ["9001"] }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toMatchObject({ kind: "REGISTERED", lv: "9001" });
    expect(report).toMatchObject({ loads: 2, clicks: 1 });
    expect(log.clicks.map(({ snapshotId }) => snapshotId)).toEqual([1, 2]);
    // Abstand zwischen den tatsächlichen Navigationsstarts (der abgelehnte Klick startet keine, D-128).
    expect(log.loadTimes[1]! - log.loadTimes[0]!).toBeGreaterThanOrEqual(acMinPause - 1e-9);
  });

  test("B9: wiederholter Knotentausch hält das gemeinsame Navigationsbudget ein", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }),
      () => ({ ok: false, error: { code: "invalid-state", details: "button-changed" } }));
    const gate = boundGate(page, clock, { fireAt: job.fireAt }).gate;
    const report = await runFireLoop(job, gate, clock);
    // Knotentausch: der Klick wird vor dem Auslösen abgelehnt (keine Navigation, D-128); Navigationen = Loads.
    const inOpeningWindow = log.loadTimes.filter((at) => at < job.fireAt + 10);
    expect(inOpeningWindow.length).toBeLessThanOrEqual(acLoadLimit);
    expect(inOpeningWindow.length).toBe(gate.stats.inWindow);
    expect(log.maxActive).toBe(1);
    expect(report).toMatchObject({ result: { kind: "GAVE_UP" }, clicks: 0 });
  });

  test("B1: mehrdeutiger Abmeldebutton (S27) gilt nicht als angemeldet und wird nicht geklickt", async () => {
    const clock = new JumpClock(1000);
    const ambiguous: PageSnapshot = {
      kind: "GROUPS", snapshotId: 1, opensAt: null, alert: null,
      rowsByLv: { "9001": { lv: "9001", free: 24, button: { ...rowControl("unregister"), verdict: "ambiguous", label: "anmelden" } } },
    };
    const { page, log } = adapter(clock, () => ({ ok: true, value: ambiguous }), () => ({ ok: false, error: { code: "io" } }));
    const report = await runFireLoop({ ...job, groups: ["9001"] }, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "ambiguous-button" });
    expect(log.clicks).toEqual([]);
    expect(report.loads).toBe(1);
  });

  test("verweigerter Klick ohne Detail meldet invalid-state", async () => {
    const clock = new JumpClock(1000);
    const { page } = adapter(clock, (i) => ({ ok: true, value: open(i + 1) }), () => ({ ok: false, error: { code: "invalid-state" } }));
    expect((await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock)).result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "invalid-state" });
  });

  test("eigene Wartefunktion für das präzise Warten wird genutzt", async () => {
    const clock = new JumpClock(1000);
    const waits: number[] = [];
    const { page } = adapter(clock, () => ({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } }), () => ({ ok: false, error: { code: "io" } }));
    await runFireLoop(job, boundGate(page, clock, { fireAt: job.fireAt }).gate, clock, async (deadline) => {
      waits.push(deadline);
      await clock.sleepUntil(deadline);
    });
    expect(waits).toEqual([job.fireAt]);
  });
});

describe("Gruppenwahl und Backoff", () => {
  test("Regel none klickt bei vollen Gruppen nichts; Wunschreihenfolge zählt", () => {
    const rows = { "9001": { lv: "9001", free: 0, button: rowControl("waitlist") }, "9002": { lv: "9002", free: null, button: rowControl("register", true, { lv: "9002" }) } };
    expect(chooseTarget({ groups: ["9001", "9002"], waitlist: "none" }, rows, new Map())).toEqual({ lv: "9002", action: "register" });
    expect(chooseTarget({ groups: ["9001"], waitlist: "none" }, rows, new Map())).toBeNull();
    expect(chooseTarget({ groups: ["9002"], waitlist: "firstChoice" }, rows, new Map([["9002", 3]]))).toBeNull();
    expect(chooseTarget({ groups: [], waitlist: "firstChoice" }, rows, new Map())).toBeNull();
  });

  test("retryPause folgt 0,15 / 0,5 / 2 s", () => {
    expect([0, 1.99, 2, 9.99, 10, 500].map(retryPause)).toEqual([0.15, 0.15, 0.5, 0.5, 2, 2]);
  });
});

describe("L3.3: Sollwerte in Tests sind Vertragswerte, keine Implementierungswerte", () => {
  test("die Tests stimmen mit dem Vertrag überein; die Konfiguration darf davon nicht nach oben abweichen", async () => {
    const { engineConfig } = await import("../../src/core/config.js");
    // Sanft heißt: höchstens so viele Versuche/Aufrufe wie der Vertrag erlaubt, nie mehr (AC-08, 04 §10).
    expect(engineConfig.triesPerGroup).toBeLessThanOrEqual(acTriesPerGroup);
    expect(engineConfig.openingLoadBudget).toBeLessThanOrEqual(acLoadLimit);
    expect(engineConfig.minRetryPause).toBeGreaterThanOrEqual(acMinPause);
    expect(engineConfig.giveUpAfter).toBeLessThanOrEqual(acGiveUpAfter);
  });
});
