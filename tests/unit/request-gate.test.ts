import { describe, expect, test } from "vitest";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { Logger, PageAdapter, PortError, Result } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { viaAdmission } from "../gemeinsam/admission.js";
import { alwaysCurrent, boundGate, course } from "../gemeinsam/gate.js";
import { OpeningBinding, OpeningRegister, countWindowAround } from "../../src/core/engine/opening-binding.js";
import { RequestGate } from "../../src/core/engine/request-gate.js";
import { OPEN, until } from "../gemeinsam/frist.js";

/** AC-08 / L3, feste Sollwerte (nie aus der Konfiguration, L3.3). */
const acLoadLimit = 15;
const acWindow = 10;
const acPaces = { burst: 0.15, afterBurst: 0.5, afterWindow: 2 } as const;

const open = (id: number): PageSnapshot => ({
  kind: "GROUPS", snapshotId: id, opensAt: null, alert: null, rowsByLv: { "9001": { lv: "9001", free: 3, button: rowControl("register") } },
});

/** Skriptbarer Tab mit Zeitstempeln je Navigation und Zähler gleichzeitiger Aufrufe. */
function tab(clock: JumpClock, options: {
  load?: (index: number) => Result<PageSnapshot>;
  click?: (index: number) => Result<PageSnapshot>;
  scan?: (index: number) => Result<PageSnapshot>;
  self?: () => number;
  duration?: number;
} = {}) {
  const log = { loads: [] as number[], clicks: [] as number[], scans: [] as number[], active: 0, maxActive: 0 };
  const run = async (list: number[], value: (index: number) => Result<PageSnapshot>) => {
    list.push(clock.time);
    log.active += 1;
    log.maxActive = Math.max(log.maxActive, log.active);
    clock.advance(options.duration ?? 0.03);
    await Promise.resolve();
    log.active -= 1;
    return value(list.length - 1);
  };
  const page: PageAdapter = {
    loadAndScan: (_url, admit) => viaAdmission(admit, () => run(log.loads, options.load ?? ((index) => ({ ok: true, value: open(index + 1) })))),
    clickAndWait: (_target, admit) => viaAdmission(admit, () => run(log.clicks, options.click ?? (() => ({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }))), "click"),
    scan: () => run(log.scans, options.scan ?? ((index) => ({ ok: true, value: open(100 + index) }))),
    ...(options.self ? { takeSelfNavigations: options.self } : {}),
  };
  return { page, log };
}
const inWindow = (times: readonly number[], fireAt: number) => times.filter((time) => time >= fireAt && time < fireAt + acWindow).length;

describe("RequestGate: ein Budget für Laden und Absenden (L3.1, AC-08)", () => {
  test("B6: ein Submit wahrt die drei reservierten Plätze bis zum Burst-Ende", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { duration: 0, click: () => ({ ok: true, value: open(13) }) });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    for (let n = 0; n < 12; n++) expect((await gate.load(course(), "fire", OPEN)).ok).toBe(true);
    const target = { snapshotId: 12, lv: "9001", action: "register" } as const;
    expect(clock.time).toBeLessThan(1002);
    expect(await gate.submit(target, 0, OPEN, OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "budget" } });
    expect(gate.stats.inWindow).toBe(12);
    clock.time = 1002;
    expect((await gate.submit(target, 0, OPEN, OPEN)).ok).toBe(true);
    expect(log.clicks).toEqual([1002]);
  });

  test("Laden und Absenden im Wechsel: zusammen ≤ 15 in 10 s; ist das Budget erschöpft, wird nicht abgesendet", async () => {
    const clock = new JumpClock(1000, 0);
    // Jeder Klick wird ausgelöst (ein abgelehnter Klick sendet nichts und bucht nach D-128 nichts).
    const { page, log } = tab(clock, { click: (index) => ({ ok: true, value: open(200 + index) }) });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    const refusals: string[] = [];
    while (clock.time < 1000 + acWindow) {
      const loaded = await gate.load(course(), "fire", OPEN);
      if (loaded.ok && loaded.value.kind === "GROUPS") {
        const sent = await gate.submit({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }, 0, OPEN, OPEN);
        if (!sent.ok && sent.error.code === "invalid-state" && sent.error.details === "budget") refusals.push("budget");
      }
    }
    expect(inWindow([...log.loads, ...log.clicks], 1000)).toBeLessThanOrEqual(acLoadLimit);
    expect(refusals.length).toBeGreaterThan(0);
    expect(log.maxActive).toBe(1);
  });

  test("Grundtakt ab der letzten Navigation: 0,15 s im Burst, 0,5 s ab 2 s, 2 s ab 10 s", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { duration: 0 });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    while (clock.time < 1030) await gate.load(course(), "fire", OPEN);
    for (let i = 1; i < log.loads.length; i++) {
      const since = (log.loads[i - 1] ?? 0) - 1000;
      const gap = (log.loads[i] ?? 0) - (log.loads[i - 1] ?? 0);
      expect(gap).toBeGreaterThanOrEqual(acPaces.burst - 1e-9);
      if (since >= 2) expect(gap).toBeGreaterThanOrEqual(acPaces.afterBurst - 1e-9);
      if (since >= acWindow) expect(gap).toBeGreaterThanOrEqual(acPaces.afterWindow - 1e-9);
    }
    expect(inWindow(log.loads, 1000)).toBeLessThanOrEqual(acLoadLimit);
  });

  test("dieselbe Öffnung nach einer Erholung: das Budget läuft weiter, es beginnt nicht von vorn", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { duration: 0 });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    for (let i = 0; i < 10; i++) await gate.load(course(), "fire", OPEN);
        while (clock.time < 1000 + acWindow) await gate.load(course(), "fire", OPEN);
    expect(inWindow(log.loads, 1000)).toBeLessThanOrEqual(acLoadLimit);
  });

  test("nie zwei Aufrufe zugleich: ein zweiter Aufruf während eines laufenden wird mit busy abgelehnt", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock);
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    const [first, second] = await Promise.all([gate.load(course(), "fire", OPEN), gate.load(course(), "fire", OPEN)]);
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, error: { code: "busy" } });
    expect(log.loads).toHaveLength(1);
  });
});

