import { afterEach, describe, expect, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { PlaywrightPageAdapter, type PlaywrightAdapterOptions } from "../../src/adapters/playwright-page-adapter.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import type { Logger, NavigationAdmission, Result } from "../../src/core/ports.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";
import { courseUrl as url, FakeCdp, fakePage, fakeTabs, groupsDocument } from "../gemeinsam/fake-cdp.js";
import { OPEN, until } from "../gemeinsam/frist.js";

/**
 * Adapter auf dem Vorgangsmodell (LB-40e, OR-40d): Fake-CDP statt Playwright-Seite. Fehlerinjektion und Invarianten
 * in tests/unit/cdp-operation.test.ts; hier die Fachfälle (E-013, PR-04, D-128, LB-40b R3, LB-40d N1/N3, GP16 G1).
 */
const unclear = { ok: false, error: { code: "invalid-state", details: "unclear-start" } };
type Setup = (fake: FakeCdp, index: number) => void;

function adapterWith(setup: Setup = () => undefined, logger?: Logger, extra: Partial<PlaywrightAdapterOptions> = {}, mode: "live" | "fake" = "fake") {
  const tabs = fakeTabs(setup);
  const adapter = new PlaywrightPageAdapter(tabs.first, logger, mode, { ...tabs.options, ...extra });
  return { adapter, tabs: tabs.tabs, fake: (index = 0) => tabs.tabs[index]!.fake };
}

function recordingAdmit(order: string[]): NavigationAdmission {
  return () => {
    order.push("admit");
    queueMicrotask(() => order.push("microtask"));
    return { ok: true, value: { start: () => order.push("start") } };
  };
}

const evaluations = (fake: FakeCdp) => fake.calls.filter((call) => call === "Runtime.evaluate").length;

afterEach(() => { vi.useRealTimers(); });

test.each([
  ["LVA", "anmelden", "button", "register", "live"],
  ["LVA", "anmelden", "button", "register", "fake"],
  ["WLADD", "eintragen", "button", "waitlist", "live"],
  ["WLADD", "eintragen", "button", "waitlist", "fake"],
  ["WLADD", "eintragen", "input", "waitlist", "live"],
  ["WLADD", "eintragen", "input", "waitlist", "fake"],
] as const)("E-013: synthetische Signatur %s/%s (%s, %s) im Modus %s", async (prefix, label, tag, action, mode) => {
  const tabs = fakeTabs();
  const fake = new FakeCdp({ prefix, label, tag });
  tabs.tabs[0]!.fake = fake;
  const adapter = new PlaywrightPageAdapter(tabs.first, undefined, mode, tabs.options);
  const scanned = await adapter.loadAndScan(url, fixtureAdmission);
  if (!scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
  expect(scanned.value.rowsByLv["9001"]?.button?.verdict).toBe("allowed");
  const result = await adapter.clickAndWait({ snapshotId: scanned.value.snapshotId, lv: "9001", action }, fixtureAdmission);
  if (mode === "live") {
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "synthetic-signature" } });
    expect(fake.clicks).toBe(0);
  } else {
    expect(result.ok && result.value.kind).toBe("GROUPS");
    expect(result.ok && result.value.kind === "GROUPS" && result.value.snapshotId).not.toBe(scanned.value.snapshotId);
    expect(fake.clicks).toBe(1);
  }
});

test("PR-04: Absturz nach Auslösen des Klicks im Adapter → Lauf bricht mit unklarem Ausgang ab", async () => {
  const tabs = fakeTabs();
  const tab = tabs.tabs[0]!;
  tab.fake.behave["Runtime.evaluate"] = (params, fake) => {
    const before = fake.clicks;
    const value = fake.evaluate(params);
    if (fake.clicks > before) {
      tab.crash();
      fake.emit("Inspector.targetCrashed", {});
      throw new Error("Target crashed");
    }
    return value;
  };
  const clock = new JumpClock(1000);
  const gate = boundGate(new PlaywrightPageAdapter(tabs.first, undefined, "fake", tabs.options), clock, { fireAt: 1000 }).gate;
  const report = await runFireLoop({ target: course(url), groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
  expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
  expect(gate.stats).toMatchObject({ loads: 1, submits: 1, inWindow: 2 });
  expect(tab.fake.clicks).toBe(1);
});

test("D-128: Zulassung abgelehnt → kein Page.navigate, Fehler unverändert, nichts gebucht, Tab bleibt", async () => {
  const { adapter, fake } = adapterWith();
  const refuse = (details: string) => () => ({ ok: false as const, error: { code: "invalid-state" as const, details } });
  for (const details of ["session-brake", "budget"]) {
    expect(await adapter.loadAndScan(url, refuse(details))).toEqual({ ok: false, error: { code: "invalid-state", details } });
  }
  expect(await adapter.loadAndScan(url, () => ({ ok: false, error: { code: "timeout", details: "late-start" } })))
    .toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(fake().calls).not.toContain("Page.navigate");
  let started = 0;
  const admitted = await adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { started += 1; expect(fake().calls).not.toContain("Page.navigate"); } } }));
  expect(admitted.ok).toBe(true);
  expect(started).toBe(1);
  expect(fake().calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
  expect(adapter.state).toEqual({ poisoned: false, replacements: 0 });
});

