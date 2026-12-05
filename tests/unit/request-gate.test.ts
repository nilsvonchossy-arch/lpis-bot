import { describe, expect, test } from "vitest";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { RequestGate } from "../../src/core/engine/request-gate.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { Logger, PageAdapter, Result } from "../../src/core/ports.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { rowControl } from "../gemeinsam/row-control.js";
import { viaAdmission } from "../gemeinsam/admission.js";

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
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    for (let n = 0; n < 12; n++) expect((await gate.load("u")).ok).toBe(true);
    const target = { snapshotId: 12, lv: "9001", action: "register" } as const;
    expect(clock.time).toBeLessThan(1002);
    expect(await gate.submit(target)).toEqual({ ok: false, error: { code: "invalid-state", details: "budget" } });
    expect(gate.stats.inWindow).toBe(12);
    clock.time = 1002;
    expect((await gate.submit(target)).ok).toBe(true);
    expect(log.clicks).toEqual([1002]);
  });

  test("Laden und Absenden im Wechsel: zusammen ≤ 15 in 10 s; ist das Budget erschöpft, wird nicht abgesendet", async () => {
    const clock = new JumpClock(1000, 0);
    // Jeder Klick wird ausgelöst (ein abgelehnter Klick sendet nichts und bucht nach D-128 nichts).
    const { page, log } = tab(clock, { click: (index) => ({ ok: true, value: open(200 + index) }) });
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    const refusals: string[] = [];
    while (clock.time < 1000 + acWindow) {
      const loaded = await gate.load("u");
      if (loaded.ok && loaded.value.kind === "GROUPS") {
        const sent = await gate.submit({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" });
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
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    while (clock.time < 1030) await gate.load("u");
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
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    for (let i = 0; i < 10; i++) await gate.load("u");
    gate.openWindow(1000);
    while (clock.time < 1000 + acWindow) await gate.load("u");
    expect(inWindow(log.loads, 1000)).toBeLessThanOrEqual(acLoadLimit);
  });

  test("nie zwei Aufrufe zugleich: ein zweiter Aufruf während eines laufenden wird mit busy abgelehnt", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock);
    const gate = new RequestGate(page, clock);
    const [first, second] = await Promise.all([gate.load("u"), gate.load("u")]);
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
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    const loaded = await gate.load("u");
    expect(loaded.ok).toBe(true);
    const result = await gate.submit({ snapshotId: 1, lv: "9001", action: "register" });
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
    const report = await runFireLoop({ url: "u", groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, new RequestGate(page, clock), clock);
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
    const gate = new RequestGate(page, clock, logger);
    gate.openWindow(1000);
    await gate.load("u");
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
    const gate = new RequestGate(original.page, clock, undefined, () => fresh.page, { brake, jobId: "job" });
    gate.openWindow(1000, openingKey(1000, "job"));
    for (let n = 0; n < acLoadLimit; n++) expect((await gate.load("u")).ok).toBe(true);
    expect(inWindow([...original.log.loads, ...fresh.log.loads], 1000)).toBe(acLoadLimit);
    expect(fresh.log.loads[0]).toBeGreaterThanOrEqual(1000 + acWindow);
    expect(gate.stats.inWindow).toBe(brake.count(openingKey(1000, "job")));
  });

  test("B5: die Session-Bremse verweigert auch den Ersatz-Load", async () => {
    const clock = new JumpClock(1000, 0);
    const original = tab(clock, { load: () => ({ ok: false, error: { code: "crashed" } }) });
    const fresh = tab(clock);
    const brake = new SessionBrake();
    const gate = new RequestGate(original.page, clock, undefined, () => fresh.page, { brake, jobId: "job" });
    gate.openWindow(1000, openingKey(1000, "job"));
    for (let n = 1; n < acLoadLimit; n++) expect(brake.admit(openingKey(1000, "job"))).toBe(true);
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(fresh.log.loads).toHaveLength(0);
    expect(gate.stats.loads).toBe(1);
  });

  test("Laden: neuer Tab, erneutes Laden zählt als Navigation; Absenden: nie blind wiederholt", async () => {
    const clock = new JumpClock(1000, 0);
    const crashed = tab(clock, { load: () => ({ ok: false, error: { code: "crashed" } }), click: () => ({ ok: false, error: { code: "crashed" } }) });
    const fresh = tab(clock);
    let recreated = 0;
    const gate = new RequestGate(crashed.page, clock, undefined, () => {
      recreated += 1;
      return fresh.page;
    });
    expect((await gate.load("u")).ok).toBe(true);
    expect(gate.stats.loads).toBe(2);
    const other = new RequestGate(crashed.page, clock, undefined, () => fresh.page);
    expect(await other.submit({ snapshotId: 1, lv: "9001", action: "register" })).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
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
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" })).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(gate.stats).toMatchObject({ submits: 1, inWindow: 1 });
  });

  test("B10: Absturz beim Abwarten der Warteseite nach dem Klick → unklar, kein erneutes Laden", async () => {
    const clock = new JumpClock(1000, 0);
    const busy = tab(clock, {
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: () => ({ ok: false, error: { code: "crashed" } }),
    });
    const fresh = tab(clock);
    const gate = new RequestGate(busy.page, clock, undefined, () => fresh.page);
    gate.openWindow(1000);
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" })).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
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
    const gate = new RequestGate(page, clock);
    const result = await gate.load("u");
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
    const gate = new RequestGate(page, clock);
    gate.openWindow(1000);
    const result = await gate.load("u");
    expect(result.ok && result.value.kind).toBe("GROUPS");
    expect(log.loads).toHaveLength(1);
    expect(log.scans.length).toBeGreaterThan(2);
    expect(gate.stats.selfNavigations).toBe(1);
  });

  test("io navigation-in-progress bis zur Frist: BUSY bleibt, danach laut weiter (kein Laden, keine Endlosschleife)", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { load: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => navigating });
    const gate = new RequestGate(page, clock);
    const result = await gate.load("u", 1004);
    expect(result).toEqual({ ok: true, value: { kind: "BUSY" } });
    expect(clock.time).toBeGreaterThanOrEqual(1004);
    expect(log.loads).toHaveLength(1);
  });

  test("anderes io während BUSY beendet das Warten sofort wie bisher", async () => {
    const clock = new JumpClock(1000, 0);
    const broken: Result<PageSnapshot> = { ok: false, error: { code: "io", details: "Target page, context or browser has been closed" } };
    const { page, log } = tab(clock, { load: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => broken });
    const gate = new RequestGate(page, clock);
    expect(await gate.load("u")).toEqual(broken);
    expect(log.scans).toHaveLength(1);
    expect(log.loads).toHaveLength(1);
  });

  test("io außerhalb von BUSY (auch navigation-in-progress) wird unverändert zurückgegeben, ohne Lesen oder erneutes Laden", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { load: () => navigating });
    const gate = new RequestGate(page, clock);
    expect(await gate.load("u")).toEqual(navigating);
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
    const gate = new RequestGate(page, clock, undefined, () => {
      recreated += 1;
      return null;
    });
    expect(await gate.submit(target)).toEqual(unknown);
    expect(gate.stats.submits).toBe(1);
    expect(recreated).toBe(0);
  });

  test("Fehler beim Abwarten der Warteseite nach dem Klick → click-outcome-unknown", async () => {
    const clock = new JumpClock(1000, 0);
    const { page } = tab(clock, {
      click: () => ({ ok: true, value: { kind: "BUSY" } }),
      scan: () => ({ ok: false, error: { code: "io", details: "Target page, context or browser has been closed" } }),
    });
    expect(await new RequestGate(page, clock).submit(target)).toEqual(unknown);
  });

  test("invalid-state und busy vom Adapter (kein Klick ausgelöst) bleiben unverändert", async () => {
    const clock = new JumpClock(1000, 0);
    for (const error of [{ code: "invalid-state", details: "stale-snapshot" }, { code: "invalid-state", details: "synthetic-signature" }, { code: "busy" }] as const) {
      const { page } = tab(clock, { click: () => ({ ok: false, error }) });
      expect(await new RequestGate(page, clock).submit(target)).toEqual({ ok: false, error });
    }
  });

  test("Feuer-Schleife: io im Absenden → CLICK_REFUSED click-outcome-unknown, kein Folge-Load, kein zweiter Klick", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock, { click: () => ({ ok: false, error: { code: "io", details: "Navigation failed because page crashed!" } }) });
    const report = await runFireLoop({ url: "u", groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, new RequestGate(page, clock), clock);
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
    const gate = new RequestGate(page, clock, undefined, () => { recreated += 1; throw new Error("kein Tab"); });
    expect(await gate.submit(target)).toEqual(unknown);
    expect(recreated).toBe(0);
    expect(log.clicks).toHaveLength(1);
    expect(log.loads).toHaveLength(0);
  });

  test("Ausnahme im Abwarten (nicht im Klick) → unknown statt abgelehnter Promise", async () => {
    const clock = new JumpClock(1000, 0);
    let clicked = false;
    const { page } = tab(clock, { click: () => { clicked = true; return { ok: true, value: { kind: "BUSY" } }; } });
    page.takeSelfNavigations = () => { if (clicked) throw new Error("weg"); return 0; };
    await expect(new RequestGate(page, clock).submit(target)).resolves.toEqual(unknown);
  });

  test("außerhalb eines Klicks erzeugt das Gate bei Absturz während BUSY weiter einen neuen Tab (Laden, AC-29)", async () => {
    const clock = new JumpClock(1000, 0);
    const { page } = tab(clock, { load: () => ({ ok: true, value: { kind: "BUSY" } }), scan: () => ({ ok: false, error: { code: "crashed" } }) });
    let recreated = 0;
    const fresh = tab(clock);
    const gate = new RequestGate(page, clock, undefined, () => { recreated += 1; return fresh.page; });
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "io", details: "tab-recreated" } });
    expect(recreated).toBe(1);
  });
});