describe("RequestGate: Warteseite ohne neues Laden (L3.2, S12)", () => {
  test("PR-03a L3.2: Klick liefert eine 20-s-Warteseite → 0 zusätzliche Ladevorgänge, nur lokales Lesen", async () => {
    const clock = new JumpClock(1000, 0);
    const busyUntil = 1020;
    const { page, log } = tab(clock, {
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: (index) => (clock.time < busyUntil ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: { ...open(50 + index), rowsByLv: { "9001": { lv: "9001", free: 2, button: rowControl("unregister") } } } }),
    });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    const loaded = await gate.load(course(), "fire", OPEN);
    expect(loaded.ok).toBe(true);
    const result = await gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN);
    expect(result.ok && result.value.kind).toBe("GROUPS");
    expect(log.loads).toHaveLength(1);
    expect(log.scans.length).toBeGreaterThan(0);
    expect(gate.lastSettledBusy).toBe(true);
  });

  test("Feuer-Schleife: Warteseite als Klickantwort → kein Reload während BUSY, danach angemeldet", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, {
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: (index) => (clock.time < 1020 ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: { ...open(50 + index), alert: "Testanmeldung erfolgreich.", rowsByLv: { "9001": { lv: "9001", free: 2, button: rowControl("unregister") } } } }),
    });
    const report = await runFireLoop({ target: course(), groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, boundGate(page, clock, { fireAt: 1000 }).gate, clock);
    expect(report.result).toMatchObject({ kind: "REGISTERED", lv: "9001", classification: { kind: "REGISTERED" } });
    expect(log.loads.filter((time) => time < 1020)).toHaveLength(1);
    expect(report.clicks).toBe(1);
  });

  test("Navigationen des Browsers selbst (meta refresh) werden gezählt und protokolliert, nie blockiert, kein eigenes Laden", async () => {
    const clock = new JumpClock(1000, 0);
    let pending = 0;
    const { page, log } = tab(clock, {
      load: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: () => {
        pending += 1; // der Browser lädt die Warteseite selbst neu
        return clock.time < 1005 ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: open(9) };
      },
      self: () => {
        const value = pending;
        pending = 0;
        return value;
      },
    });
    const events: string[] = [];
    const logger: Logger = { log: (event) => events.push(event) };
    const gate = boundGate(page, clock, { fireAt: 1000, logger }).gate;
    await gate.load(course(), "fire", OPEN);
    expect(log.loads).toHaveLength(1);
    expect(gate.stats.selfNavigations).toBeGreaterThan(0);
    expect(gate.stats.inWindow).toBe(1);
    expect(events).toContain("gate.self-navigation");
  });
});

describe("RequestGate: abgestürzter Tab (AC-29)", () => {
  test("B5: ein Crash am Fensterlimit erlaubt den Ersatz-Load erst nach dem Fenster", async () => {
    const clock = new JumpClock(1000, 0);
    const original = tab(clock, {
      duration: 0,
      load: (index) => index === acLoadLimit - 1 ? { ok: false, error: { code: "crashed" } } : { ok: true, value: open(index) },
    });
    const fresh = tab(clock);
    const brake = new SessionBrake();
    const { gate, binding } = boundGate(original.page, clock, { fireAt: 1000, onCrash: () => fresh.page, brake: { brake, jobId: "job" } });
    for (let n = 0; n < acLoadLimit; n++) expect((await gate.load(course(), "fire", OPEN)).ok).toBe(true);
    expect(inWindow([...original.log.loads, ...fresh.log.loads], 1000)).toBe(acLoadLimit);
    // LB-51: Budget in Z erschöpft → Ersatz-Load erst nach Z.end (Z umfasst [A, A + 10 s)).
    expect(fresh.log.loads[0]).toBeGreaterThanOrEqual(binding.window()?.end ?? Number.NaN);
    expect(gate.stats.inWindow).toBe(brake.count(openingKey(1000, "job"), binding.window() ?? { start: 0, end: 0 }));
  });

  test("B5: die Session-Bremse verweigert auch den Ersatz-Load", async () => {
    const clock = new JumpClock(1000, 0);
    const original = tab(clock, { load: () => ({ ok: false, error: { code: "crashed" } }) });
    const fresh = tab(clock);
    const brake = new SessionBrake();
    const gate = boundGate(original.page, clock, { fireAt: 1000, onCrash: () => fresh.page, brake: { brake, jobId: "job" } }).gate;
    // Andere Tabs derselben Öffnung (gleicher Auftrag, also gleiche Grenze 15) haben schon 14 Starts in Z.
    brake.register("job", Symbol("other"), openingKey(1000, "job"), () => Array.from({ length: acLoadLimit - 1 }, (_, n) => 999 + n * 0.1));
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(fresh.log.loads).toHaveLength(0);
    expect(gate.stats.loads).toBe(1);
  });

  test("Laden: neuer Tab, erneutes Laden zählt als Navigation; Absenden: nie blind wiederholt", async () => {
    const clock = new JumpClock(1000, 0);
    const crashed = tab(clock, { load: () => ({ ok: false, error: { code: "crashed" } }), click: () => ({ ok: false, error: { code: "crashed" } }) });
    const fresh = tab(clock);
    let recreated = 0;
    const gate = boundGate(crashed.page, clock, { fireAt: 1000, onCrash: () => {
      recreated += 1;
      return fresh.page;
    } }).gate;
    expect((await gate.load(course(), "fire", OPEN)).ok).toBe(true);
    expect(gate.stats.loads).toBe(2);
    const other = boundGate(crashed.page, clock, { fireAt: 1000, onCrash: () => fresh.page }).gate;
    expect(await other.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(other.stats.submits).toBe(1);
    expect(fresh.log.clicks).toHaveLength(0);
    expect(recreated).toBe(1);
  });

  test("B10: wirft der Klick eine Ausnahme, bleibt der Submit gezählt und der Ausgang unklar", async () => {
    const clock = new JumpClock(1000, 0);
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => ({ ok: true, value: open(1) })),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => {
        throw new Error("Klickantwort fehlt");
      }, "click"),
      scan: async () => ({ ok: true, value: open(2) }),
    };
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(gate.stats).toMatchObject({ submits: 1, inWindow: 1 });
  });

  test("B10: Absturz beim Abwarten der Warteseite nach dem Klick → unklar, kein erneutes Laden", async () => {
    const clock = new JumpClock(1000, 0);
    const busy = tab(clock, {
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: () => ({ ok: false, error: { code: "crashed" } }),
    });
    const fresh = tab(clock);
    const gate = boundGate(busy.page, clock, { fireAt: 1000, onCrash: () => fresh.page }).gate;
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(gate.stats).toMatchObject({ loads: 0, submits: 1 });
    expect(fresh.log.loads).toHaveLength(0);
    expect(fresh.log.clicks).toHaveLength(0);
  });
});