test("R3 (LB-40b): Gate lässt kurz vor der Frist zu, Tab erst nach der Frist bereit → keine Navigation nach der Frist", async () => {
  const clock = new JumpClock(1000, 0);
  const { adapter: inner, fake } = adapterWith();
  const lazy = {
    loadAndScan: async (target: string, admit: NavigationAdmission) => { clock.advance(2); return inner.loadAndScan(target, admit); },
    scan: () => inner.scan(),
    clickAndWait: (target: Parameters<typeof inner.clickAndWait>[0], admit: NavigationAdmission) => inner.clickAndWait(target, admit),
  };
  const gate = boundGate(lazy, clock, { fireAt: 1000 }).gate;
  expect(await gate.load(course(url), "fire", until(1001))).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(fake().calls).not.toContain("Page.navigate");
  expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
});

test("R3 (LB-40b), neu nach OR-GP18 §2.2 c (LB-40c-A-N5): fristgerecht gestartete Navigation liefert nach der Feuerfrist → gestartet und gebucht, Ergebnis verworfen", async () => {
  const clock = new JumpClock(1000, 0);
  const sent: number[] = [];
  const { adapter } = adapterWith((fake) => {
    fake.behave["Page.navigate"] = (params, self) => { sent.push(clock.time); clock.advance(5); return self.standard("Page.navigate", params); };
  });
  const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
  const result = await gate.load(course(url), "fire", until(1001));
  expect(sent).toEqual([1000]);
  // Früher: angenommen. Jetzt: Annahme gegen die Uhr, nach der Frist nie Erfolg (still und weiter, gezählt).
  expect(result).toEqual({ ok: false, error: { code: "timeout", details: "deadline" } });
  expect(gate.stats.loads).toBe(1);
});

test("R3 (LB-40b) bleibt für Vorbereitungs-Loads: vor Z.start gestartet, Seite kommt in Z an → angenommen (Z.start ist nur Startgrenze)", async () => {
  const clock = new JumpClock(990, 0);
  const sent: number[] = [];
  const { adapter } = adapterWith((fake) => {
    fake.behave["Page.navigate"] = (params, self) => { sent.push(clock.time); clock.advance(15); return self.standard("Page.navigate", params); };
  });
  const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
  const result = await gate.load(course(url), "prep", OPEN);
  expect(sent).toEqual([990]);
  expect(result.ok).toBe(true);
});

