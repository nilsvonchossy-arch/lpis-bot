import { describe, expect, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import {
  debuggerTransport, ElectronPageAdapter, hiddenJobWindows, jobWebPreferences, type JobWindow,
} from "../../src/adapters/electron-page-adapter.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { OPEN_LIMIT } from "../gemeinsam/frist.js";
import { deadlineAt, type ClickTiming } from "../../src/core/ports.js";
import { courseUrl as url, FakeCdp } from "../gemeinsam/fake-cdp.js";
import { electronFakeTabs, fakeContents } from "../gemeinsam/fake-electron.js";

/** UI-3-H1: Electron-spezifische Teile (Transport über webContents.debugger, Fenster, Absturz, Dialoge). */
describe("debuggerTransport (OR-40d §1.6)", () => {
  test("attach einmal, sendCommand durchgereicht, Ereignisse je Methode gefiltert, Abmeldung ohne Rest", async () => {
    const { contents, dbg, fake } = fakeContents(undefined, { loaded: true });
    const transport = debuggerTransport(contents);
    expect(dbg.attachCalls).toBe(1);
    debuggerTransport(contents);
    expect(dbg.attachCalls).toBe(1);
    expect(await transport.send("Page.getFrameTree")).toMatchObject({ frameTree: { frame: { id: "f" } } });
    const seen: string[] = [];
    const off = transport.on("Page.lifecycleEvent", (params) => seen.push((params as { name: string }).name));
    fake.emit("Page.frameNavigated", { frame: { id: "f" } });
    fake.emit("Page.lifecycleEvent", { name: "DOMContentLoaded" });
    expect(seen).toEqual(["DOMContentLoaded"]);
    off();
    expect(dbg.listenerCount).toBe(0);
  });

  test("detach des Debuggers → Pseudo-Ereignis close; close() detacht nur, wenn noch verbunden", async () => {
    const { contents, dbg, destroy } = fakeContents(undefined, { loaded: true });
    const transport = debuggerTransport(contents);
    let closed = 0;
    transport.on("close", () => { closed += 1; });
    await transport.close();
    expect(dbg.detachCalls).toBe(1);
    expect(closed).toBe(1);
    await transport.close();
    expect(dbg.detachCalls).toBe(1);
    destroy();
    await expect(transport.close()).resolves.toBeUndefined();
  });
});

describe("LB-ESPEC3: frisches Auftragsfenster ohne Dokument", () => {
  // Echtes Electron beantwortet CDP-Befehle eines WebContents ohne geladenes Dokument nicht (CI 47709596878, Helfer-Lauf 1:
  // jeder Vorgang endete nach seinem vollen Budget, ohne dass eine Anfrage das Netz erreichte). Der Fake wartet ebenso.
  test("ohne Dokument: der Adapter lädt about:blank vor dem CDP-Aufbau und navigiert dann genau einmal", async () => {
    const tabs = electronFakeTabs();
    const entry = tabs.entries[0]!;
    expect(entry.contents.getURL()).toBe("");
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    const loaded = await adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
    expect(loaded.ok).toBe(true);
    expect(entry.loads).toEqual(["about:blank"]);
    expect(entry.dbg.pendingCommands).toBe(0);
    expect(entry.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
    // Zweiter Load: Tab hat ein Dokument, kein erneutes about:blank.
    expect((await adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
    expect(entry.loads).toEqual(["about:blank"]);
  });

  test("scan() vor dem ersten eigenen Load liest nicht das lokale about:blank: kein Dokument, nie LOGGED_OUT", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    expect(await adapter.scan(OPEN_LIMIT)).toEqual({ ok: false, error: { code: "invalid-state", details: "no-document" } });
    expect(tabs.entries[0]!.loads).toEqual(["about:blank"]);
    expect((await adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
  });

  test("Absturz ohne Ersatz bleibt laut (crashed), kein zweites Fenster", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
    tabs.entries[0]!.dbg.detach();
    tabs.entries[0]!.crash("oom");
    expect(await adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).toEqual({ ok: false, error: { code: "crashed" } });
    expect(tabs.entries).toHaveLength(1);
  });

  test("PR-67 B-1: vergifteter Tab wird ersetzt; der Ersatz-Tab bekommt about:blank vor dem CDP-Aufbau", async () => {
    // Erster Tab: Page.navigate antwortet nie → Budget läuft nach dem Absenden ab → Tab vergiftet (Phase „sent“).
    const tabs = electronFakeTabs((fake, index) => {
      if (index === 0) fake.behave["Page.navigate"] = () => new Promise(() => undefined);
    });
    const events: string[] = [];
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event) => events.push(event) }, "fake",
      { budgetMs: 50 });
    const first = await adapter.loadAndScan(url, fixtureAdmission);
    expect(first.ok).toBe(false);
    expect(adapter.state.poisoned).toBe(true);
    expect(tabs.entries[0]!.loads).toEqual(["about:blank"]);
    // Nächster Vorgang: neues Fenster (frisch, ohne Dokument) → about:blank, dann eigene Navigation.
    const again = await adapter.loadAndScan(url, fixtureAdmission);
    expect(again.ok).toBe(true);
    expect(events).toContain("adapter.tab-replaced");
    expect(tabs.entries).toHaveLength(2);
    expect(tabs.entries[1]!.loads).toEqual(["about:blank"]);
    expect(tabs.entries[1]!.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
  });
});

describe("ElectronPageAdapter", () => {
  test("Debugger von außen getrennt (DevTools, Absturz des Hosts) → vor der nächsten Zulassung neu verbunden, nichts gebucht", async () => {
    const tabs = electronFakeTabs();
    const events: string[] = [];
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event) => events.push(event) }, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    const entry = tabs.entries[0]!;
    entry.dbg.detach();
    entry.fake.closed = false;
    let started = 0;
    const again = await adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { started += 1; } } }));
    expect(again.ok).toBe(true);
    expect(started).toBe(1);
    expect(entry.dbg.attachCalls).toBe(2);
    expect(events).toContain("adapter.cdp-closed");
    expect(tabs.entries).toHaveLength(1);
  });

  test("render-process-gone → crashed (laut), kein Laden mehr auf diesem Tab", async () => {
    const tabs = electronFakeTabs();
    const events: string[] = [];
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event) => events.push(event) }, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    tabs.entries[0]!.crash("oom");
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed" } });
    expect(tabs.entries[0]!.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
    expect(events).toContain("adapter.render-process-gone");
  });

  test("Dialoge werden nur abgelehnt (accept: false), Text in der Timeline", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    const fake = tabs.entries[0]!.fake;
    const handled: unknown[] = [];
    fake.behave["Page.handleJavaScriptDialog"] = (params) => { handled.push(params); return {}; };
    fake.emit("Page.javascriptDialogOpening", { message: "Demo-Frage", type: "confirm" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handled).toEqual([{ accept: false }]);
    expect(adapter.dialogs).toEqual(["Demo-Frage"]);
  });

  test("Modus live: synthetische Signatur wird nicht geklickt (E-013, L1)", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "live");
    const loaded = await adapter.loadAndScan(url, fixtureAdmission);
    if (!loaded.ok || loaded.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    const clicked = await adapter.clickAndWait({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission);
    expect(clicked).toEqual({ ok: false, error: { code: "invalid-state", details: "synthetic-signature" } });
    expect(tabs.entries[0]!.fake.clicks).toBe(0);
  });
});