describe("RequestGate: Lesen während einer Selbst-Navigation", () => {
  test("ein fehlgeschlagenes lokales Lesen auf der Warteseite bricht nicht ab, sondern wartet weiter", async () => {
    const clock = new JumpClock(1000, 0);
    let scans = 0;
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => ({ ok: true, value: { kind: "BUSY" } })),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
      scan: async () => {
        scans += 1;
        if (scans === 1) throw new Error("Execution context was destroyed");
        return clock.time < 1003 ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: open(5) };
      },
    };
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    const result = await gate.load(course(), "fire", OPEN);
    expect(result.ok && result.value.kind).toBe("GROUPS");
    expect(gate.stats.loads).toBe(1);
  });
});

describe("RequestGate: Kontextverlust während BUSY (LB-31, B1)", () => {
  const navigating: Result<PageSnapshot> = { ok: false, error: { code: "io", details: "navigation-in-progress" } };

  test("io navigation-in-progress beim Lesen der Warteseite: weiter lesen, kein zusätzliches Laden, Selbst-Navigation gezählt", async () => {
    const clock = new JumpClock(1000, 0);
    let pendingSelf = 0;
    const { page, log } = tab(clock, {
      load: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: (index) => {
        if (index === 1) {
          pendingSelf += 1;
          return navigating;
        }
        return clock.time < 1003 ? { ok: true, value: { kind: "BUSY" } } : { ok: true, value: open(7) };
      },
      self: () => {
        const seen = pendingSelf;
        pendingSelf = 0;
        return seen;
      },
    });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    const result = await gate.load(course(), "fire", OPEN);
    expect(result.ok && result.value.kind).toBe("GROUPS");
    expect(log.loads).toHaveLength(1);
    expect(log.scans.length).toBeGreaterThan(2);
    expect(gate.stats.selfNavigations).toBe(1);
  });

  test("io navigation-in-progress bis zur Frist: BUSY bleibt, danach laut weiter (kein Laden, keine Endlosschleife)", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { load: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => navigating });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    const result = await gate.load(course(), "fire", until(1004));
    expect(result).toEqual({ ok: true, value: { kind: "BUSY" } });
    expect(clock.time).toBeGreaterThanOrEqual(1004);
    expect(log.loads).toHaveLength(1);
  });

  test("anderes io während BUSY beendet das Warten sofort wie bisher", async () => {
    const clock = new JumpClock(1000, 0);
    const broken: Result<PageSnapshot> = { ok: false, error: { code: "io", details: "Target page, context or browser has been closed" } };
    const { page, log } = tab(clock, { load: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => broken });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    expect(await gate.load(course(), "fire", OPEN)).toEqual(broken);
    expect(log.scans).toHaveLength(1);
    expect(log.loads).toHaveLength(1);
  });

  test("io außerhalb von BUSY (auch navigation-in-progress) wird unverändert zurückgegeben, ohne Lesen oder erneutes Laden", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { load: () => navigating });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    expect(await gate.load(course(), "fire", OPEN)).toEqual(navigating);
    expect(gate.lastSettledBusy).toBe(false);
    expect(log.loads).toHaveLength(1);
    expect(log.scans).toHaveLength(0);
  });
});

describe("RequestGate: Fehler nach einem möglicherweise ausgelösten Klick (LB-31, N1, B10)", () => {
  const unknown = { ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } };
  const target = { snapshotId: 1, lv: "9001", action: "register" } as const;

  test.each([
    ["io (crash-Ereignis nach der Navigationsablehnung)", { code: "io", details: "page.waitForNavigation: Navigation failed because page crashed!" }],
    ["timeout", { code: "timeout", details: "Timeout 30000ms exceeded" }],
    ["unavailable", { code: "unavailable" }],
    ["crashed", { code: "crashed" }],
  ] as const)("%s beim Absenden → click-outcome-unknown, kein neuer Tab", async (_name, error) => {
    const clock = new JumpClock(1000, 0);
    const { page } = tab(clock, { click: () => ({ ok: false, error }) });
    let recreated = 0;
    const gate = boundGate(page, clock, { fireAt: 1000, onCrash: () => {
      recreated += 1;
      return null;
    } }).gate;
    expect(await gate.submit(target, 0, OPEN, OPEN)).toEqual(unknown);
    expect(gate.stats.submits).toBe(1);
    expect(recreated).toBe(0);
  });

  test("Fehler beim Abwarten der Warteseite nach dem Klick → click-outcome-unknown", async () => {
    const clock = new JumpClock(1000, 0);
    const { page } = tab(clock, {
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: () => ({ ok: false, error: { code: "io", details: "Target page, context or browser has been closed" } }),
    });
    expect(await boundGate(page, clock, { fireAt: 1000 }).gate.submit(target, 0, OPEN, OPEN)).toEqual(unknown);
  });

  test("invalid-state und busy vom Adapter (kein Klick ausgelöst) bleiben unverändert", async () => {
    const clock = new JumpClock(1000, 0);
    for (const error of [{ code: "invalid-state", details: "stale-snapshot" }, { code: "invalid-state", details: "synthetic-signature" }, { code: "busy" }] as const) {
      const { page } = tab(clock, { click: () => ({ ok: false, error }) });
      expect(await boundGate(page, clock, { fireAt: 1000 }).gate.submit(target, 0, OPEN, OPEN)).toEqual({ ok: false, error });
    }
  });

  test("Feuer-Schleife: io im Absenden → CLICK_REFUSED click-outcome-unknown, kein Folge-Load, kein zweiter Klick", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { click: () => ({ ok: false, error: { code: "io", details: "Navigation failed because page crashed!" } }) });
    const report = await runFireLoop({ target: course(), groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, boundGate(page, clock, { fireAt: 1000 }).gate, clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
    expect(log.clicks).toHaveLength(1);
    expect(log.loads).toHaveLength(1);
  });
});