describe("LB-40d / LB-40e: Laden über Page.navigate", () => {
  test("Zulassung, Buchung und Absenden ohne Unterbrechung; eine Session je Tab; kein goto", async () => {
    const order: string[] = [];
    const { adapter, tabs } = adapterWith((fake) => {
      fake.behave["Page.navigate"] = (params, self) => { order.push("send"); return self.standard("Page.navigate", params); };
    });
    for (let round = 0; round < 2; round++) {
      const scanned = await adapter.loadAndScan(url, recordingAdmit(order));
      expect(scanned.ok && scanned.value.kind).toBe("GROUPS");
    }
    expect(order).toEqual(["admit", "start", "send", "microtask", "admit", "start", "send", "microtask"]);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.fake.calls.filter((call) => call === "Page.getFrameTree")).toHaveLength(1);
  });

  test.each([
    ["errorText", { frameId: "f", errorText: "net::ERR_CONNECTION_REFUSED" }, "Page.navigate: net::ERR_CONNECTION_REFUSED"],
    ["isDownload", { frameId: "f", isDownload: true }, "Page.navigate: download"],
    ["ohne loaderId", { frameId: "f" }, "Page.navigate: same-document"],
  ] as const)("Antwort %s → io (laut, gebucht)", async (_name, response, details) => {
    const { adapter } = adapterWith((fake) => { fake.behave["Page.navigate"] = () => response; });
    const gate = boundGate(adapter, new JumpClock(1000.5), { fireAt: 1000 }).gate;
    expect(await gate.load(course(url), "fire", OPEN)).toEqual({ ok: false, error: { code: "io", details } });
    expect(gate.stats).toMatchObject({ loads: 1, inWindow: 1 });
  });

  test("ohne CDP (Session nicht anlegbar) → not-started, laut, keine Zulassung, kein zweiter Ladeweg", async () => {
    const events: string[] = [];
    const { adapter } = adapterWith(undefined, { log: (event) => events.push(event) }, {
      transportFor: async () => { throw new Error("CDP nur in Chromium"); },
    });
    let asked = 0;
    const result = await adapter.loadAndScan(url, () => { asked += 1; return { ok: true, value: { start: () => undefined } }; });
    expect(result).toEqual({ ok: false, error: { code: "timeout", details: "not-started" } });
    expect(asked).toBe(0);
    expect(events).toEqual(["adapter.cdp-unavailable"]);
  });

  test("N1 F1: Page.navigate antwortet nie → nach dem Budget ungeklärter Start (gebucht); vor dem nächsten Laden neuer Tab", async () => {
    vi.useFakeTimers();
    const { adapter, tabs } = adapterWith((fake, index) => {
      if (index === 0) fake.behave["Page.navigate"] = () => new Promise(() => undefined);
    });
    const gate = boundGate(adapter, new JumpClock(1000.5), { fireAt: 1000 }).gate;
    let settled: Result<PageSnapshot> | null = null;
    void gate.load(course(url), "fire", OPEN).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 - 1);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toEqual(unclear);
    expect(gate.stats).toMatchObject({ loads: 1, inWindow: 1 });
    expect(adapter.state.poisoned).toBe(true);
    expect(adapter.lastOperation?.openResources()).toBe(0);
    vi.useRealTimers();
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
    expect(tabs[0]!.fake.closeCalls).toBe(1);
    expect(tabs[0]!.closed()).toBe(1);
    expect(tabs[0]!.fake.listenerCount).toBe(0);
  });

  test("N1 F1: Antwort kommt, Dokument lädt nie → timeout domcontentloaded nach dem Budget (gebucht), Tab vergiftet", async () => {
    vi.useFakeTimers();
    const { adapter } = adapterWith((fake) => { fake.autoLoad = false; });
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, fixtureAdmission).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
    expect(adapter.state.poisoned).toBe(true);
  });

  test("N1 F2: fremdes DOMContentLoaded erfüllt den Warter nicht; gelesen wird erst nach dem eigenen Dokument", async () => {
    const { adapter, fake } = adapterWith((tab) => { tab.autoLoad = false; });
    const pending = adapter.loadAndScan(url, fixtureAdmission);
    for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    fake().loaded("fremd");
    fake().emit("Page.lifecycleEvent", { frameId: "f", loaderId: fake().loaderId, name: "load" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(evaluations(fake())).toBe(0);
    fake().loaded();
    const scanned = await pending;
    expect(scanned.ok && scanned.value.kind).toBe("GROUPS");
    expect(evaluations(fake())).toBe(1);
  });

  test("N1 F3: send nach dem Absenden abgelehnt → ungeklärter Start, gebucht; nächster Load auf neuem Tab", async () => {
    const { adapter, tabs } = adapterWith((fake, index) => {
      if (index === 0) fake.behave["Page.navigate"] = () => { throw new Error("Protocol error (Page.navigate): Session closed"); };
    });
    const clock = new JumpClock(1000.5);
    const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
    expect(await gate.load(course(url), "fire", OPEN)).toEqual(unclear);
    expect(gate.stats.loads).toBe(1);
    clock.time = 1001;
    expect((await gate.load(course(url), "fire", OPEN)).ok).toBe(true);
    expect(tabs).toHaveLength(2);
    expect(adapter.state.replacements).toBe(1);
  });

  test("N1 F3: Session vor dem Versand geschlossen → vor der Zulassung neu angelegt; keine Buchung für die tote Session", async () => {
    const sessions: FakeCdp[] = [];
    const { page } = fakePage();
    const adapter = new PlaywrightPageAdapter(page, undefined, "fake", {
      transportFor: async () => {
        const next = new FakeCdp();
        sessions.push(next);
        return next.transport();
      },
    });
    const clock = new JumpClock(1000.5);
    const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
    expect((await gate.load(course(url), "fire", OPEN)).ok).toBe(true);
    sessions[0]!.emit("Inspector.detached", {});
    clock.time = 1001;
    expect((await gate.load(course(url), "fire", OPEN)).ok).toBe(true);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
    expect(sessions[0]!.closeCalls).toBe(1);
    expect(gate.stats.loads).toBe(2);
  });

  test("N1 F3: Absturz nach dem Absenden bleibt crashed (Ersatz-Tab über das Gate)", async () => {
    const tabs = fakeTabs();
    tabs.tabs[0]!.fake.behave["Page.navigate"] = () => { tabs.tabs[0]!.crash(); throw new Error("Target crashed"); };
    const adapter = new PlaywrightPageAdapter(tabs.first, undefined, "fake", tabs.options);
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed" } });
  });

  test("N3 R2: werfender Logger → ungeklärter Start bleibt Halt, Feuer-Schleife lädt nicht erneut", async () => {
    let sends = 0;
    const { adapter } = adapterWith((fake) => {
      fake.behave["Page.navigate"] = () => { sends += 1; throw new Error("Protocol error (Page.navigate): Session closed"); };
    }, { log: () => { throw new Error("Logger kaputt"); } });
    const clock = new JumpClock(1000);
    const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
    const report = await runFireLoop({ target: course(url), groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
    expect(report.result).toEqual({ kind: "UNCLEAR_START" });
    expect(sends).toBe(1);
    expect(gate.stats.loads).toBe(1);
  });

  test("GP16 R2: Ablehnung mit werfendem toString → unclear-start (Formatierung ausnahmefrei)", async () => {
    const evil = { toString() { throw new Error("toString kaputt"); } };
    const { adapter } = adapterWith((fake) => { fake.behave["Page.navigate"] = () => Promise.reject(evil); }, { log: () => undefined });
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual(unclear);
  });

  test.each([
    ["vor dem Lesen (nach DOMContentLoaded)", "before"],
    ["während des Lesens (anderer Loader)", "during"],
    ["Kontext beim Lesen zerstört (GP16 R3)", "context"],
  ] as const)("N3 R3: Dokumentwechsel %s → io/document-changed (gebucht), kein Snapshot aus fremdem Dokument", async (_name, when) => {
    const { adapter, fake } = adapterWith((tab) => {
      tab.autoLoad = false;
      tab.behave["Runtime.evaluate"] = (params, self) => {
        if (when === "during") self.commit(url);
        if (when === "context") {
          for (const id of [...self.worlds.keys()]) {
            self.worlds.delete(id);
            self.emit("Runtime.executionContextDestroyed", { executionContextId: id });
          }
          throw new Error("Execution context was destroyed");
        }
        return self.evaluate(params);
      };
    });
    const gate = boundGate(adapter, new JumpClock(1000.5), { fireAt: 1000 }).gate;
    const pending = gate.load(course(url), "fire", OPEN);
    for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    fake().loaded();
    if (when === "before") fake().commit(url);
    expect(await pending).toEqual({ ok: false, error: { code: "io", details: "document-changed" } });
    expect(gate.stats.loads).toBe(1);
    expect(adapter.state.poisoned).toBe(false);
  });

  test("N3 R3: eigener Loader bleibt aktiv (frameNavigated des eigenen Dokuments, Kind-Frame) → Snapshot", async () => {
    const { adapter, fake } = adapterWith((tab) => { tab.autoLoad = false; });
    const pending = adapter.loadAndScan(url, fixtureAdmission);
    for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    fake().emit("Page.frameNavigated", { frame: { id: "f", loaderId: fake().loaderId, url } });
    fake().emit("Page.frameNavigated", { frame: { id: "kind", parentId: "f", loaderId: "iframe", url: "y" } });
    fake().loaded();
    const scanned = await pending;
    expect(scanned.ok && scanned.value.kind).toBe("GROUPS");
  });

  test("GP16 G1: Lesen hängt nach DOMContentLoaded → timeout/scan nach dem Budget, gebucht, Tab ersetzt, spätes Ergebnis ignoriert", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const { adapter, tabs } = adapterWith((tab, index) => {
      if (index === 0) {
        tab.behave["Runtime.evaluate"] = (params, self) => new Promise((resolve) => { release = () => resolve(self.evaluate(params)); });
      }
    });
    const gate = boundGate(adapter, new JumpClock(1000.5), { fireAt: 1000 }).gate;
    let settled: Result<PageSnapshot> | null = null;
    void gate.load(course(url), "fire", OPEN).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "scan" } });
    expect(gate.stats.loads).toBe(1);
    release?.();
    await vi.advanceTimersByTimeAsync(1);
    expect(adapter.state.poisoned).toBe(true);
    vi.useRealTimers();
    const next = await adapter.loadAndScan(url, fixtureAdmission);
    expect(next.ok && next.value.kind === "GROUPS" && next.value.snapshotId).toBe(1);
    expect(tabs).toHaveLength(2);
  });
});

