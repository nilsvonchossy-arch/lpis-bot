import { expect, test } from "vitest";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { FakeClock } from "../gemeinsam/fake-clock.js";

test("die Engine-Uhr liest monotone Unix-Sekunden", () => {
  const clock = new EngineClock();
  const first = clock.now();
  expect(first).toBeGreaterThanOrEqual(performance.timeOrigin / 1000);
  expect(clock.now()).toBeGreaterThanOrEqual(first);
});

test("die Engine-Uhr übernimmt den Anker einmalig", () => {
  let elapsedMs = 250;
  const source = { timeOrigin: 100_000, now: () => elapsedMs };
  const clock = new EngineClock(source);
  expect(clock.now()).toBe(100.25);
  source.timeOrigin -= 20_000;
  elapsedMs += 250;
  expect(clock.now()).toBe(100.5);
});

test("die Engine-Uhr wartet nach zu frühem Aufwachen weiter", async () => {
  let elapsedMs = 0;
  const waits: number[] = [];
  const clock = new EngineClock({ timeOrigin: 10_000, now: () => elapsedMs }, async (ms) => {
    waits.push(ms);
    elapsedMs += 125;
  });
  await clock.sleepUntil(10.25);
  expect(waits).toEqual([250, 125]);
  expect(clock.now()).toBe(10.25);
});

test("die Engine-Uhr begrenzt lange Timer", async () => {
  let elapsedMs = 0;
  const waits: number[] = [];
  const clock = new EngineClock({ timeOrigin: 0, now: () => elapsedMs }, async (ms) => {
    waits.push(ms);
    elapsedMs += ms;
  });
  const deadline = 2_147_484;
  await clock.sleepUntil(deadline);
  expect(waits).toHaveLength(2);
  expect(waits[0]).toBe(2_147_483_647);
  expect(clock.now()).toBeGreaterThanOrEqual(deadline);
});

test("die Engine-Uhr löst fällige Wartezeiten sofort auf und weist ungültige Fristen zurück", async () => {
  const clock = new EngineClock({ timeOrigin: 10_000, now: () => 0 }, async () => {
    throw new Error("Unerwarteter Timer");
  });
  await expect(clock.sleepUntil(10)).resolves.toBeUndefined();
  await expect(clock.sleepUntil(9)).resolves.toBeUndefined();
  await expect(clock.sleepUntil(NaN)).rejects.toThrow(RangeError);
});

test("die Fake-Uhr weckt Wartende in Reihenfolge ihrer Fristen", async () => {
  const clock = new FakeClock(10);
  const finished: string[] = [];
  const late = clock.sleepUntil(12).then(() => finished.push("spät"));
  const early = clock.sleepUntil(11).then(() => finished.push("früh"));
  const same = clock.sleepUntil(11).then(() => finished.push("gleich"));
  const later = clock.sleepUntil(13).then(() => finished.push("später"));

  clock.advanceBy(0.5);
  expect(clock.now()).toBe(10.5);
  await clock.sleepUntil(10);
  expect(finished).toEqual([]);
  clock.advanceTo(12);
  await Promise.all([late, early, same]);
  expect(finished).toEqual(["früh", "gleich", "spät"]);
  clock.advanceBy(1);
  await later;
  expect(finished).toEqual(["früh", "gleich", "spät", "später"]);
});

test("die Fake-Uhr weist Rücksprünge und nicht endliche Werte zurück", async () => {
  const clock = new FakeClock();
  expect(() => new FakeClock(Infinity)).toThrow(RangeError);
  expect(() => clock.advanceBy(-1)).toThrow(RangeError);
  expect(() => clock.advanceTo(Infinity)).toThrow(RangeError);
  await expect(clock.sleepUntil(NaN)).rejects.toThrow(RangeError);
});

test("LB-CLK1-N1 F3: ein nicht mehr benötigter Beitrittswecker lässt sich abbrechen", async () => {
  const clock = new EngineClock();
  const controller = new AbortController();
  const pending = clock.sleepUntil(clock.now() + 0.02, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});