describe("RequestGate: Abwarten nach möglichem Klick ohne Tab-Neuerstellung (LB-42, GP2)", () => {
  const target = { snapshotId: 1, lv: "9001", action: "register" } as const;
  const unknown = { ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } };

  test("Absturz beim Lesen der Warteseite: onCrash wird nicht gerufen (auch wenn es werfen würde), Ergebnis unknown", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { click: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => ({ ok: false, error: { code: "crashed" } }) });
    let recreated = 0;
    const gate = boundGate(page, clock, { fireAt: 1000, onCrash: () => { recreated += 1; throw new Error("kein Tab"); } }).gate;
    expect(await gate.submit(target, 0, OPEN, OPEN)).toEqual(unknown);
    expect(recreated).toBe(0);
    expect(log.clicks).toHaveLength(1);
    expect(log.loads).toHaveLength(0);
  });

  test("Ausnahme im Abwarten (nicht im Klick) → unknown statt abgelehnter Promise", async () => {
    const clock = new JumpClock(1000, 0);
    let clicked = false;
    const { page } = tab(clock, { click: () => { clicked = true; return { ok: true, value: { kind: "BUSY" } }; } });
    page.takeSelfNavigations = () => { if (clicked) throw new Error("weg"); return 0; };
    await expect(boundGate(page, clock, { fireAt: 1000 }).gate.submit(target, 0, OPEN, OPEN)).resolves.toEqual(unknown);
  });

  test("außerhalb eines Klicks erzeugt das Gate bei Absturz während BUSY weiter einen neuen Tab (Laden, AC-29)", async () => {
    const clock = new JumpClock(1000, 0);
    const { page } = tab(clock, { load: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => ({ ok: false, error: { code: "crashed" } }) });
    let recreated = 0;
    const fresh = tab(clock);
    const gate = boundGate(page, clock, { fireAt: 1000, onCrash: () => { recreated += 1; return fresh.page; } }).gate;
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "io", details: "tab-recreated" } });
    expect(recreated).toBe(1);
  });
});

describe("Feuer-Schleife: abgelehnte Promise aus dem Submit (LB-42, GP2)", () => {
  test("gate.submit wirft → Klick gezählt, CLICK_REFUSED click-outcome-unknown, kein Folge-Load", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock);
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    gate.submit = async () => { throw new Error("Abwarten gescheitert"); };
    const clicked: string[] = [];
    const report = await runFireLoop({ target: course(), groups: ["9001"], fireAt: 1000, waitlist: "firstChoice", onClick: (lv) => void clicked.push(lv) }, gate, clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
    expect(report.clicks).toBe(1);
    expect(clicked).toEqual(["9001"]);
    expect(log.loads).toHaveLength(1);
  });
});

describe("RequestGate: BUSY nach dem Submit, danach busy/invalid-state beim Lesen (LB-42-N1, PR-16 M1)", () => {
  const scanErrors = [
    ["busy", { code: "busy" }],
    ["invalid-state", { code: "invalid-state", details: "stale-snapshot" }],
  ] as const;

  test.each(scanErrors)("scan → %s nach BUSY: click-outcome-unknown (Schritt 3), nicht „nicht geklickt“", async (_name, error) => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { click: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => ({ ok: false, error }) });
    expect(await boundGate(page, clock, { fireAt: 1000 }).gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN))
      .toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(log.clicks).toHaveLength(1);
  });

  test.each(scanErrors)("Feuer-Schleife: scan → %s nach BUSY → Klick gezählt, CLICK_REFUSED click-outcome-unknown, kein Folge-Load", async (_name, error) => {
    const clock = new JumpClock(1000, 0);
    let clicked = false;
    const { page, log } = tab(clock, {
      click: () => { clicked = true; return { ok: true, value: { kind: "BUSY" } }; },
      scan: (index) => (clicked ? { ok: false, error } : { ok: true, value: open(100 + index) }),
    });
    const report = await runFireLoop({ target: course(), groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, boundGate(page, clock, { fireAt: 1000 }).gate, clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
    expect(report.clicks).toBe(1);
    expect(log.clicks).toHaveLength(1);
    expect(log.loads).toHaveLength(1);
  });
});


