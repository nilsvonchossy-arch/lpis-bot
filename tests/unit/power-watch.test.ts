import { describe, expect, test } from "vitest";
import { createPowerControl } from "../../src/main/power.js";
import { PowerWatch } from "../../src/host/power-watch.js";
import type { AppEvent } from "../../src/shared/app-bridge.js";
import { validateEvent } from "../../src/shared/ipc-contract.js";

/** UI-5b: powerMonitor, Online-Status und Standby-Sperre mit Fakes (P-008). */
function harness() {
  const state = { onBattery: false, battery: null as number | null, online: true, armed: 0, now: 0, throwBattery: false };
  const listeners = new Map<string, () => void>();
  const blocker = { started: new Set<number>(), next: 0, calls: [] as string[] };
  const emitted: AppEvent[] = [];
  let interval: { callback: () => void; ms: number } | null = null;
  const control = createPowerControl({
    start: () => { blocker.calls.push("start"); blocker.started.add(++blocker.next); return blocker.next; },
    stop: (id) => { blocker.calls.push("stop"); blocker.started.delete(id); },
    isStarted: (id) => blocker.started.has(id),
  }, { on: () => undefined }, () => null);
  const watch = new PowerWatch({
    source: { on: (event, listener) => listeners.set(event, listener), isOnBatteryPower: () => state.onBattery },
    batteryPercent: () => {
      if (state.throwBattery) throw new Error("kein Akku-API");
      return state.battery;
    },
    online: () => state.online,
    monoMs: () => state.now,
    armedCount: () => state.armed,
    control,
    emit: (event) => emitted.push(event),
    interval: { every: (callback, ms) => { interval = { callback, ms }; return 1; }, clear: () => { interval = null; } },
    pollMs: 5_000,
  });
  return {
    state, watch, control, blocker, emitted, listeners,
    codes: () => emitted.map((event) => event.type === "power.changed" ? `${event.kind}:${event.code}` : event.type),
    tick: (ms = 5_000) => { state.now += ms; interval?.callback(); },
    interval: () => interval,
  };
}

describe("UI-5b · Strom und Netz an Electron", () => {
  test("Standby-Sperre nur, solange scharf: an beim ersten scharfen Auftrag, aus beim letzten", () => {
    const h = harness();
    h.watch.start();
    h.state.armed = 1;
    h.watch.onActiveChange(true);
    expect(h.control.blocking).toBe(true);
    h.watch.onActiveChange(true);
    expect(h.blocker.calls).toEqual(["start"]);
    h.state.armed = 0;
    h.watch.onActiveChange(false);
    expect(h.control.blocking).toBe(false);
    expect(h.blocker.calls).toEqual(["start", "stop"]);
  });

  test("ohne scharfen Auftrag keine Hinweise, auch auf Akku und offline", () => {
    const h = harness();
    h.state.onBattery = true;
    h.state.online = false;
    h.watch.start();
    h.tick();
    expect(h.emitted).toEqual([]);
  });

  test("Akku ohne lesbaren Stand → battery-unknown; Netzteil (on-ac) → clear", () => {
    const h = harness();
    h.watch.start();
    h.state.armed = 1;
    h.watch.onActiveChange(true);
    h.state.onBattery = true;
    h.state.now += 1;
    h.listeners.get("on-battery")?.();
    expect(h.codes()).toEqual(["show:battery-unknown"]);
    expect(h.watch.current()).toEqual(["battery-unknown"]);
    h.state.onBattery = false;
    h.state.now += 1;
    h.listeners.get("on-ac")?.();
    expect(h.codes()).toEqual(["show:battery-unknown", "clear:battery-unknown"]);
  });

  test("Akkustand unter 20 % → battery-low; ungültige oder werfende Werte gelten als unbekannt", () => {
    const h = harness();
    h.state.armed = 1;
    h.state.onBattery = true;
    h.state.battery = 15;
    h.watch.start();
    expect(h.codes()).toEqual(["show:battery-low"]);
    h.state.battery = 150;
    h.tick();
    expect(h.codes()).toEqual(["show:battery-low", "clear:battery-low", "show:battery-unknown"]);
    h.state.battery = 80;
    h.tick();
    h.state.throwBattery = true;
    h.tick();
    expect(h.codes().slice(-2)).toEqual(["clear:battery-unknown", "show:battery-unknown"]);
  });

  test("Netz weg und wieder da: Abfrage im Takt meldet network-lost, dann clear und network-back", () => {
    const h = harness();
    h.state.armed = 2;
    h.watch.start();
    expect(h.interval()?.ms).toBe(5_000);
    h.state.online = false;
    h.tick();
    h.tick();
    expect(h.codes()).toEqual(["show:network-lost"]);
    h.state.online = true;
    h.tick();
    expect(h.codes()).toEqual(["show:network-lost", "clear:network-lost", "show:network-back"]);
    for (const event of h.emitted) expect(validateEvent(event).ok).toBe(true);
  });

  test("Entschärfen beendet den Netzhinweis ohne „wieder da“", () => {
    const h = harness();
    h.state.armed = 1;
    h.state.online = false;
    h.watch.start();
    h.state.armed = 0;
    h.state.now += 1;
    h.watch.onActiveChange(false);
    expect(h.codes()).toEqual(["show:network-lost", "clear:network-lost"]);
  });

  test("dispose beendet die Abfrage und die Standby-Sperre", () => {
    const h = harness();
    h.watch.start();
    h.watch.onActiveChange(true);
    h.watch.dispose();
    expect(h.interval()).toBeNull();
    expect(h.control.blocking).toBe(false);
  });
});