describe("scan() und Klick im bestätigten Dokument", () => {
  test("scan() auf demselben Dokument behält die Snapshot-Kennung (Token in derselben isolierten Welt)", async () => {
    const { adapter, fake } = adapterWith();
    const first = await adapter.loadAndScan(url, fixtureAdmission);
    const again = await adapter.scan();
    if (!first.ok || !again.ok || first.value.kind !== "GROUPS" || again.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    expect(again.value.snapshotId).toBe(first.value.snapshotId);
    expect(fake().calls.filter((call) => call === "Page.createIsolatedWorld")).toHaveLength(1);
  });

  test("scan() während einer Selbst-Navigation → navigation-in-progress, Tab bleibt", async () => {
    const { adapter } = adapterWith((tab) => {
      tab.behave["Runtime.evaluate"] = (params, self) => {
        if (evaluations(self) === 2) self.commit(url);
        return self.evaluate(params);
      };
    });
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect(await adapter.scan()).toEqual({ ok: false, error: { code: "io", details: "navigation-in-progress" } });
    expect(adapter.state.poisoned).toBe(false);
  });

  test("Klick: Dokument seit dem Lesen gewechselt → stale-snapshot vor der Zulassung, kein Klick", async () => {
    const { adapter, fake } = adapterWith();
    const scanned = await adapter.loadAndScan(url, fixtureAdmission);
    if (!scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    fake().commit(url);
    fake().loaded();
    let asked = 0;
    const result = await adapter.clickAndWait({ snapshotId: scanned.value.snapshotId, lv: "9001", action: "register" }, () => {
      asked += 1;
      return { ok: true, value: { start: () => undefined } };
    });
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "stale-snapshot" } });
    expect(asked).toBe(0);
    expect(fake().clicks).toBe(0);
  });

  test("Klick: Klickskript gesendet, Antwort bleibt aus → nach dem Budget unklarer Ausgang (gebucht), Tab vergiftet", async () => {
    vi.useFakeTimers();
    const { adapter } = adapterWith((tab) => {
      tab.behave["Runtime.evaluate"] = (params, self) => (evaluations(self) > 1 ? new Promise(() => undefined) : self.evaluate(params));
    });
    const scanned = await adapter.loadAndScan(url, fixtureAdmission);
    if (!scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    let booked = 0;
    let settled: Result<PageSnapshot> | null = null;
    void adapter.clickAndWait({ snapshotId: scanned.value.snapshotId, lv: "9001", action: "register" }, () => ({ ok: true, value: { start: () => { booked += 1; } } }))
      .then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "click-budget" } });
    expect(booked).toBe(1);
    expect(adapter.state.poisoned).toBe(true);
  });
});