describe("LB-51: Zählung aus der Historie, Zweck, Epoche (OR-N3 §1.3–1.5)", () => {
  const key = openingKey(1000, "job-1");
  /** Tab, dessen Bereitstellung `delay` ausführt (vor der Zulassung). */
  function delayed(clock: JumpClock, delay: () => void = () => undefined) {
    const navigations: number[] = [];
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => {
        delay();
        return viaAdmission(admit, () => { navigations.push(clock.time); return { ok: true, value: open(navigations.length) }; });
      },
      scan: async () => ({ ok: true, value: open(99) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => ({ ok: false, error: { code: "invalid-state", details: "button-changed" } }), "click"),
    };
    return { page, navigations };
  }

  test("Vorbereitung vor Z.start startet; erreicht die Tab-Bereitstellung Z.start, wird sie abgelehnt (late-start, nichts gebucht)", async () => {
    const clock = new JumpClock(990, 0);
    let late = false;
    const { page, navigations } = delayed(clock, () => { if (late) clock.time = 997.2; });
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000, anchor: false, key });
    expect(binding.window()).toEqual(countWindowAround(1000));
    expect((await gate.load(course(), "prep", OPEN)).ok).toBe(true);
    late = true;
    expect(await gate.load(course(), "prep", OPEN)).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
    expect(navigations).toEqual([990]);
    expect(gate.stats).toMatchObject({ loads: 1, inWindow: 0 });
  });

  test("Fire-Load ohne Anker vor Z.start → no-anchor, keine Navigation; ab Z.start gilt der geschätzte Anker", async () => {
    const clock = new JumpClock(990, 0);
    const events: string[] = [];
    const { page, navigations } = delayed(clock);
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000, anchor: false, key, logger: { log: (event) => events.push(event) } });
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "no-anchor" } });
    expect(navigations).toHaveLength(0);
    clock.time = 997;
    expect(binding.anchor()?.start).toBe(1000);
    expect(events).toContain("opening.anchor-estimated");
  });

  test("Z wird erweitert (Uhrsprung > ε): ein früherer Start fällt in Z und zählt nachträglich mit, Z schrumpft nie", async () => {
    const clock = new JumpClock(990, 0);
    const events: string[] = [];
    const { page } = delayed(clock);
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000, anchor: false, key, logger: { log: (event) => events.push(event) } });
    await gate.load(course(), "prep", OPEN);
    expect(gate.stats.inWindow).toBe(0);
    binding.refine(992); // neue Messung: Öffnung 8 s früher
    expect(binding.window()).toEqual({ start: countWindowAround(992).start, end: countWindowAround(1000).end });
    expect(events).toContain("opening.window-widened");
    expect(gate.stats.inWindow).toBe(1);
    binding.refine(1000);
    expect(binding.window()).toEqual({ start: countWindowAround(992).start, end: countWindowAround(1000).end });
  });

  test("Session-Epoche wechselt während der Tab-Bereitstellung → session-changed, die alte URL wird nie geladen", async () => {
    const clock = new JumpClock(1000.5, 0);
    let epoch = 0;
    const { page, navigations } = delayed(clock, () => { epoch = 1; });
    const { gate } = boundGate(page, clock, { fireAt: 1000, session: { isCurrent: (value) => value === epoch } });
    expect(await gate.load(course("alt", 0), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-changed" } });
    expect(navigations).toHaveLength(0);
    expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
  });

  test("Bremse summiert die Historien aller Gates der Öffnung in Z; ausgelöst bleibt sie es auch nach Z", async () => {
    const clock = new JumpClock(1000.5, 0);
    const brake = new SessionBrake();
    const register = boundGate(delayed(clock).page, clock, { fireAt: 1000, key }).register;
    const first = boundGate(delayed(clock).page, clock, { fireAt: 1000, key, register, brake: { brake, jobId: "job-1" } }).gate;
    const second = delayed(clock);
    const other = boundGate(second.page, clock, { fireAt: 1000, key, register, brake: { brake, jobId: "job-1" } });
    for (let n = 0; n < acLoadLimit; n++) expect((await first.load(course(), "fire", OPEN)).ok).toBe(true);
    // Gleicher Auftrag (Grenze 15): Die 15 Starts des ersten Tabs zählen für den zweiten mit.
    expect(await other.gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(brake.count(key, other.binding.window() ?? { start: 0, end: 0 })).toBe(acLoadLimit);
    clock.time = 1020;
    expect(await other.gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(second.navigations).toHaveLength(0);
  });

  test("N3: sicher abgelehnter Klick gibt die Reservierung frei; Gate und Bremse buchen am Zulassungszeitpunkt", async () => {
    const clock = new JumpClock(1014.09, 0);
    const brake = new SessionBrake();
    const page: PageAdapter = {
      // Zwischen Zulassung und start() vergeht Zeit über das Ende von Z.
      loadAndScan: async (_url, admit) => { const a = admit(); if (!a.ok) return { ok: false, error: a.error }; clock.time = 1014.3; a.value.start(); return { ok: true, value: open(1) }; },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => ({ ok: false, error: { code: "invalid-state", details: "button-changed" } }), "click"),
    };
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000, key, brake: { brake, jobId: "job-1" } });
    await gate.load(course(), "fire", OPEN);
    const window = binding.window() ?? { start: 0, end: 0 };
    expect([gate.stats.inWindow, brake.count(key, window)]).toEqual([1, 1]);
    expect(gate.lastStartedAt).toBe(1014.09);
    clock.time = 1001;
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" }, 0, OPEN, OPEN))
      .toEqual({ ok: false, error: { code: "invalid-state", details: "button-changed" } });
    expect([gate.stats.inWindow, brake.count(key, window), gate.stats.submits]).toEqual([1, 1, 0]);
  });
});

describe("LB-51 Z7 (F4): Zulassungsvertrag mit drei Zuständen (OR-N3 §1.6)", () => {
  const target = { snapshotId: 1, lv: "9001", action: "register" } as const;
  const gateWith = (clock: JumpClock, page: PageAdapter, events: string[]) =>
    boundGate(page, clock, { fireAt: 1000, logger: { log: (event) => events.push(event) } }).gate;

  test("Adapter ignoriert eine Ablehnung und liefert eine Seite → Ausnahme, Start gebucht", async () => {
    const clock = new JumpClock(1000.5, 0);
    const events: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => { admit(); return { ok: true, value: open(1) }; },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async (_target, admit) => { admit(); return { ok: true, value: open(3) }; },
    };
    const gate = gateWith(clock, page, events);
    // Frist vor jetzt: die Zulassung lehnt ab (late-start), der Adapter lädt trotzdem.
    await expect(gate.load(course(), "fire", until(1000.2))).rejects.toThrow(/Port-Vertrag/);
    expect(gate.stats).toMatchObject({ loads: 1, inWindow: 1 });
    expect(await gate.submit(target, 0, until(1000.2), OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(gate.stats.submits).toBe(1);
    expect(events.filter((event) => event === "gate.admission-missing")).toHaveLength(2);
  });

  test("Adapter navigiert ohne Zulassung → Vertragsfehler (Ausnahme), gebucht; Klick unklar", async () => {
    const clock = new JumpClock(1000.5, 0);
    const events: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async () => ({ ok: true, value: open(1) }),
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: true, value: open(3) }),
    };
    const gate = gateWith(clock, page, events);
    await expect(gate.load(course(), "fire", OPEN)).rejects.toThrow(/Port-Vertrag/);
    expect(gate.stats.loads).toBe(1);
    expect(await gate.submit(target, 0, OPEN, OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(gate.stats.submits).toBe(1);
  });

  test.each([
    ["timeout", { code: "timeout", details: "Timeout 30000ms exceeded" }, 1],
    ["io", { code: "io", details: "net::ERR_ABORTED" }, 1],
    ["timeout not-started", { code: "timeout", details: "not-started" }, 0],
    ["io not-started", { code: "io", details: "not-started" }, 0],
    ["unavailable", { code: "unavailable" }, 0],
  ] as const)("GET ohne admit mit %s → gebucht: %i", async (_name, error, booked) => {
    const clock = new JumpClock(1000.5, 0);
    const events: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async () => ({ ok: false, error }),
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "invalid-state", details: "x" } }),
    };
    const gate = gateWith(clock, page, events);
    // GP11 R1 (LB-51-N3): ein möglicherweise gestarteter GET ohne Zulassung wird als eigener Fehler weitergereicht.
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: booked === 1 ? { code: "invalid-state", details: "unclear-start" } : error });
    expect(gate.stats).toMatchObject({ loads: booked, inWindow: booked });
    expect(events.includes("gate.admission-missing")).toBe(booked === 1);
  });

  test("zugelassen, Adapter bricht mit not-started ab → Reservierung frei, nichts gebucht", async () => {
    const clock = new JumpClock(1000.5, 0);
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => { const a = admit(); return a.ok ? { ok: false, error: { code: "timeout", details: "not-started" } } : { ok: false, error: a.error }; },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "invalid-state", details: "x" } }),
    };
    const gate = gateWith(clock, page, []);
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "timeout", details: "not-started" } });
    expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
    expect(gate.starts).toHaveLength(0);
  });

  test("zugelassen, Timeout ohne start() → möglicherweise gestartet, gebucht am Zulassungszeitpunkt", async () => {
    const clock = new JumpClock(1000.5, 0);
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => { const a = admit(); clock.time = 1031; return a.ok ? { ok: false, error: { code: "timeout" } } : { ok: false, error: a.error }; },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "invalid-state", details: "x" } }),
    };
    const gate = gateWith(clock, page, []);
    await gate.load(course(), "fire", OPEN);
    expect(gate.starts).toEqual([1000.5]);
    expect(gate.stats.loads).toBe(1);
  });

  test("F5: Submit mit verstrichener Frist → late-start unverändert zurück (sicherer Abbruch vor dem Klick, kein Unknown)", async () => {
    const clock = new JumpClock(1000.5, 0);
    const clicks: number[] = [];
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => ({ ok: true, value: open(1) })),
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => { clicks.push(clock.time); return { ok: true, value: open(3) }; }, "click"),
    };
    const gate = gateWith(clock, page, []);
    expect(await gate.submit(target, 0, until(1000.4), OPEN)).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
    expect(clicks).toHaveLength(0);
    expect(gate.stats).toMatchObject({ submits: 0, inWindow: 0 });
  });
});