describe("hiddenJobWindows (OR-SHELL §1)", () => {
  test("verstecktes Fenster je Auftrag in persist:wu mit sandbox, contextIsolation, ohne nodeIntegration und Drosselung", async () => {
    const created: unknown[] = [];
    const windows: (JobWindow & { destroyed: boolean })[] = [];
    const { first, tabs } = hiddenJobWindows((options) => {
      created.push(options);
      const window = { webContents: fakeContents(new FakeCdp()).contents, destroyed: false, destroy() { this.destroyed = true; }, isDestroyed() { return this.destroyed; } };
      windows.push(window);
      return window;
    });
    expect(created).toEqual([{ show: false, webPreferences: jobWebPreferences }]);
    expect(jobWebPreferences).toEqual({ partition: "persist:wu", sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false });
    const second = await tabs.replace(first);
    expect(second).not.toBe(first);
    await tabs.close(first);
    expect(windows.map((window) => window.destroyed)).toEqual([true, false]);
    await tabs.close(first);
  });
});

describe("UI-3-H1-N1/N2: Klick-Erlaubnis (OR-POST §2, D-197, D-198)", () => {
  async function loaded(mode: "live" | "fake" = "fake", order?: string[]) {
    const tabs = electronFakeTabs();
    const permitter = tabs.permitter;
    const permit = permitter.permitSubmit.bind(permitter);
    permitter.permitSubmit = (id, until) => { order?.push("permit"); return permit(id, until); };
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, permitter.permission, undefined, mode);
    const fresh = async () => {
      const result = await adapter.loadAndScan(url, fixtureAdmission);
      if (!result.ok || result.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
      return result.value;
    };
    return { adapter, tabs, permitter, fresh, snapshot: await fresh() };
  }
  const click = (snapshotId: number, lv = "9001") => ({ snapshotId, lv, action: "register" as const });

  test("genau ein Aufruf je Klick: admit → permit → Klick → start; untilMonoMs = Feuerfrist (monoton, kein Date.now); 1 POST", async () => {
    const order: string[] = [];
    const { adapter, tabs, permitter, snapshot } = await loaded("fake", order);
    const fake = tabs.entries[0]!.fake;
    const evaluate = fake.evaluate.bind(fake);
    fake.evaluate = (params) => { const before = fake.clicks; const value = evaluate(params); if (fake.clicks > before) order.push("click"); return value; };
    const wall = vi.spyOn(Date, "now");
    const clicked = await adapter.clickAndWait(click(snapshot.snapshotId), () => {
      order.push("admit");
      return { ok: true, value: { start: () => order.push("start") } };
    });
    expect(clicked.ok && clicked.value.kind).toBe("GROUPS");
    expect(order).toEqual(["admit", "permit", "click", "start"]);
    expect(permitter.calls).toEqual([{ webContentsId: tabs.entries[0]!.contents.id, untilMonoMs: permitter.deadline }]);
    expect(wall).not.toHaveBeenCalled();
    wall.mockRestore();
    expect({ posts: permitter.posts, blocked: permitter.blocked, revokes: permitter.revokes }).toEqual({ posts: 1, blocked: 0, revokes: [] });
  });

  test("LB-INT10 (D-198, LB-40c-A-N8): mit Klick-Zeitvertrag gilt die Erlaubnis bis min(Feuerfrist des Hosts, startBy des Gates)", async () => {
    const timing = (startBy: number): ClickTiming => ({
      startBy: deadlineAt(startBy, "fire-deadline"),
      now: () => 50,
      awaitingConfirmation: () => ({ budgetMs: 5_000, reason: "fire-deadline" }),
      clicked: () => ({ budgetMs: 30_000, reason: "click-outcome" }),
    });
    for (const [startBy, expected] of [[55, 55_000], [70, 60_000]] as const) {
      const { adapter, permitter, snapshot } = await loaded();
      const clicked = await adapter.clickAndWait(click(snapshot.snapshotId), fixtureAdmission, OPEN_LIMIT, timing(startBy));
      expect(clicked.ok).toBe(true);
      expect(permitter.calls.map((call) => call.untilMonoMs)).toEqual([expected]);
    }
  });

  test("ohne positiven click-guard oder bei abgelehnter Zulassung → keine Erlaubnis, kein Klick", async () => {
    const { adapter, tabs, permitter, snapshot } = await loaded();
    expect((await adapter.clickAndWait(click(snapshot.snapshotId + 7), fixtureAdmission)).ok).toBe(false);
    expect((await adapter.clickAndWait(click(snapshot.snapshotId, "4711"), fixtureAdmission)).ok).toBe(false);
    expect(await adapter.clickAndWait(click(snapshot.snapshotId), () => ({ ok: false, error: { code: "invalid-state", details: "session-brake" } })))
      .toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
    expect(permitter.calls).toHaveLength(0);
    expect(tabs.entries[0]!.fake.clicks).toBe(0);
  });

  test("zweiter Klick ohne neuen frisch geladenen Versuch → keine zweite Erlaubnis (L1)", async () => {
    const { adapter, permitter, snapshot } = await loaded();
    await adapter.clickAndWait(click(snapshot.snapshotId), fixtureAdmission);
    expect((await adapter.clickAndWait(click(snapshot.snapshotId), fixtureAdmission)).ok).toBe(false);
    expect(permitter.calls).toHaveLength(1);
    expect(permitter.posts).toBe(1);
  });

  test.each([
    ["busy (schon offen)", { ok: false, error: { code: "busy", details: "permit-open" } }],
    ["expired (Frist vorbei)", { ok: false, error: { code: "invalid-state", details: "expired" } }],
    ["Ausnahme", null],
  ] as const)("Ablehnung als Result: %s → kein Klick, nichts gebucht, laut submit-permit-refused", async (_name, answer) => {
    const { adapter, tabs, permitter, snapshot } = await loaded();
    permitter.permitSubmit = () => { if (answer === null) throw new Error("Filter weg"); return answer; };
    let started = 0;
    const result = await adapter.clickAndWait(click(snapshot.snapshotId), () => ({ ok: true, value: { start: () => { started += 1; } } }));
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "submit-permit-refused" } });
    expect(started).toBe(0);
    expect(tabs.entries[0]!.fake.clicks).toBe(0);
  });

  test("abgelehntes Klickskript (synthetische Signatur im Modus live) → revoke; im nächsten frischen Versuch neue Erlaubnis", async () => {
    const { adapter, tabs, permitter, fresh, snapshot } = await loaded("live");
    const id = tabs.entries[0]!.contents.id;
    expect(await adapter.clickAndWait(click(snapshot.snapshotId), fixtureAdmission))
      .toEqual({ ok: false, error: { code: "invalid-state", details: "synthetic-signature" } });
    expect(permitter.revokes).toEqual([id]);
    expect(permitter.isOpen(id)).toBe(false);
    const next = await fresh();
    await adapter.clickAndWait(click(next.snapshotId), fixtureAdmission);
    expect(permitter.calls).toHaveLength(2);
    expect(permitter.revokes).toEqual([id, id]);
    expect(permitter.posts + permitter.blocked).toBe(0);
  });

  test("unklarer Ausgang (Abbruch nach dem Senden des Klickskripts) → kein revoke (POST kann unterwegs sein)", async () => {
    const { adapter, tabs, permitter, snapshot } = await loaded();
    const fake = tabs.entries[0]!.fake;
    fake.behave["Runtime.evaluate"] = (params, self) => {
      const before = self.clicks;
      const value = self.evaluate(params);
      if (self.clicks > before) throw new Error("Verbindung weg");
      return value;
    };
    const result = await adapter.clickAndWait(click(snapshot.snapshotId), fixtureAdmission);
    expect(result.ok).toBe(false);
    expect(permitter.revokes).toEqual([]);
    expect(permitter.posts).toBe(1);
  });
});

