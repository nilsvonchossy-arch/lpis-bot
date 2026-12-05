import { describe, expect, test } from "vitest";
import {
  debuggerTransport, ElectronPageAdapter, hiddenJobWindows, jobWebPreferences, type JobWindow,
} from "../../src/adapters/electron-page-adapter.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { courseUrl as url, FakeCdp } from "../gemeinsam/fake-cdp.js";
import { electronFakeTabs, fakeContents } from "../gemeinsam/fake-electron.js";

/** UI-3-H1: Electron-spezifische Teile (Transport über webContents.debugger, Fenster, Absturz, Dialoge). */
describe("debuggerTransport (OR-40d §1.6)", () => {
  test("attach einmal, sendCommand durchgereicht, Ereignisse je Methode gefiltert, Abmeldung ohne Rest", async () => {
    const { contents, dbg, fake } = fakeContents();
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
    const { contents, dbg, destroy } = fakeContents();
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

describe("ElectronPageAdapter", () => {
  test("Debugger von außen getrennt (DevTools, Absturz des Hosts) → vor der nächsten Zulassung neu verbunden, nichts gebucht", async () => {
    const tabs = electronFakeTabs();
    const events: string[] = [];
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, { log: (event) => events.push(event) }, "fake");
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
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, { log: (event) => events.push(event) }, "fake");
    expect((await adapter.loadAndScan(url, fixtureAdmission)).ok).toBe(true);
    tabs.entries[0]!.crash("oom");
    expect(await adapter.loadAndScan(url, fixtureAdmission)).toEqual({ ok: false, error: { code: "crashed" } });
    expect(tabs.entries[0]!.fake.calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
    expect(events).toContain("adapter.render-process-gone");
  });

  test("Dialoge werden nur abgelehnt (accept: false), Text in der Timeline", async () => {
    const tabs = electronFakeTabs();
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, undefined, "fake");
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
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, undefined, "live");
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
