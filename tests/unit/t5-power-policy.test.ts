import { describe, expect, test } from "vitest";
import { initialPowerState, LOW_BATTERY_PERCENT, updatePower, type PowerSample } from "../../src/main/t5/power-policy.js";

function harness() {
  let sample: PowerSample = { armedCount: 0, onBattery: false, batteryPercent: 100, online: true, atMs: 0 };
  let state = initialPowerState;
  return (changes: Partial<PowerSample> = {}) => {
    sample = { ...sample, atMs: sample.atMs + 1_000, ...changes };
    const result = updatePower(state, sample);
    state = result.state;
    return result.commands;
  };
}

describe("T5 · Strom- und Netzwarnungen", () => {
  test("genau 20 Prozent sind ausreichend, darunter warnt die Policy bis zur Erholung einmal", () => {
    const sample = harness();
    expect(LOW_BATTERY_PERCENT).toBe(20);
    expect(sample({ armedCount: 1, onBattery: true, batteryPercent: 20 })).toEqual([]);
    expect(sample({ batteryPercent: 19 })).toEqual([{ kind: "show", code: "battery-low" }]);
    expect(sample({ batteryPercent: 18 })).toEqual([]);
    expect(sample({ batteryPercent: 20 })).toEqual([{ kind: "clear", code: "battery-low" }]);
    expect(sample()).toEqual([]);
    expect(sample({ batteryPercent: 19 })).toEqual([{ kind: "show", code: "battery-low" }]);
  });

  test("Batteriewarnungen gelten beim scharfen Auftrag ohne Netzteil und enden bei Strom oder Entschärfen", () => {
    const sample = harness();
    expect(sample({ onBattery: true, batteryPercent: 10 })).toEqual([]);
    expect(sample({ armedCount: 1, onBattery: false })).toEqual([]);
    expect(sample({ onBattery: true })).toEqual([{ kind: "show", code: "battery-low" }]);
    expect(sample({ onBattery: false })).toEqual([{ kind: "clear", code: "battery-low" }]);
    expect(sample({ onBattery: true })).toEqual([{ kind: "show", code: "battery-low" }]);
    expect(sample({ armedCount: 0 })).toEqual([{ kind: "clear", code: "battery-low" }]);
  });

  test("unbekannter Akkustand ergibt einmal den eigenen Hinweis und ersetzt eine frühere Warnung", () => {
    const sample = harness();
    expect(sample({ armedCount: 1, onBattery: true, batteryPercent: null })).toEqual([
      { kind: "show", code: "battery-unknown" },
    ]);
    expect(sample()).toEqual([]);
    expect(sample({ batteryPercent: 19 })).toEqual([
      { kind: "clear", code: "battery-unknown" },
      { kind: "show", code: "battery-low" },
    ]);
    expect(sample({ batteryPercent: null })).toEqual([
      { kind: "clear", code: "battery-low" },
      { kind: "show", code: "battery-unknown" },
    ]);
    expect(sample({ batteryPercent: 40 })).toEqual([{ kind: "clear", code: "battery-unknown" }]);
  });

  test("Netzverlust und Rückkehr werden je Ausfall einmal gemeldet, unabhängig vom Akku", () => {
    const sample = harness();
    expect(sample({ online: false })).toEqual([]);
    expect(sample({ armedCount: 1, onBattery: true, batteryPercent: 19 })).toEqual([
      { kind: "show", code: "battery-low" },
      { kind: "show", code: "network-lost" },
    ]);
    expect(sample({ armedCount: 2 })).toEqual([]);
    expect(sample({ online: true })).toEqual([
      { kind: "clear", code: "network-lost" },
      { kind: "show", code: "network-back" },
    ]);
    expect(sample()).toEqual([]);
    expect(sample({ online: false })).toEqual([{ kind: "show", code: "network-lost" }]);
    expect(sample({ batteryPercent: 21 })).toEqual([{ kind: "clear", code: "battery-low" }]);
  });

  test("Entschärfen zieht die Netzwarnung zurück, ohne eine Rückkehr vorzutäuschen", () => {
    const sample = harness();
    expect(sample({ armedCount: 1, online: false })).toEqual([{ kind: "show", code: "network-lost" }]);
    expect(sample({ armedCount: 0 })).toEqual([{ kind: "clear", code: "network-lost" }]);
    expect(sample({ online: true })).toEqual([]);
  });

  test("eine ältere Beobachtung kann eine neuere Warnung nicht zurücknehmen", () => {
    const sample = harness();
    expect(sample({ armedCount: 1, online: false, atMs: 2_000 })).toEqual([{ kind: "show", code: "network-lost" }]);
    expect(sample({ online: true, atMs: 1_000 })).toEqual([]);
    expect(sample({ online: false, atMs: 3_000 })).toEqual([]);
  });
});