describe("LB-51: Randfälle der Zulassung", () => {
  test("Adapter ruft die Zulassung zweimal → zweite abgelehnt (admission-reused); liefert er dann eine Seite, Vertragsfehler", async () => {
    const clock = new JumpClock(1000.5, 0);
    const refusals: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => {
        const first = admit();
        const second = admit();
        if (!second.ok) refusals.push(second.error.details ?? "");
        if (first.ok) first.value.start();
        return { ok: true, value: open(1) };
      },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000 });
    await expect(gate.load(course(), "fire", OPEN)).rejects.toThrow(/Port-Vertrag/);
    expect(refusals).toEqual(["admission-reused"]);
    expect(gate.starts).toHaveLength(1);
  });

  test("Budget-Ablehnung (still und weiter): nächster getakteter Versuch statt Abbruch", async () => {
    const clock = new JumpClock(1000.5, 0);
    let calls = 0;
    const page: PageAdapter = {
      loadAndScan: (_url, admit) => {
        calls += 1;
        return calls === 1
          ? Promise.resolve({ ok: false, error: { code: "invalid-state", details: "budget" } })
          : viaAdmission(admit, () => ({ ok: true, value: open(calls) }));
      },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000 });
    expect((await gate.load(course(), "fire", OPEN)).ok).toBe(true);
    expect(calls).toBe(2);
    expect(clock.time).toBeGreaterThan(1000.5);
  });

  test("Absturz ohne Ersatz-Tab (onCrash liefert null) → Fehler unverändert, kein zweiter Versuch", async () => {
    const clock = new JumpClock(1000.5, 0);
    const crashed = tab(clock, { load: () => ({ ok: false, error: { code: "crashed" } }) });
    const { gate } = boundGate(crashed.page, clock, { fireAt: 1000, onCrash: () => null });
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "crashed" } });
    expect(crashed.log.loads).toHaveLength(1);
  });

  test("observe liest das aktuelle Dokument ohne Netz und ohne Budget", async () => {
    const clock = new JumpClock(1000.5, 0);
    const { page, log } = tab(clock);
    const { gate } = boundGate(page, clock, { fireAt: 1000 });
    expect((await gate.observe(OPEN)).ok).toBe(true);
    expect(log.loads).toHaveLength(0);
    expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
  });
});

describe("LB-51-N2 (GP10): Historie, Vertragsbruch und Logger", () => {
  test("H1: Starts 990/991, Schätzung 1000 (ε 4,1), danach refine auf 989,5 → Z links erweitert, Gate und Bremse zählen beide Starts", async () => {
    const clock = new JumpClock(990, 0);
    const brake = new SessionBrake();
    const key = openingKey(1000, "job-1");
    const { page, log } = tab(clock, { duration: 0 });
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000, anchor: false, key, brake: { brake, jobId: "job-1" } });
    expect((await gate.load(course(), "prep", OPEN)).ok).toBe(true); // Initial-GET
    clock.time = 991;
    expect((await gate.load(course(), "prep", OPEN)).ok).toBe(true); // Login-Rücksprung
    expect(log.loads).toEqual([990, 991]);
    binding.refine(989.5);
    const window = binding.window() ?? { start: 0, end: 0 };
    expect(window.start).toBe(countWindowAround(989.5).start);
    expect(binding.fix(989.5).start).toBe(989.5);
    expect(gate.stats.inWindow).toBe(2);
    expect(brake.count(key, window)).toBe(2);
    expect(brake.count(key, { start: 989.5, end: 999.5 })).toBe(2);
  });

  test("F4: abgelehnte GET-Promise (nicht gefragt) → laut gebucht, Ausnahme bleibt", async () => {
    const clock = new JumpClock(1000.5, 0);
    const events: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async () => { throw new Error("goto abgebrochen"); },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000, logger: { log: (event) => events.push(event) } });
    await expect(gate.load(course(), "fire", OPEN)).rejects.toThrow("goto abgebrochen");
    expect(gate.stats).toMatchObject({ loads: 1, inWindow: 1 });
    expect(events).toContain("gate.admission-missing");
  });

  test("F4: abgelehnte GET-Promise nach Zulassung ohne start() → gebucht", async () => {
    const clock = new JumpClock(1000.5, 0);
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => { admit(); throw new Error("weg"); },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000 });
    await expect(gate.load(course(), "fire", OPEN)).rejects.toThrow("weg");
    expect(gate.starts).toEqual([1000.5]);
    expect(gate.stats.loads).toBe(1);
  });

  test.each([
    ["io", { code: "io", details: "net::ERR_ABORTED" }],
    ["timeout", { code: "timeout", details: "Timeout 60000ms exceeded" }],
  ] as const)("F4: Verweigerung ignoriert, GET endet mit %s → Vertragsbruch (Ausnahme), gebucht, laut", async (_name, error) => {
    const clock = new JumpClock(1000.5, 0);
    const events: string[] = [];
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => { admit(); return { ok: false, error }; },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000, logger: { log: (event) => events.push(event) } });
    // Frist 1000,2 liegt vor jetzt: Die Zulassung lehnt ab (late-start), der Adapter navigiert trotzdem.
    await expect(gate.load(course(), "fire", until(1000.2))).rejects.toThrow(/Port-Vertrag/);
    expect(gate.stats.loads).toBe(1);
    expect(events).toContain("gate.admission-missing");
  });

  test("Logger-Randfall: ein blockierender und reentranter Logger läuft erst nach dem Adapterstart (Frist, Fensterkante, Epoche unberührt)", async () => {
    const clock = new JumpClock(1009.99, 0);
    const order: string[] = [];
    let epoch = 0;
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => {
        const admitted = admit();
        if (!admitted.ok) return { ok: false, error: admitted.error };
        admitted.value.start();
        order.push(`navigate@${clock.time.toFixed(2)} epoch=${epoch}`);
        return { ok: true, value: open(1) };
      },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const logger: Logger = {
      log: (event) => {
        if (event !== "gate.navigate") return;
        clock.advance(5); // blockiert 5 s
        epoch += 1; // reentrant: entwertet die Session
        order.push("log");
      },
    };
    const { gate } = boundGate(page, clock, { fireAt: 1000, logger, session: { isCurrent: (value) => value === epoch } });
    expect((await gate.load(course("u", 0), "fire", OPEN)).ok).toBe(true);
    expect(order).toEqual(["navigate@1009.99 epoch=0", "log"]);
    // Start (Zulassung) vor der Fensterkante A + 10 s, nicht um die Logger-Blockade verschoben.
    expect(gate.lastStartedAt).toBeLessThan(1010);
  });
});

