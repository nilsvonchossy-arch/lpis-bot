import { describe, expect, test } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { SessionBrake } from "../../src/core/engine/session-brake.js";
import type { ButtonAction, GroupRow, PageSnapshot } from "../../src/core/lpis/model.js";
import type { PageAdapter, Result } from "../../src/core/ports.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { OPEN } from "../gemeinsam/frist.js";

/**
 * LB-VORLAUF (04 §4.4 Punkte 5 und 6, D-346, D-347 A3/A4/A6): Feuer-Schleife mit Vorlauf. Der Anker A ist der
 * Standard-Feuerzeitpunkt (Ankunft +20 ms); der Vorlauf verschiebt nur den ersten Reload (`sendAt`). Echtes RequestGate
 * mit Bindung, Zählfenster und Bremse; nur die Seite ist ein skriptbarer Adapter mit Ladezeit (Vorlage d052).
 *
 * Gegenproben: NEVER_OPENED ab fireAt statt ab der ersten gesperrten Antwort → „33 s Ladezeit“ rot; gesperrte Antworten
 * vor dem Anker mitzählen (A4) → „−3 s, sofort gesperrt“ rot; zweiter Request vor dem Anker (A3) → ebenda rot.
 */
const acLoadLimit = 15;
const acGiveUpIfLocked = 30;
const opensAt = 1100;
/** Anker = Standard-Feuerzeitpunkt (Offset 0, trip 0, Unsicherheit 0 → Öffnung + 20 ms). */
const anchorAt = opensAt + 0.02;
const lpisOffset = 0.25;

function groups(id: number, enabled: boolean): PageSnapshot {
  const rowsByLv: Record<string, GroupRow> = {};
  for (const lv of ["9001", "9002"]) rowsByLv[lv] = { lv, free: 5, button: rowControl("register" as ButtonAction, enabled, { lv }) };
  return { kind: "GROUPS", snapshotId: id, opensAt: null, alert: null, rowsByLv };
}
const registered = (): Result<PageSnapshot> => ({
  ok: true, value: { kind: "GROUPS", snapshotId: 999, opensAt: null, alert: null, rowsByLv: { "9001": { lv: "9001", free: 4, button: rowControl("unregister", true, { lv: "9001" }) } } },
});

/** Seite mit Ladezeit; `isOpen(startedAt, answeredAt, index)` entscheidet, ob die Antwort offen ist. */
function fire(arrivalOffset: number, loadTime: number, isOpen: (startedAt: number, answeredAt: number, index: number) => boolean) {
  const fireAt = anchorAt;
  const sendAt = opensAt + arrivalOffset;
  const clock = new JumpClock(sendAt - 5, 0);
  const log = { starts: [] as number[], answers: [] as number[], clicks: 0, active: 0, maxActive: 0 };
  let id = 1;
  const page: PageAdapter = {
    loadAndScan: (_url, admit) => viaAdmission(admit, async () => {
      log.active += 1;
      log.maxActive = Math.max(log.maxActive, log.active);
      const startedAt = clock.time;
      const index = log.starts.push(startedAt) - 1;
      clock.advance(loadTime);
      log.answers.push(clock.time);
      log.active -= 1;
      return { ok: true, value: groups(id++, isOpen(startedAt, clock.time, index)) } as Result<PageSnapshot>;
    }),
    scan: () => Promise.resolve({ ok: true, value: groups(998, true) }),
    clickAndWait: (_target, admit) => viaAdmission(admit, async () => {
      log.clicks += 1;
      clock.advance(0.4);
      return registered();
    }, "click"),
  };
  const brake = new SessionBrake();
  const { gate } = boundGate(page, clock, { fireAt, brake: { brake, jobId: "job" } });
  return runFireLoop(
    { target: course("https://fake/DLVO"), groups: ["9001", "9002"], fireAt, sendAt, waitlist: "firstChoice", lpisOffset, arrivalOffset },
    gate, clock, (deadline) => clock.sleepUntil(deadline),
  ).then((report) => ({ report, log, gate, fireAt, sendAt, end: clock.time }));
}

function expectGentle(run: Awaited<ReturnType<typeof fire>>) {
  expect(run.log.maxActive).toBe(1);
  expect(run.gate.stats.loads).toBe(run.log.starts.length);
  // D-347 A3: höchstens ein Request vor dem Anker.
  expect(run.log.starts.filter((at) => at < run.fireAt).length).toBeLessThanOrEqual(1);
  // AC-08 ab dem ersten tatsächlichen Senden und ab dem Anker: höchstens 15 Seitenaufrufe (mit Klicks) in 10 s.
  const first = run.log.starts[0] ?? run.fireAt;
  for (const from of [first, run.fireAt, opensAt]) {
    expect(run.log.starts.filter((at) => at >= from && at < from + 10).length + run.log.clicks, `ab ${from}`).toBeLessThanOrEqual(acLoadLimit);
  }
}