describe("PR-32 Hinweise A (LB-40e-MERGE)", () => {
  test("A-G1: Klick ausgelöst, kein Folgedokument → timeout/click-budget im Budget, gebucht, Tab ersetzt", async () => {
    vi.useFakeTimers();
    const { adapter, tabs } = adapterWith((tab, index) => { if (index === 0) tab.navigateOnClick = false; });
    const scanned = await adapter.loadAndScan(url, fixtureAdmission);
    if (!scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    let booked = 0;
    let settled: Result<PageSnapshot> | null = null;
    void adapter.clickAndWait({ snapshotId: scanned.value.snapshotId, lv: "9001", action: "register" }, () => ({ ok: true, value: { start: () => { booked += 1; } } }))
      .then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 - 1);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "click-budget" } });
    expect(booked).toBe(1);
    expect(tabs[0]!.fake.clicks).toBe(1);
    expect(adapter.state.poisoned).toBe(true);
    expect(adapter.lastOperation?.openResources()).toBe(0);
    // A-G2: auch nach dem Abbruch keine Tab-Hooks (Warten auf das Folgedokument wurde abgemeldet).
    expect(adapter.openTabHooks).toBe(0);
    vi.useRealTimers();
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect(adapter.state).toEqual({ poisoned: false, replacements: 1 });
    expect(tabs).toHaveLength(2);
  });

  test("A-G2: nach jedem Vorgang (Laden, scan, Klick, Abbruch) sind keine Tab-Hooks mehr angemeldet", async () => {
    const { adapter } = adapterWith();
    const loaded = await adapter.loadAndScan(url, fixtureAdmission);
    expect(adapter.openTabHooks).toBe(0);
    if (!loaded.ok || loaded.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    expect((await adapter.scan()).ok).toBe(true);
    expect(adapter.openTabHooks).toBe(0);
    for (let keepalive = 0; keepalive < 5; keepalive++) expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect(adapter.openTabHooks).toBe(0);
    const again = await adapter.scan();
    if (!again.ok || again.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    expect((await adapter.clickAndWait({ snapshotId: again.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission)).ok).toBe(true);
    expect(adapter.openTabHooks).toBe(0);
    expect(await adapter.loadAndScan(url, () => ({ ok: false, error: { code: "timeout", details: "late-start" } }))).toMatchObject({ ok: false });
    expect(adapter.openTabHooks).toBe(0);
  });

  test("A-G3: CDP-Session erst nach dem Budget geliefert → not-started, danach sofort geschlossen", async () => {
    vi.useFakeTimers();
    const fake = new FakeCdp();
    const { page } = fakePage();
    const adapter = new PlaywrightPageAdapter(page, undefined, "fake", {
      transportFor: () => new Promise((resolve) => { setTimeout(() => resolve(fake.transport()), engineConfig.navTimeout * 1000 + 500); }),
    });
    let asked = 0;
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, () => { asked += 1; return { ok: true, value: { start: () => undefined } }; }).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "not-started" } });
    expect(asked).toBe(0);
    expect(fake.closeCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(fake.closeCalls).toBe(1);
    expect(fake.calls).not.toContain("Page.navigate");
    vi.useRealTimers();
  });

  test("A-G4: scan() auf frisch ersetztem Tab (about:blank) → kein Dokument, nicht LOGGED_OUT; nach eigenem Laden wieder normal", async () => {
    vi.useFakeTimers();
    const { adapter } = adapterWith((tab, index) => {
      if (index === 0) tab.autoLoad = false;
      if (index === 1) tab.url = "about:blank";
    });
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, fixtureAdmission).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
    vi.useRealTimers();
    expect(await adapter.scan()).toEqual({ ok: false, error: { code: "invalid-state", details: "no-document" } });
    expect(adapter.state).toEqual({ poisoned: false, replacements: 1 });
    // Eine abgelehnte Zulassung lädt nichts: weiter kein Dokument.
    await adapter.loadAndScan(url, () => ({ ok: false, error: { code: "timeout", details: "late-start" } }));
    expect(await adapter.scan()).toEqual({ ok: false, error: { code: "invalid-state", details: "no-document" } });
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect((await adapter.scan()).ok).toBe(true);
  });

  test("A-G5: Selbst-Navigation vor der Antwort auf Page.navigate → sofort document-changed (nicht erst nach dem Budget), gebucht, Tab bleibt (Selbst-Navigation)", async () => {
    vi.useFakeTimers();
    let booked = 0;
    const { adapter } = adapterWith((tab, index) => {
      if (index !== 0) return;
      tab.behave["Page.navigate"] = (params, self) => {
        // Die alte Seite navigiert selbst weiter, bevor die Antwort kommt; das eigene Dokument lädt nie.
        self.commit(`${url}#selbst`);
        self.autoLoad = false;
        const own = self.standard("Page.navigate", params) as { loaderId: string };
        self.loaderId = "fremd";
        self.emit("Page.frameNavigated", { frame: { id: "f", loaderId: "fremd", url } });
        return own;
      };
    });
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { booked += 1; } } })).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(5);
    expect(settled).toEqual({ ok: false, error: { code: "io", details: "document-changed" } });
    expect(booked).toBe(1);
    // Wie der Dokumentwechsel nach der Antwort (OR-40d §1.4): Selbst-Navigation ist kein Defekt des Tabs.
    expect(adapter.state.poisoned).toBe(false);
    expect(adapter.lastOperation?.openResources()).toBe(0);
    vi.useRealTimers();
  });
});

