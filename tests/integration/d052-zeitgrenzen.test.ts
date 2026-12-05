import { describe, expect, test } from "vitest";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { SessionBrake } from "../../src/core/engine/session-brake.js";
import type { ButtonAction, ClickTarget, GroupRow, PageSnapshot } from "../../src/core/lpis/model.js";
import type { PageAdapter, Result } from "../../src/core/ports.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";

/**
 * D-052 (1), Pflichttests aus PR-22 §2 (LB-20-T): Bei langen Ladezeiten (15–35 s) zählt NEVER_OPENED (30 s gesperrt)
 * erst ab der ersten gesperrten **Antwort**, nicht ab fireAt. Navigations-Timeout ≥ 60 s und Aufgabe nach 120 s bleiben.
 *
 * Engine-Tests: echte Feuer-Schleife und echtes RequestGate mit Bindung, Zählfenster, Zulassung (`admit`) und
 * Session-Bremse; nur die Seite ist ein skriptbarer Adapter mit simulierter Ladezeit (Vorlage: PR-22-probe-d052).
 *
 * A und C sind bis zur Umsetzung (LB-20 Teil A) **erwartet rot** und deshalb mit `test.fails` markiert: Die Suite bleibt
 * grün, solange sie scheitern, und wird rot, sobald sie unerwartet bestehen. Scharf schalten:
 *   D052_SCHARF=1 npx vitest run tests/integration/d052-zeitgrenzen.test.ts
 * Nach der Umsetzung `pending` durch `test` ersetzen (Schalter entfernen).
 */
const pending = process.env.D052_SCHARF === "1" ? test : test.fails;

/** Feste Sollwerte (AC-08, D-052), nie aus der Konfiguration übernommen. */
const acLoadLimit = 15;
const acGiveUpIfLocked = 30;
const acGiveUpAfter = 120;

function groups(id: number, rows: Record<string, [ButtonAction | null, boolean, number | null]>): PageSnapshot {
  const rowsByLv: Record<string, GroupRow> = {};
  for (const [lv, [action, enabled, free]] of Object.entries(rows)) {
    rowsByLv[lv] = { lv, free, button: action ? rowControl(action, enabled, { lv }) : null };
  }
  return { kind: "GROUPS", snapshotId: id, opensAt: null, alert: null, rowsByLv };
}
const open = (id: number) => groups(id, { "9001": ["register", true, 5], "9002": ["register", true, 5] });
const locked = (id: number) => groups(id, { "9001": ["register", false, 5], "9002": ["register", false, 5] });
const registered = (): Result<PageSnapshot> => ({ ok: true, value: groups(99, { "9001": ["unregister", true, 4] }) });

const fireAt = 1100;
const job = { target: course("https://fake/DLVO"), groups: ["9001", "9002"], fireAt, waitlist: "firstChoice" as const };

/**
 * Seite mit Ladezeit: `answer(index, arrivedAt)` liefert die Antwort des n-ten Loads. Protokolliert Start, Antwortzeit
 * und gleichzeitige Requests (ein Tab: nie mehr als einer).
 */
function scripted(clock: JumpClock, loadTime: number, answer: (index: number, startedAt: number) => PageSnapshot) {
  const log = { starts: [] as number[], answers: [] as number[], clicks: [] as ClickTarget[], active: 0, maxActive: 0 };
  const track = async <T>(run: () => T): Promise<T> => {
    log.active += 1;
    log.maxActive = Math.max(log.maxActive, log.active);
    clock.advance(loadTime);
    const value = run();
    log.active -= 1;
    return value;
  };
  const page: PageAdapter = {
    loadAndScan: (_url, admit) => viaAdmission(admit, () => {
      const startedAt = clock.time;
      const index = log.starts.length;
      log.starts.push(startedAt);
      return track(() => {
        log.answers.push(clock.time);
        return { ok: true, value: answer(index, startedAt) } as Result<PageSnapshot>;
      });
    }),
    scan: () => Promise.resolve({ ok: true, value: open(98) }),
    clickAndWait: (target, admit) => viaAdmission(admit, () => {
      log.clicks.push(target);
      return track(registered);
    }, "click"),
  };
  return { page, log };
}