describe("§4.4 Punkt 5, D-347 A3/A4: Vorlauf-Request, Warten bis zum Anker, GIVE_UP_IF_LOCKED ab dem Anker", () => {
  test("Vorlauf −2 s, H-B, 33 s Ladezeit: erste Antwort gesperrt nach dem Anker (T+31 s) → sofort neu laden, REGISTERED", async () => {
    // Gegenprobe Auftrag Schritt 4: Mit Bezug fireAt (Anker T+0,02 s) wäre T+31 s schon über 30 s → NEVER_OPENED.
    const run = await fire(-2, 33, (startedAt) => startedAt >= opensAt);
    expect(run.log.starts[0]).toBeCloseTo(run.sendAt, 9);
    expect(run.log.answers[0]! - opensAt).toBeCloseTo(31, 6);
    expect(run.report.timing).toMatchObject({ firstAnswerState: "locked", firstAnswerBeforeAnchor: false });
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(run.log.starts).toHaveLength(2);
    expect(run.log.starts[1]!).toBeCloseTo(run.log.answers[0]!, 6);
    expectGentle(run);
  });

  test("A3/A4: −3 s, sofort gesperrte Antwort → genau 1 Request vor T, nächster am Anker; NEVER_OPENED erst 30 s nach der ersten gesperrten Antwort ab dem Anker", async () => {
    const run = await fire(-3, 0.05, () => false);
    expect(run.report.result.kind).toBe("NEVER_OPENED");
    // A3: genau ein Request vor der Öffnung (und vor dem Anker); der zweite startet am Anker, nicht nach 0,15 s.
    expect(run.log.starts.filter((at) => at < opensAt)).toHaveLength(1);
    expect(run.log.answers[0]!).toBeLessThan(opensAt);
    expect(run.log.starts[1]).toBeCloseTo(anchorAt, 9);
    expect(run.report.timing?.firstAnswerBeforeAnchor).toBe(true);
    // A4: Die gesperrte Antwort vor dem Anker zählt nicht; die Frist beginnt mit der ersten gesperrten Antwort ab A.
    const firstLockedAfterAnchor = run.log.answers.find((at) => at >= anchorAt)!;
    expect(run.end).toBeGreaterThan(firstLockedAfterAnchor + acGiveUpIfLocked);
    expect(run.end).toBeLessThan(firstLockedAfterAnchor + engineConfig.giveUpIfLocked + 2.5);
    expect(run.log.clicks).toBe(0);
    expectGentle(run);
  });

  test("A3 im Gate: nach einem Vorlauf-Start wartet die nächste Navigation bis zum Anker (eine Stelle, auch ohne Feuer-Schleife)", async () => {
    const clock = new JumpClock(opensAt - 3, 0);
    const starts: number[] = [];
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, async () => { starts.push(clock.time); clock.advance(0.05); return { ok: true, value: groups(starts.length, false) } as Result<PageSnapshot>; }),
      scan: () => Promise.resolve({ ok: true, value: groups(99, false) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, async () => registered(), "click"),
    };
    const { gate } = boundGate(page, clock, { fireAt: anchorAt });
    expect(gate.nextAt()).toBeCloseTo(opensAt - 3, 9);
    await gate.load(course("https://fake/DLVO"), "fire", OPEN);
    expect(gate.nextAt()).toBeCloseTo(anchorAt, 9);
    await gate.load(course("https://fake/DLVO"), "fire", OPEN);
    expect(starts[0]).toBeCloseTo(opensAt - 3, 9);
    expect(starts[1]!).toBeGreaterThanOrEqual(anchorAt);
  });
});

describe("§4.4 Punkt 6: Messwerte je Lauf (Felder von fire.finished)", () => {
  test("Vorlauf −2 s, wenig Last: Sendezeit (LPIS-Uhr), Vorlauf, Antwortzeit, erste Antwort vor dem Anker, Zustand, Zeit bis zum Klick", async () => {
    const run = await fire(-2, 0.6, (_startedAt, answeredAt) => answeredAt - 0.3 >= opensAt);
    const timing = run.report.timing;
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(timing).toMatchObject({ arrivalOffset: -2, lpisOffset, firstAnswerState: "locked", firstAnswerBeforeAnchor: true, anchorAt });
    expect(timing?.anchorLpis).toBeCloseTo(anchorAt + lpisOffset, 9);
    expect(timing?.firstSendAt).toBeCloseTo(run.sendAt, 6);
    expect(timing?.firstSendLpis).toBeCloseTo(run.sendAt + lpisOffset, 6);
    expect(timing?.firstResponseTime).toBeCloseTo(0.6, 6);
    expect(timing?.firstAnswerLpis).toBeCloseTo(run.sendAt + 0.6 + lpisOffset, 6);
    // Zweiter Reload am Anker, Antwort offen, Klick unmittelbar danach.
    expect(run.log.starts[1]).toBeCloseTo(anchorAt, 9);
    expect(timing?.clickAt).toBeCloseTo(anchorAt + 0.6, 6);
    expect(timing?.clickLpis).toBeCloseTo((timing?.clickAt ?? 0) + lpisOffset, 6);
    expect(timing?.timeToClick).toBeGreaterThanOrEqual(0);
    expect(timing?.timeToClick).toBeLessThanOrEqual(0.04);
    expect(timing?.clickResponseTime).toBeCloseTo(0.4, 6);
    expectGentle(run);
  });

  test("offen bei der ersten Antwort: Zustand open, kein Uhr-Offset → LPIS-Felder null", async () => {
    const clock = new JumpClock(1000, 0);
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, async () => { clock.advance(0.1); return { ok: true, value: groups(1, true) } as Result<PageSnapshot>; }),
      scan: () => Promise.resolve({ ok: true, value: groups(2, true) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, async () => registered(), "click"),
    };
    const events: { event: string; fields: unknown }[] = [];
    const report = await runFireLoop(
      { target: course("https://fake/DLVO"), groups: ["9001"], fireAt: 1000, waitlist: "none" },
      boundGate(page, clock, { fireAt: 1000 }).gate, clock, undefined, { log: (event, fields) => void events.push({ event, fields }) },
    );
    expect(report.timing).toMatchObject({ firstAnswerState: "open", arrivalOffset: null, firstSendLpis: null, clickLpis: null });
    expect(events.find(({ event }) => event === "fire.finished")?.fields).toMatchObject({ firstAnswerState: "open", kind: "REGISTERED", firstSendAt: 1000 });
  });
});