describe("LB-51-N3 (GP11 R1): ungeklärter GET-Start ist ein eigener Fehler, gezählt ab dem frühesten möglichen Start", () => {
  /** Adapter, der ohne `admit` lädt: Aufruf bei `invoke`, Antwort `error` nach `takes` Sekunden. */
  const unasked = (clock: JumpClock, takes: number, error: PortError): PageAdapter => ({
    loadAndScan: async () => {
      clock.advance(takes);
      return { ok: false, error };
    },
    scan: async () => ({ ok: true, value: open(2) }),
    clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
  });

  test.each([
    ["io", { code: "io" }],
    ["timeout", { code: "timeout", details: "Timeout 60000ms exceeded" }],
  ] as const)("%s ohne admit und ohne not-started → invalid-state/unclear-start (kein gewöhnlicher Netzfehler), laut", async (_name, error) => {
    const clock = new JumpClock(1000.5, 0);
    const events: string[] = [];
    const { gate } = boundGate(unasked(clock, 0.2, error), clock, { fireAt: 1000, logger: { log: (event) => events.push(event) } });
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "invalid-state", details: "unclear-start" } });
    expect(gate.stats.loads).toBe(1);
    expect(events).toContain("gate.admission-missing");
  });

  test("not-started ohne admit bleibt ein gewöhnlicher Fehler und wird nicht gebucht", async () => {
    const clock = new JumpClock(1000.5, 0);
    const { gate } = boundGate(unasked(clock, 0.2, { code: "io", details: "not-started" }), clock, { fireAt: 1000 });
    expect(await gate.load(course(), "fire", OPEN)).toEqual({ ok: false, error: { code: "io", details: "not-started" } });
    expect(gate.stats.loads).toBe(0);
  });

  test.each([
    ["Start in Z, Fehler erst nach der Fensterkante", 1012.5, 2],
    ["Aufruf kurz vor Z, Fehler in Z", 995.4, 1.5],
  ] as const)("%s → in Z gezählt (Gate und Bremse)", async (_name, invoke, takes) => {
    const clock = new JumpClock(invoke, 0);
    const brake = new SessionBrake();
    const key = openingKey(1000, "job-1");
    const { gate, binding } = boundGate(unasked(clock, takes, { code: "timeout" }), clock, { fireAt: 1000, key, brake: { brake, jobId: "job-1" } });
    const window = binding.window() ?? { start: 0, end: 0 };
    expect(window).toEqual(countWindowAround(1000));
    expect((await gate.load(course(), invoke < window.start ? "prep" : "fire", OPEN)).ok).toBe(false);
    expect(clock.time).toBeGreaterThan(invoke);
    expect(gate.stats.inWindow).toBe(1);
    expect(brake.count(key, window)).toBe(1);
  });
});

describe("LB-40c-A H3 (PR-24): Reservierung vor start() zählt in der Bremse aller Gates der Öffnung", () => {
  test("zwei Gates derselben Öffnung: Zulassung A, dann Zulassung B vor A.start() → Bremsensumme sieht beide, B abgelehnt", async () => {
    const key = openingKey(1000, "job-1");
    const clock = new JumpClock(1003, 0);
    const brake = new SessionBrake();
    // 14 frühere Starts desselben Auftrags in Z (Grenze 1 Auftrag × 15).
    brake.register("job-1", Symbol("vorher"), key, () => Array.from({ length: acLoadLimit - 1 }, (_, n) => 1000 + n * 0.1));
    const register = boundGate(tab(clock).page, clock, { fireAt: 1000, key }).register;
    const second = tab(clock);
    const b = boundGate(second.page, clock, { fireAt: 1000, key, register, brake: { brake, jobId: "job-1" } }).gate;
    let duringA: Result<PageSnapshot> | null = null;
    const pageA: PageAdapter = {
      loadAndScan: async (_url, admit) => {
        const admitted = admit();
        if (!admitted.ok) return { ok: false, error: admitted.error };
        // Zwischen Zulassung und start(): B fragt an. A ist nur reserviert.
        duringA = await b.load(course(), "fire", OPEN);
        admitted.value.start();
        return { ok: true, value: open(1) };
      },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "invalid-state", details: "x" } }),
    };
    const a = boundGate(pageA, clock, { fireAt: 1000, key, register, brake: { brake, jobId: "job-1" } });
    expect((await a.gate.load(course(), "fire", OPEN)).ok).toBe(true);
    expect(duringA).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(second.log.loads).toHaveLength(0);
    expect(brake.count(key, a.binding.window() ?? { start: 0, end: 0 })).toBe(acLoadLimit);
  });
});