async function fire(loadTime: number, answer: (index: number, startedAt: number) => PageSnapshot) {
  const clock = new JumpClock(1000, 0);
  const { page, log } = scripted(clock, loadTime, answer);
  const brake = new SessionBrake();
  const { gate } = boundGate(page, clock, { fireAt, brake: { brake, jobId: "job" } });
  const report = await runFireLoop(job, gate, clock);
  const rel = (times: number[]) => times.map((time) => Math.round((time - fireAt) * 100) / 100);
  return { report, log, gate, brake, end: clock.time - fireAt, starts: rel(log.starts), answers: rel(log.answers) };
}

/** Sanftheit in jedem Fall (AC-08, L3): ein Request zur Zeit, Gate zählt jeden Start, ≤ 15 im 10-s-Fenster, Ende ≤ 120 s. */
function expectGentle(run: Awaited<ReturnType<typeof fire>>) {
  expect(run.log.maxActive).toBe(1);
  expect(run.gate.stats.loads).toBe(run.log.starts.length);
  expect(run.log.starts.filter((at) => at >= fireAt && at < fireAt + 10).length).toBeLessThanOrEqual(acLoadLimit);
  expect(run.starts.every((at) => at >= 0 && at < acGiveUpAfter)).toBe(true);
}

describe("D-052 (1): NEVER_OPENED ab der ersten gesperrten Antwort (PR-22 §2, Fälle A–D)", () => {
  pending("A: Ladezeit 35 s, erste Antwort gesperrt, zweite offen → weiterladen bis 30 s nach der ersten gesperrten Antwort, REGISTERED", async () => {
    const run = await fire(35, (index) => (index === 0 ? locked(1) : open(index + 1)));
    // Erste gesperrte Antwort ≈ fireAt + 35 s; der zweite Load startet vor fireAt + 35 + 30 s.
    expect(run.answers[0]).toBeCloseTo(35, 0);
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(run.log.starts).toHaveLength(2);
    expect(run.starts[1]!).toBeLessThan(run.answers[0]! + acGiveUpIfLocked);
    expect(run.log.clicks).toHaveLength(1);
    expectGentle(run);
  });

  test("B: Ladezeit 35 s, Antwort offen (S28-Normalfall) → REGISTERED nach 1 Load, 1 Klick", async () => {
    const run = await fire(35, (index) => open(index + 1));
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(run.log.starts).toHaveLength(1);
    expect(run.log.clicks).toHaveLength(1);
    expectGentle(run);
  });

  pending("C: Ladezeit 20 s, zwei gesperrt, dritte offen → weiterladen (zweite gesperrte Antwort erst 20 s nach der ersten), REGISTERED", async () => {
    const run = await fire(20, (index) => (index < 2 ? locked(index + 1) : open(index + 1)));
    expect(run.answers[1]! - run.answers[0]!).toBeLessThan(acGiveUpIfLocked);
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(run.log.starts).toHaveLength(3);
    expect(run.starts[2]!).toBeLessThan(run.answers[0]! + acGiveUpIfLocked);
    expect(run.log.clicks).toHaveLength(1);
    expectGentle(run);
  });

  test("D (Referenz): Ladezeit 0,03 s, 29 s gesperrt, dann offen → REGISTERED, Budget im 10-s-Fenster eingehalten", async () => {
    const run = await fire(0.03, (_index, startedAt) => (startedAt - fireAt < 29 ? locked(1) : open(2)));
    expect(run.report.result.kind).toBe("REGISTERED");
    expect(run.log.clicks).toHaveLength(1);
    expectGentle(run);
  });

  test("Grenze bleibt laut: Ladezeit 35 s, immer gesperrt → NEVER_OPENED, höchstens 2 Loads, kein Request nach 120 s", async () => {
    // Heute nach 1 Load (Bezug fireAt), nach D-052 (1) nach 2 Loads (zweite gesperrte Antwort > erste + 30 s).
    const run = await fire(35, (index) => locked(index + 1));
    expect(run.report.result.kind).toBe("NEVER_OPENED");
    expect(run.log.starts.length).toBeLessThanOrEqual(2);
    expect(run.log.clicks).toHaveLength(0);
    expectGentle(run);
  });
});
