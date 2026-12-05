import { expect, test } from "vitest";
import { createSoundPlayer, soundPatterns } from "../../src/renderer/app/ton.js";

/** UI-5b: Ton im Renderer (WebAudio), mit nachgebildetem AudioContext. */
function fakeContext() {
  const started: number[] = [];
  const stopped: string[] = [];
  let resumed = 0;
  const context = {
    currentTime: 10,
    state: "suspended",
    destination: {},
    resume: async () => { resumed++; },
    createOscillator: () => {
      const oscillator = {
        type: "", frequency: { value: 0 }, onended: null as (() => void) | null,
        connect: () => undefined,
        start: () => started.push(oscillator.frequency.value),
        stop: (at?: number) => { if (at === undefined) stopped.push("now"); },
      };
      return oscillator;
    },
    createGain: () => ({ gain: { value: 0, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined }),
  };
  return { context, started, stopped, resumed: () => resumed };
}

test("jeder Ton spielt sein Muster; ein neuer Ton und stop() beenden den laufenden", () => {
  const fake = fakeContext();
  const player = createSoundPlayer(() => fake.context);
  player.play("alarm");
  expect(fake.started).toEqual(soundPatterns.alarm.map(([frequency]) => frequency));
  expect(fake.resumed()).toBe(1);
  player.play("success");
  expect(fake.stopped).toHaveLength(soundPatterns.alarm.length);
  player.stop();
  expect(fake.stopped).toHaveLength(soundPatterns.alarm.length + soundPatterns.success.length);
});

test("D-205: „Kein Platz“ klingt nicht wie Erfolg (fallend und tiefer statt steigend)", () => {
  const rising = (pattern: readonly (readonly [number, number, number])[]) => (pattern.at(-1)?.[0] ?? 0) > (pattern[0]?.[0] ?? 0);
  expect(rising(soundPatterns.success)).toBe(true);
  expect(rising(soundPatterns["no-place"])).toBe(false);
  expect(Math.max(...soundPatterns["no-place"].map(([f]) => f))).toBeLessThan(Math.min(...soundPatterns.success.map(([f]) => f)));
});

test("ohne WebAudio bleibt es still und wirft nicht", () => {
  const player = createSoundPlayer(() => null);
  expect(() => { player.play("alarm"); player.stop(); }).not.toThrow();
});
