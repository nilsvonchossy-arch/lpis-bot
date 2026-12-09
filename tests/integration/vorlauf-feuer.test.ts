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

/**
 * LB-VORLAUF (04 §4.4 Punkte 5 und 6, D-346): Feuer-Schleife mit Vorlauf vor der Öffnung. Echtes RequestGate mit
 * Bindung, Zählfenster und Bremse; nur die Seite ist ein skriptbarer Adapter mit Ladezeit (Vorlage d052-zeitgrenzen).
 *
 * Gegenprobe Punkt 5: NEVER_OPENED in `fire-loop.ts` wieder ab fireAt rechnen → „31 s Ladezeit“ wird rot.
 */
const acLoadLimit = 15;
const acGiveUpIfLocked = 30;
const opensAt = 1100;
const lpisOffset = 0.25;

function groups(id: number, enabled: boolean): PageSnapshot {
  const rowsByLv: Record<string, GroupRow> = {};
  for (const lv of ["9001", "9002"]) rowsByLv[lv] = { lv, free: 5, button: rowControl("register" as ButtonAction, enabled, { lv }) };
  return { kind: "GROUPS", snapshotId: id, opensAt: null, alert: null, rowsByLv };
}
const registered = (): Result<PageSnapshot> => ({
  ok: true, value: { kind: "GROUPS", snapshotId: 999, opensAt: null, alert: null, rowsByLv: { "9001": { lv: "9001", free: 4, button: rowControl("unregister", true, { lv: "9001" }) } } },
});

/** Seite mit Ladezeit; `openAt(startedAt, index)` entscheidet, ob die Antwort offen ist (H-A: bei Verarbeitung, H-B: bei Ankunft). */
function fire(arrivalOffset: number, loadTime: number, isOpen: (startedAt: number, answeredAt: number, index: number) => boolean) {
  const fireAt = opensAt + arrivalOffset;
  const clock = new JumpClock(fireAt - 5, 0);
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
    { target: course("https://fake/DLVO"), groups: ["9001", "9002"], fireAt, waitlist: "firstChoice", lpisOffset, arrivalOffset },
    gate, clock,
  ).then((report) => ({ report, log, gate, fireAt, end: clock.time }));
}

function expectGentle(run: Awaited<ReturnType<typeof fire>>) {
  expect(run.log.maxActive).toBe(1);
  expect(run.gate.stats.loads).toBe(run.log.starts.length);
  // AC-08 je Auftrag: höchstens 15 Seitenaufrufe in den ersten 10 s ab dem ersten Fire-Load (hier der Anker).
  expect(run.log.starts.filter((at) => at >= run.fireAt && at < run.fireAt + 10).length + run.log.clicks).toBeLessThanOrEqual(acLoadLimit);
  // Und im 10-s-Fenster ab der Öffnung.
  expect(run.log.starts.filter((at) => at >= opensAt && at < opensAt + 10).length).toBeLessThanOrEqual(acLoadLimit);
}

describe("§4.4 Punkt 5: GIVE_UP_IF_LOCKED zählt ab der ersten gesperrten Antwort, auch mit Vorlauf", () => {
  test("Vorlauf −2 s, H-B, 31 s Ladezeit: erste Antwort gesperrt (T+29 s) → sofort neu laden, REGISTERED (nicht NEVER_OPENED)", async () => {
    // Gegenprobe: Mit Bezug fireAt (T−2 s) wäre T+29 s schon 31 s danach → NEVER_OPENED nach dem ersten Load.
    const run = await fire(-2, 31, (startedAt) => startedAt >= opensAt);
    expect(run.log.answers[0]! - opensAt).toBeCloseTo(29, 6);
    expect(run.report.timing?.firstAnswerState).toBe("locked");
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(run.log.starts).toHaveLength(2);
    expect(run.log.starts[1]!).toBeLessThan(run.log.answers[0]! + acGiveUpIfLocked);
    expectGentle(run);
  });

  test("Vorlauf −3 s, immer gesperrt, schnelle Antworten: nie vor der Öffnung aufgegeben; NEVER_OPENED erst 30 s nach der ersten gesperrten Antwort", async () => {
    const run = await fire(-3, 0.05, () => false);
    expect(run.report.result.kind).toBe("NEVER_OPENED");
    const firstLocked = run.log.answers[0]!;
    expect(firstLocked).toBeLessThan(opensAt);
    expect(run.end).toBeGreaterThan(firstLocked + engineConfig.giveUpIfLocked);
    expect(run.end).toBeGreaterThan(opensAt + acGiveUpIfLocked - 3);
    expect(run.end).toBeLessThan(firstLocked + engineConfig.giveUpIfLocked + 2.5);
    expect(run.log.clicks).toBe(0);
    expectGentle(run);
  });
});

describe("§4.4 Punkt 6: Messwerte je Lauf (Felder von fire.finished)", () => {
  test("Vorlauf −2 s, wenig Last: Sendezeit (LPIS-Uhr), Vorlauf, Antwortzeit, Zustand der ersten Antwort, Zeit bis zum Klick", async () => {
    const run = await fire(-2, 0.6, (_startedAt, answeredAt) => answeredAt - 0.3 >= opensAt);
    const timing = run.report.timing;
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(timing).toMatchObject({ arrivalOffset: -2, lpisOffset, firstAnswerState: "locked" });
    expect(timing?.firstSendAt).toBeCloseTo(run.fireAt, 6);
    expect(timing?.firstSendLpis).toBeCloseTo(run.fireAt + lpisOffset, 6);
    expect(timing?.firstResponseTime).toBeCloseTo(0.6, 6);
    expect(timing?.firstAnswerLpis).toBeCloseTo(run.fireAt + 0.6 + lpisOffset, 6);
    expect(timing?.clickAt).not.toBeNull();
    expect(timing?.clickLpis).toBeCloseTo((timing?.clickAt ?? 0) + lpisOffset, 6);
    // Klick unmittelbar nach dem Dokument (nur DOM-Scan dazwischen, 04 §6: 20–40 ms).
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