describe("UI-3-H1-N3: Absturz und Austausch über onCrash (PR-32 B-G2, B-G3)", () => {
  test("B-G2: render-process-gone → abgestürztes verstecktes Fenster wird geschlossen, CDP abgemeldet, kein Ersatzfenster, kein Load", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    const entry = tabs.entries[0]!;
    entry.crash("oom");
    entry.crash("oom");
    await Promise.resolve();
    await Promise.resolve();
    expect(entry.closed).toBe(1);
    expect(entry.contents.isDestroyed()).toBe(true);
    expect(entry.dbg.listenerCount).toBe(0);
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed" } });
    expect(tabs.entries).toHaveLength(1);
    expect(entry.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
  });

  test("B-G2: Absturz mitten im Laden → crashed, Fenster geschlossen, kein Ersatz im selben Adapter", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    tabs.entries[0]!.fake.behave["Page.navigate"] = () => { tabs.entries[0]!.crash(); throw new Error("Target crashed"); };
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed" } });
    await Promise.resolve();
    expect(tabs.entries[0]!.closed).toBe(1);
    expect(tabs.entries).toHaveLength(1);
  });

  test("B-G3: ohne Ersatz (kein onCrash) erneut aufgerufen → laut adapter.crashed-not-replaced (einmal), details not-replaced, kein Load", async () => {
    const tabs = electronFakeTabs();
    const events: string[] = [];
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event) => events.push(event) }, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    tabs.entries[0]!.crash();
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed" } });
    expect(events).not.toContain("adapter.crashed-not-replaced");
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed", details: "not-replaced" } });
    expect(await adapter.scan()).toEqual({ ok: false, error: { code: "crashed", details: "not-replaced" } });
    expect(events.filter((event) => event === "adapter.crashed-not-replaced")).toHaveLength(1);
    expect(tabs.entries[0]!.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
  });
});