describe("OR-FS §3.2 (LB-40c-A-N4-FS): Aufrufer-Frist im Ladevorgang", () => {
  test("Frist 2 s, Dokument lädt nie → timeout/domcontentloaded nach 2 s (nicht nach navTimeout), gebucht, Tab ersetzt", async () => {
    vi.useFakeTimers();
    const { adapter, tabs } = adapterWith((tab, index) => { if (index === 0) tab.autoLoad = false; });
    let booked = 0;
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { booked += 1; } } }), { budgetMs: 2000, reason: "caller" }).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
    expect(booked).toBe(1);
    expect(adapter.state.poisoned).toBe(true);
    expect(adapter.lastOperation?.openResources()).toBe(0);
    vi.useRealTimers();
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect(tabs).toHaveLength(2);
  });

  test("Frist größer als navTimeout verlängert das Budget nicht", async () => {
    vi.useFakeTimers();
    const { adapter } = adapterWith((tab) => { tab.autoLoad = false; });
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, fixtureAdmission, { budgetMs: engineConfig.navTimeout * 1000 * 10, reason: "caller" }).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
    vi.useRealTimers();
  });
});

describe("LB-40c-A-N8 F4: Klickfrist im Renderer", () => {
  const target = { snapshotId: 1, lv: "9001", action: "register" } as const;

  test("nach rechtzeitiger Zulassung im Renderer verspätet: kein DOM-Klick und keine Buchung", async () => {
    const clock = new JumpClock(1000, 0);
    let atDispatch = 0;
    const { adapter, fake } = adapterWith((cdp) => {
      cdp.nowMs = () => 10 + (clock.time - 1000) * 1000;
      cdp.behave["Runtime.evaluate"] = (params, self) => {
        if (String(params.expression).includes(".click(document,")) {
          atDispatch = clock.now();
          clock.advance(2);
        }
        return self.evaluate(params);
      };
    });
    const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
    expect((await gate.load(course(url), "fire", OPEN)).ok).toBe(true);
    const result = await gate.submit(target, 0, until(1001), OPEN);
    expect(atDispatch).toBe(1000);
    expect(fake().clicks).toBe(0);
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "late-start" } });
    expect(gate.stats).toMatchObject({ loads: 1, submits: 0, inWindow: 1 });
    expect(adapter.openTabHooks).toBe(0);
  });

  test("Antwort nach alter Frist ab Kommando, aber innerhalb navTimeout ab DOM-Klick", async () => {
    vi.useFakeTimers();
    const clock = new JumpClock(1000, 0);
    const { adapter, fake } = adapterWith((cdp) => {
      cdp.nowMs = () => 500 + (clock.time - 1000) * 1000;
      cdp.navigateOnClick = false;
      cdp.behave["Runtime.evaluate"] = (params, self) => {
        if (!String(params.expression).includes(".click(document,")) return self.evaluate(params);
        return new Promise((resolve) => {
          setTimeout(() => {
            clock.advance(10);
            const result = self.evaluate(params);
            setTimeout(() => {
              clock.advance(engineConfig.navTimeout - 5);
              resolve(result);
              setTimeout(() => {
                // LB-40e-N1 R3: Klickantwort = Dokument des Klick-POST (wie Chromium).
                const loader = self.commit(url, "POST");
                self.dom = groupsDocument({ prefix: "LVDEL", label: "abmelden" });
                self.loaded(loader);
              }, 0);
            }, (engineConfig.navTimeout - 5) * 1000);
          }, 10_000);
        });
      };
    });
    const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
    const pending = runFireLoop({ target: course(url), groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
    await vi.advanceTimersByTimeAsync((engineConfig.navTimeout + 6) * 1000);
    const report = await pending;
    expect(fake().clicks).toBe(1);
    expect(report.result).toMatchObject({ kind: "REGISTERED" });
    expect(gate.stats.submits).toBe(1);
    expect(adapter.openTabHooks).toBe(0);
  });
});