describe("OR-FS §3.2 (LB-40c-A-N4-FS): Gate reicht die Frist der Navigation als Adapter-Budget weiter", () => {
  test("prep: Budget bis zur Frist des Aufrufers (Z.start ist nur Startgrenze, LB-40c-A-N5); fire: bis zur Feuerfrist", async () => {
    const clock = new JumpClock(900, 0);
    const limits: (number | undefined)[] = [];
    const page: PageAdapter = {
      loadAndScan: (_url, admit, limit) => { limits.push(limit?.budgetMs); return viaAdmission(admit, () => ({ ok: true, value: open(1) })); },
      clickAndWait: (_target, admit) => viaAdmission(admit, () => ({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } }), "click"),
      scan: () => Promise.resolve({ ok: true, value: open(2) }),
    };
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000 });
    const zoneStart = binding.window()!.start;
    await gate.load(course(), "prep", until(950));
    expect(limits.at(-1)).toBeCloseTo(50_000, 0);
    await gate.load(course(), "prep", OPEN);
    expect(limits.at(-1)).toBe(Infinity);
    expect(zoneStart).toBeGreaterThan(clock.time);
    clock.time = 1000;
    await gate.load(course(), "fire", OPEN);
    expect(limits.at(-1)).toBeCloseTo((binding.anchor()!.fireDeadline - 1000) * 1000, 0);
  });
});

describe("LB-40c-A-N8 F2: wirksame Frist bei BUSY", () => {
  const busy = { ok: true, value: { kind: "BUSY" } } as const;
  const late = { ok: false, error: { code: "timeout", details: "deadline" } };

  test("verspäteter Wecker nach BUSY startet keinen Scan", async () => {
    const clock = new JumpClock(1000, 0);
    const sleep = clock.sleepUntil.bind(clock);
    clock.sleepUntil = (at) => sleep(at > 1000 ? at + 1 : at);
    const { page, log } = tab(clock, { duration: 0, load: () => busy });
    const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
    expect(await gate.load(course(), "fire", until(1000.5))).toEqual(late);
    expect(log.scans).toHaveLength(0);
    expect(log.loads).toEqual([1000]);
  });

  test.each(["caller", "anchor"] as const)("Scan vor %s-Frist gestartet, danach geliefert: Ergebnis verwerfen", async (source) => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { duration: 0, load: () => busy });
    const { gate, binding } = boundGate(page, clock, { fireAt: 1000 });
    const anchorDeadline = binding.anchor()!.fireDeadline;
    const deadline = source === "anchor" ? anchorDeadline : 1000.5;
    if (source === "anchor") clock.time = anchorDeadline - 0.5;
    let budget = 0;
    const scan = page.scan.bind(page);
    page.scan = (limit) => {
      budget = limit.budgetMs;
      const pending = scan(limit);
      clock.time = deadline + 1;
      return pending;
    };
    expect(await gate.load(course(), "fire", source === "anchor" ? OPEN : until(deadline))).toEqual(late);
    expect(log.scans).toHaveLength(1);
    expect(budget).toBeCloseTo((deadline - log.scans[0]!) * 1000, 6);
    expect(log.loads).toHaveLength(1);
  });
});

test("LB-40c-A-N8 F5: Budget-Backoff endet an der Frist ohne weiteren Adapteraufruf", async () => {
  const clock = new JumpClock(1000, 0);
  const { page, log } = tab(clock, { duration: 0 });
  const gate = boundGate(page, clock, { fireAt: 1000 }).gate;
  let attempts = 0;
  const load = page.loadAndScan.bind(page);
  page.loadAndScan = (...args) => { attempts += 1; return load(...args); };
  for (let index = 0; index < 12; index += 1) {
    expect((await gate.load(course(), "fire", OPEN)).ok).toBe(true);
  }
  // Eine alte Taktprobe lässt den Adapter am Burst-Budget ankommen. Die Zulassung entscheidet mit der Historie.
  const nextAt = gate.nextAt.bind(gate);
  gate.nextAt = () => {
    gate.nextAt = nextAt;
    return 1001.8;
  };
  expect(await gate.load(course(), "fire", until(1001.9))).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(clock.time).toBe(1001.9);
  expect(attempts).toBe(13);
  expect(log.loads).toHaveLength(12);
});

describe("LB-34-T1 (PR-57c H2, Mutation P6): Prüffunktion für Belege wirft → fail-closed", () => {
  test("evidenceUsable wirft → kein LOGGED_OUT, sondern session-suspect, laut protokolliert (Pfad maskiert); nutzbar bleibt Beleg", async () => {
    const loggedOut: PageSnapshot = { kind: "LOGGED_OUT", evidence: "login-document" };
    const run = async (evidenceUsable: () => boolean) => {
      const clock = new JumpClock(1000, 0);
      const { page } = tab(clock, { load: () => ({ ok: true, value: loggedOut }) });
      const events: { event: string; data?: unknown }[] = [];
      const logger: Logger = { log: (event, data) => void events.push({ event, data }) };
      const register = new OpeningRegister(clock, logger);
      const binding = new OpeningBinding(register, openingKey(1000, "job"), 1000);
      binding.fix(1000);
      const gate = new RequestGate(page, clock, binding, { session: alwaysCurrent, logger, evidenceUsable });
      return { result: await gate.load(course(), "fire", OPEN), events };
    };
    const thrown = await run(() => { throw new Error("Prüfung kaputt MARK-P6 /kdcs/x/y/"); });
    expect(thrown.result).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" } });
    expect(thrown.events.map((entry) => entry.event)).toEqual(expect.arrayContaining(["gate.evidence-check-failed", "gate.evidence-deferred"]));
    // Pfade im Ausnahmetext erreichen das Log nur maskiert (D7, GP46 R4-Rest).
    expect(JSON.stringify(thrown.events)).not.toContain("/kdcs/x/y/");
    // Gegenstück: nutzbar → der Beleg bleibt LOGGED_OUT (der Test prüft also die Fehlerbehandlung, nicht eine Dauersperre).
    expect((await run(() => true)).result).toEqual({ ok: true, value: loggedOut });
  });
});