describe("Feuer-Schleife: abgelehnte Promise aus dem Submit (LB-42, GP2)", () => {
  test("gate.submit wirft → Klick gezählt, CLICK_REFUSED click-outcome-unknown, kein Folge-Load", async () => {
    const clock = new JumpClock(1000, 0);
    const { page, log } = tab(clock);
    const gate = new RequestGate(page, clock);
    gate.submit = async () => { throw new Error("Abwarten gescheitert"); };
    const clicked: string[] = [];
    const report = await runFireLoop({ url: "u", groups: ["9001"], fireAt: 1000, waitlist: "firstChoice", onClick: (lv) => void clicked.push(lv) }, gate, clock);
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
    expect(await new RequestGate(page, clock).submit({ snapshotId: 1, lv: "9001", action: "register" }))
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
    const report = await runFireLoop({ url: "u", groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, new RequestGate(page, clock), clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
    expect(report.clicks).toBe(1);
    expect(log.clicks).toHaveLength(1);
    expect(log.loads).toHaveLength(1);
  });
});

describe("RequestGate: Zulassung am Navigationsaufruf, festes Fenster aus dem Öffnungsanker (D-128)", () => {
  const key = openingKey(2000, "job-1");
  const anchor = { key, start: 1000 };

  test("T3: früher Start im festen Fenster zählt weiter, auch wenn die Feuer-Schleife erst > 10 s später öffnet", async () => {
    const clock = new JumpClock(999, 0);
    const { page, log } = tab(clock, { duration: 0 });
    const brake = new SessionBrake();
    const gate = new RequestGate(page, clock, undefined, undefined, { brake, jobId: "job-1" });
    gate.setWindow(anchor);
    clock.time = 1000.3;
    await gate.load("u");
    expect(gate.stats.inWindow).toBe(1);
    expect(brake.count(key)).toBe(1);
    clock.time = 1011;
    // Feuer-Schleife öffnet spät (oder nach Erholung erneut): das feste Fenster bleibt, nichts wird neu oder doppelt gezählt.
    gate.openWindow(1000, key);
    gate.openWindow(1011, key);
    expect(gate.stats.inWindow).toBe(1);
    expect(brake.count(key)).toBe(1);
    await gate.load("u");
    expect(log.loads).toEqual([1000.3, 1011]);
    expect(gate.stats.inWindow).toBe(1);
    expect(brake.count(key)).toBe(1);
  });

  test("Load vor dem Fenster zählt nicht; gezählt wird am tatsächlichen Start, nicht am Ende (T2)", async () => {
    const clock = new JumpClock(999.95, 0);
    const { page } = tab(clock, { duration: 0.2 });
    const gate = new RequestGate(page, clock);
    gate.setWindow(anchor);
    await gate.load("u");
    expect(clock.time).toBeGreaterThan(1000);
    expect(gate.stats.inWindow).toBe(0);
    clock.time = 1009.9;
    await gate.load("u");
    expect(clock.time).toBeGreaterThan(1010);
    expect(gate.stats.inWindow).toBe(1);
  });

  test("T5: Bremse löst zwischen Gate-Aufruf und Navigation aus → keine Navigation, keine Buchung, laut (session-brake)", async () => {
    const clock = new JumpClock(1000.5, 0);
    const brake = new SessionBrake();
    const events: string[] = [];
    const loads: number[] = [];
    const open1: PageSnapshot = open(1);
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => {
        // Verzögerte Tab-Bereitstellung; währenddessen verbraucht ein anderer Tab das Session-Limit.
        while (brake.admit(key)) { /* Limit ausschöpfen */ }
        return viaAdmission(admit, () => { loads.push(clock.time); return { ok: true, value: open1 }; });
      },
      scan: async () => ({ ok: true, value: open1 }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const gate = new RequestGate(page, clock, { log: (event) => events.push(event) }, undefined, { brake, jobId: "job-1" });
    gate.setWindow(anchor);
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(loads).toHaveLength(0);
    expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
    expect(events).toContain("gate.session-brake");
  });

  test("Bremse vor dem Aufruf schon ausgelöst → Adapter navigiert nicht (auch ohne laufende Feuer-Schleife)", async () => {
    const clock = new JumpClock(1000.5, 0);
    const brake = new SessionBrake();
    const { page, log } = tab(clock);
    const gate = new RequestGate(page, clock, undefined, undefined, { brake, jobId: "job-1" });
    gate.setWindow(anchor);
    while (brake.admit(key)) { /* Limit ausschöpfen */ }
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(log.loads).toHaveLength(0);
  });

  test("Ersatz-Load nach Absturz und Feuer-Schleife: alle Navigationen im Fenster ≤ Budget (15), Gate-Zähler = tatsächliche Starts", async () => {
    const clock = new JumpClock(1000.2, 0);
    const locked: Result<PageSnapshot> = { ok: true, value: { ...(open(1) as Extract<PageSnapshot, { kind: "GROUPS" }>), rowsByLv: { "9001": { lv: "9001", free: 5, button: rowControl("register", false) } } } };
    let first = true;
    const starts: number[] = [];
    const fresh = tab(clock, { load: () => locked });
    const crashing: PageAdapter = {
      loadAndScan: (_url, admit) => viaAdmission(admit, () => { starts.push(clock.time); if (first) { first = false; return { ok: false, error: { code: "crashed" } }; } return locked; }),
      scan: async () => locked,
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const gate = new RequestGate(crashing, clock, undefined, () => fresh.page);
    gate.setWindow(anchor);
    // FINAL_SYNC-Reload nach der Öffnung, Tab stürzt ab, Ersatz-Load über das Gate.
    await gate.load("u");
    await runFireLoop({ url: "u", groups: ["9001"], fireAt: 1000, waitlist: "firstChoice" }, gate, clock);
    const all = [...starts, ...fresh.log.loads];
    expect(inWindow(all, 1000)).toBeLessThanOrEqual(15);
    expect(gate.stats.inWindow).toBe(inWindow(all, 1000));
  });
});

describe("LB-40b-N3: Bindung, Generation, Reservierung, Port-Vertrag (LB-W1-GP6 N1–N4)", () => {
  const key = openingKey(2000, "job-1");
  type Anchor = { key: typeof key; start: number; fireDeadline: number };
  function bound(clock: JumpClock, options: { anchor?: () => Anchor | undefined; prepUntil?: number; current?: () => boolean; delay?: () => void } = {}) {
    const brake = new SessionBrake();
    const navigations: number[] = [];
    const page: PageAdapter = {
      loadAndScan: async (_url, admit) => {
        options.delay?.(); // verzögerte Tab-Bereitstellung
        return viaAdmission(admit, () => { navigations.push(clock.time); return { ok: true, value: open(navigations.length) }; });
      },
      scan: async () => ({ ok: true, value: open(99) }),
      clickAndWait: (_target, admit) => viaAdmission(admit, () => ({ ok: false, error: { code: "invalid-state", details: "button-changed" } }), "click"),
    };
    const gate = new RequestGate(page, clock, undefined, undefined, { brake, jobId: "job-1" });
    gate.bind({
      key, anchor: options.anchor ?? (() => undefined), prepUntil: () => options.prepUntil ?? Number.POSITIVE_INFINITY,
      fireUntil: () => Number.POSITIVE_INFINITY, current: options.current ?? (() => true),
    });
    return { gate, brake, navigations };
  }

  test("N1: Anker wird während der Tab-Bereitstellung gesetzt → Initial-Load zählt am Navigationspunkt im Fenster (Gate und Bremse)", async () => {
    const clock = new JumpClock(999, 0);
    let anchor: Anchor | undefined;
    const { gate, brake, navigations } = bound(clock, {
      anchor: () => anchor,
      delay: () => { anchor = { key, start: 1000, fireDeadline: 1120 }; clock.time = 1000.4; },
    });
    expect((await gate.load("u")).ok).toBe(true);
    expect(navigations).toEqual([1000.4]);
    expect(gate.stats.inWindow).toBe(1);
    expect(brake.count(key)).toBe(1);
  });

  test("N1: früherer Anker eines anderen Auftrags während des Wartens → Vorbereitung startet nicht mehr (late-start), keine Buchung", async () => {
    const clock = new JumpClock(999, 0);
    let anchor: Anchor | undefined;
    const { gate, navigations } = bound(clock, {
      anchor: () => anchor, prepUntil: 1001,
      delay: () => { anchor = { key, start: 999.5, fireDeadline: 1119.5 }; clock.time = 999.7; },
    });
    expect(await gate.load("u", Number.POSITIVE_INFINITY, "prep")).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
    expect(navigations).toHaveLength(0);
    expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
  });

  test("N1: Bremse der Öffnung schon ausgelöst → auch der erste Load (vor jeder Feuer-Schleife) navigiert nicht", async () => {
    const clock = new JumpClock(1000.5, 0);
    const { gate, brake, navigations } = bound(clock, { anchor: () => ({ key, start: 1000, fireDeadline: 1120 }) });
    brake.register("job-2", Symbol("other"), key);
    while (brake.admit(key)) { /* andere Tabs verbrauchen das Limit */ }
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(navigations).toHaveLength(0);
  });

  test("H2 (PR-20): Bremse ausgelöst, Load nach dem Fensterende → keine Navigation", async () => {
    const clock = new JumpClock(1015, 0);
    const { gate, brake, navigations } = bound(clock, { anchor: () => ({ key, start: 1000, fireDeadline: 1120 }) });
    while (brake.admit(key)) { /* Limit ausschöpfen, Bremse löst aus */ }
    expect(brake.isTripped(key)).toBe(true);
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(navigations).toHaveLength(0);
  });

  test("N2: Generation am Navigationspunkt veraltet (Wechsel während der Tab-Bereitstellung) → alte URL wird nicht geladen", async () => {
    const clock = new JumpClock(1000.5, 0);
    let current = true;
    const { gate, navigations } = bound(clock, { anchor: () => ({ key, start: 1000, fireDeadline: 1120 }), current: () => current, delay: () => { current = false; } });
    expect(await gate.load("u")).toEqual({ ok: false, error: { code: "invalid-state", details: "session-changed" } });
    expect(navigations).toHaveLength(0);
    expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
  });

  test("N3: sicher abgelehnter Klick gibt die Reservierung in Gate und Bremse frei; ein ausgelöster bucht beide zum selben Zeitpunkt", async () => {
    const clock = new JumpClock(1000.5, 0);
    const { gate, brake } = bound(clock, { anchor: () => ({ key, start: 1000, fireDeadline: 1120 }) });
    const loaded = await gate.load("u");
    if (!loaded.ok || loaded.value.kind !== "GROUPS") throw new Error("keine Seite");
    expect([gate.stats.inWindow, brake.count(key)]).toEqual([1, 1]);
    expect(await gate.submit({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }))
      .toEqual({ ok: false, error: { code: "invalid-state", details: "button-changed" } });
    expect([gate.stats.inWindow, brake.count(key), gate.stats.submits]).toEqual([1, 1, 0]);
  });

  test("N3: Reservierung an der Fenstergrenze: Gate und Bremse nutzen denselben Zeitpunkt (Zulassung kurz vor Fensterende)", async () => {
    const clock = new JumpClock(1009.99, 0);
    const brake = new SessionBrake();
    const page: PageAdapter = {
      // Zwischen Zulassung und start() vergeht Zeit über die Fenstergrenze.
      loadAndScan: async (_url, admit) => { const a = admit(); if (!a.ok) return { ok: false, error: a.error }; clock.time = 1010.2; a.value.start(); return { ok: true, value: open(1) }; },
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: false, error: { code: "io" } }),
    };
    const gate = new RequestGate(page, clock, undefined, undefined, { brake, jobId: "job-1" });
    gate.setWindow({ key, start: 1000 });
    await gate.load("u");
    expect([gate.stats.inWindow, brake.count(key)]).toEqual([1, 1]);
    expect(gate.lastStartedAt).toBeLessThan(1010);
  });

  test("N4: Adapter navigiert ohne Zulassung → Vertragsfehler (laut, Ausnahme), Start gebucht; beim Klick unklarer Ausgang", async () => {
    const clock = new JumpClock(1000.5, 0);
    const page: PageAdapter = {
      loadAndScan: async () => ({ ok: true, value: open(1) }),
      scan: async () => ({ ok: true, value: open(2) }),
      clickAndWait: async () => ({ ok: true, value: open(3) }),
    };
    const events: string[] = [];
    const gate = new RequestGate(page, clock, { log: (event) => events.push(event) });
    gate.setWindow({ key, start: 1000 });
    await expect(gate.load("u")).rejects.toThrow(/Port-Vertrag/);
    expect(gate.stats.loads).toBe(1);
    expect(await gate.submit({ snapshotId: 1, lv: "9001", action: "register" })).toEqual({ ok: false, error: { code: "invalid-state", details: "click-outcome-unknown" } });
    expect(gate.stats.submits).toBe(1);
    expect(events.filter((event) => event === "gate.admission-missing")).toHaveLength(2);
  });
});