describe("LB-INT11 (R1, PR-47 H2): Entsorgen im Electron-Adapter", () => {
  test("Fenster schließen lehnt ab → laut tab.close-unconfirmed mit Grund, Adapter bleibt nutzbar", async () => {
    vi.useFakeTimers();
    try {
      const events: { event: string; fields: unknown }[] = [];
      const tabs = electronFakeTabs((fake, index) => { if (index === 0) fake.autoLoad = false; });
      tabs.tabs.close = () => Promise.reject(new Error("close abgelehnt"));
      const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event, fields) => events.push({ event, fields }) }, "fake");
      const pending = adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
      await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
      await pending;
      await vi.advanceTimersByTimeAsync(0);
      expect(events.find((entry) => entry.event === "tab.close-unconfirmed")?.fields).toMatchObject({ reason: "poisoned", detail: expect.stringContaining("close abgelehnt") });
      vi.useRealTimers();
      expect((await adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Schließen hängt → nach der eigenen Zeitgrenze laut (limit)", async () => {
    vi.useFakeTimers();
    try {
      const events: { event: string; fields: unknown }[] = [];
      const tabs = electronFakeTabs((fake, index) => { if (index === 0) fake.autoLoad = false; });
      tabs.tabs.close = () => new Promise(() => undefined);
      const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event, fields) => events.push({ event, fields }) }, "fake");
      const pending = adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
      await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
      await pending;
      expect(events.map((entry) => entry.event)).not.toContain("tab.close-unconfirmed");
      await vi.advanceTimersByTimeAsync(5_001);
      expect(events.find((entry) => entry.event === "tab.close-unconfirmed")?.fields).toMatchObject({ reason: "poisoned", detail: "limit" });
    } finally {
      vi.useRealTimers();
    }
  });
});