describe("LB-40e-N1 R1: vergifteter Tab sofort entsorgt (OR-GP18 Zeile 2)", () => {
  /** Ein Load, der nach dem Absenden am Budget abbricht (Dokument lädt nie) → Tab vergiftet. */
  const poisonedLoad = async (extra: Partial<PlaywrightAdapterOptions> = {}, logger?: Logger, closeNever = false) => {
    vi.useFakeTimers();
    const { adapter, tabs } = adapterWith((fake, index) => { if (index === 0) fake.autoLoad = false; }, logger, extra);
    if (closeNever) (tabs[0]!.page as unknown as { close: () => Promise<void> }).close = () => new Promise(() => undefined);
    const pending = adapter.loadAndScan(url, fixtureAdmission);
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(await pending).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
    return { adapter, tabs };
  };
  afterEach(() => { vi.useRealTimers(); });

  test("nach dem Ergebnis sofort geschlossen (Seite und CDP-Session), ohne Folgeaufruf; Ersatz erst beim nächsten Aufruf", async () => {
    const { adapter, tabs } = await poisonedLoad();
    await vi.advanceTimersByTimeAsync(0);
    expect(tabs[0]!.closed()).toBe(1);
    expect(tabs[0]!.fake.closeCalls).toBe(1);
    expect(tabs[0]!.fake.listenerCount).toBe(0);
    expect(tabs).toHaveLength(1);
    expect(adapter.state).toEqual({ poisoned: true, replacements: 0 });
    vi.useRealTimers();
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    expect(tabs).toHaveLength(2);
    // Nicht doppelt geschlossen.
    expect(tabs[0]!.closed()).toBe(1);
    expect(adapter.state).toEqual({ poisoned: false, replacements: 1 });
  });

  test("Schließen nicht bestätigt (hängt) → nach der eigenen Zeitgrenze laut: tab.close-unconfirmed an Protokoll und Kontextbesitzer", async () => {
    const events: string[] = [];
    const reported: string[] = [];
    await poisonedLoad({ onCloseUnconfirmed: (_page, reason) => reported.push(reason) }, { log: (event) => events.push(event) }, true);
    expect(events).not.toContain("tab.close-unconfirmed");
    await vi.advanceTimersByTimeAsync(5_000 + 1);
    expect(events).toContain("tab.close-unconfirmed");
    expect(reported).toEqual(["poisoned"]);
  });

  test("Ersatz-Tab kommt erst nach dem Vorgang (Budget) → schließt sich selbst, kein Leck", async () => {
    vi.useFakeTimers();
    const first = fakePage();
    const late = fakePage();
    const cdp = new FakeCdp();
    cdp.autoLoad = false;
    let deliver!: () => void;
    const lateTab = new Promise<void>((resolve) => { deliver = resolve; });
    const adapter = new PlaywrightPageAdapter(first.page, undefined, "fake", {
      transportFor: async () => cdp.transport(),
      budgetMs: 1_000,
      replaceTab: async () => { await lateTab; return late.page; },
    });
    const poisoning = adapter.loadAndScan(url, fixtureAdmission);
    await vi.advanceTimersByTimeAsync(1_001);
    expect((await poisoning).ok).toBe(false);
    expect(adapter.state.poisoned).toBe(true);
    const second = adapter.loadAndScan(url, fixtureAdmission);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await second).toEqual({ ok: false, error: { code: "timeout", details: "not-started" } });
    expect(late.closed()).toBe(0);
    deliver();
    await vi.advanceTimersByTimeAsync(0);
    expect(late.closed()).toBe(1);
  });
});

describe("LB-40e-N1 R3: Klickantwort nur aus der POST-Navigation des Klicks (OR-GP18, OR-POST)", () => {
  test("konkurrierende Navigation ohne POST-Zuordnung lädt nach dem Klick → click-outcome-unknown, kein zweiter Klick", async () => {
    const tabs = fakeTabs();
    const tab = tabs.tabs[0]!;
    tab.fake.navigateOnClick = false;
    tab.fake.behave["Runtime.evaluate"] = (params, fake) => {
      const before = fake.clicks;
      const value = fake.evaluate(params);
      if (fake.clicks > before) {
        // Fremdes Dokument (z. B. Selbst-Navigation, GET) zuerst; die POST-Antwort käme danach.
        setTimeout(() => {
          fake.loaded(fake.commit(url, "GET"));
          setTimeout(() => fake.loaded(fake.commit(url, "POST")), 0);
        }, 0);
      }
      return value;
    };
    const events: string[] = [];
    const clock = new JumpClock(1000);
    const adapter = new PlaywrightPageAdapter(tabs.first, { log: (event) => events.push(event) }, "fake", tabs.options);
    const gate = boundGate(adapter, clock, { fireAt: 1000 }).gate;
    const report = await runFireLoop({ target: course(url), groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
    expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
    expect(gate.stats.submits).toBe(1);
    expect(tab.fake.clicks).toBe(1);
    expect(events).toContain("adapter.operation-aborted");
  });

  test("direkt am Adapter: fremdes Dokument → io/click-foreign-document; Dokument des Klick-POST → angenommen", async () => {
    for (const method of ["GET", "POST"] as const) {
      const { adapter, fake } = adapterWith((cdp) => { cdp.postOnClick = method === "POST"; });
      const loaded = await adapter.loadAndScan(url, fixtureAdmission);
      expect(loaded.ok && loaded.value.kind).toBe("GROUPS");
      const snapshot = loaded.ok && loaded.value.kind === "GROUPS" ? loaded.value : null;
      const clicked = await adapter.clickAndWait({ snapshotId: snapshot!.snapshotId, lv: "9001", action: "register" }, fixtureAdmission);
      expect(fake().clicks).toBe(1);
      if (method === "GET") expect(clicked).toEqual({ ok: false, error: { code: "io", details: "click-foreign-document" } });
      else expect(clicked.ok).toBe(true);
    }
  });
});

describe("LB-INT11 (PR-47 H2): abgelehntes Schließen meldet laut", () => {
  test("page.close() lehnt ab → tab.close-unconfirmed an Protokoll und Kontextbesitzer, mit Grund", async () => {
    vi.useFakeTimers();
    try {
      const events: { event: string; fields: unknown }[] = [];
      const reported: string[] = [];
      const { adapter, tabs } = adapterWith((fake, index) => { if (index === 0) fake.autoLoad = false; },
        { log: (event, fields) => events.push({ event, fields }) }, { onCloseUnconfirmed: (_page, reason) => reported.push(reason) });
      (tabs[0]!.page as unknown as { close: () => Promise<void> }).close = () => Promise.reject(new Error("close abgelehnt"));
      const pending = adapter.loadAndScan(url, fixtureAdmission);
      await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
      await pending;
      await vi.advanceTimersByTimeAsync(0);
      expect(events.find((entry) => entry.event === "tab.close-unconfirmed")?.fields).toMatchObject({ reason: "poisoned", detail: expect.stringContaining("close abgelehnt") });
      expect(reported).toEqual(["poisoned"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
