import { describe, expect, test } from "vitest";
import { OpeningBinding, OpeningRegister, countWindowAround } from "../../src/core/engine/opening-binding.js";
import { engineConfig } from "../../src/core/config.js";
import { openingKey } from "../../src/core/engine/session-brake.js";
import { exactInstant } from "../../src/core/lpis/opening.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import type { EngineNotice } from "../../src/core/ports.js";

/** LB-51 (OR-N3 §1.1–1.2): Register und Bindung, Fehlerwege laut. */
const key = openingKey(exactInstant(1020), "job-1");

describe("OpeningRegister", () => {
  test("Z = [E − 4,1, E + 14,1) (ε 4,1 s, LB-VORLAUF); ungültige Schätzung oder ungültiger Anker → Ausnahme", () => {
    expect(countWindowAround(1000)).toEqual({ start: 995.9, end: 1014.1 });
    const register = new OpeningRegister(new JumpClock(900, 0));
    expect(() => register.open(key, Number.NaN)).toThrow(RangeError);
    register.open(key, 1000);
    expect(() => register.fix(key, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  test("unbekannter Schlüssel: refine ohne Wirkung, window/anchor/fixOpen leer, fix legt Z um den Anker an", () => {
    const register = new OpeningRegister(new JumpClock(900, 0));
    register.refine(key, 1000);
    expect(register.window(key)).toBeNull();
    expect(register.anchor(key)).toBeNull();
    expect(register.fixOpen(key, 1000)).toBeNull();
    expect(register.fix(key, 1000).start).toBe(1000);
    expect(register.window(key)).toEqual({ start: 995.9, end: 1014.1 });
  });

  test("fixOpen: Anker = max(Schätzung, jetzt), auf Z beschränkt; ein fester Anker bleibt", () => {
    const register = new OpeningRegister(new JumpClock(990, 0));
    register.open(key, 1000);
    const anchor = register.fixOpen(key, 1004);
    expect(anchor?.start).toBe(1004);
    expect(register.fixOpen(key, 1006)).toBe(anchor);
    const other = openingKey(exactInstant(1080), "job-2");
    register.open(other, 1060);
    expect(register.fixOpen(other, 1050)?.start).toBe(1060);
  });
});

describe("OpeningBinding", () => {
  test("ohne Schlüssel: kein Fenster, kein Anker; Anker festlegen ohne Bindung ist ein Programmfehler", () => {
    const binding = new OpeningBinding(new OpeningRegister(new JumpClock(900, 0)));
    expect(binding.key).toBeNull();
    expect(binding.window()).toBeNull();
    expect(binding.anchor()).toBeNull();
    expect(binding.fixOpen(1000)).toBeNull();
    binding.refine(1000);
    expect(() => binding.fix(1000)).toThrow(/ohne Bindung/);
  });

  test("ein Schlüssel, nie ein Wechsel: derselbe Schlüssel erneut ist ohne Wirkung, ein anderer wirft", () => {
    const binding = new OpeningBinding(new OpeningRegister(new JumpClock(900, 0)), key, 1000);
    binding.settle(key, 1001);
    expect(binding.key).toBe(key);
    expect(binding.window()).toEqual({ start: 995.9, end: 1014.1 });
    expect(() => binding.settle(openingKey(null, "job-1"), 1000)).toThrow(/Bindung verletzt/);
    expect(binding.key).toBe(key);
  });
});

describe("LB-40c-A A1 (Punkt 15, PR-24 H5): Öffnungs-Hinweise auch an den Nutzer (Sink, Info)", () => {
  const notices = () => {
    const list: EngineNotice[] = [];
    return { list, sink: { report: (notice: EngineNotice) => void list.push(notice) } };
  };

  test("Z wird erweitert → info opening.window-widened; Anker nur geschätzt → info opening.anchor-estimated", () => {
    const clock = new JumpClock(900, 0);
    const { list, sink } = notices();
    const register = new OpeningRegister(clock, undefined, sink);
    register.open(key, 1000);
    register.refine(key, 990);
    expect(list).toContainEqual({ kind: "notify", source: "opening", jobId: null, level: "info", code: "opening.window-widened" });
    clock.time = 1000;
    expect(register.anchor(key)?.start).toBe(990);
    expect(list).toContainEqual({ kind: "notify", source: "opening", jobId: null, level: "info", code: "opening.anchor-estimated" });
  });

  test("ohne Änderung von Z und mit festem Anker → keine Hinweise; werfender Empfänger stört nicht", () => {
    const clock = new JumpClock(900, 0);
    const register = new OpeningRegister(clock, undefined, { report: () => { throw new Error("UI weg"); } });
    register.open(key, 1000);
    register.refine(key, 1000);
    expect(() => register.fix(key, 1000)).not.toThrow();
    const { list, sink } = notices();
    const quiet = new OpeningRegister(clock, undefined, sink);
    quiet.open(key, 1000);
    quiet.fix(key, 1000);
    expect(list).toEqual([]);
  });
});

describe("PR-41 G-2: latestFireDeadline ohne Anker", () => {
  test("breites Z (Schätzung später verschoben) → späteste mögliche Öffnung max(Z.start, Z.end − openingWindow) + giveUpAfter", () => {
    const binding = new OpeningBinding(new OpeningRegister(new JumpClock(900, 0)), key, 1000);
    binding.refine(1030);
    const window = binding.window()!;
    expect(window.end - engineConfig.openingWindow).toBeGreaterThan(window.start);
    expect(binding.anchor()).toBeNull();
    expect(binding.latestFireDeadline()).toBe(window.end - engineConfig.openingWindow + engineConfig.giveUpAfter);
  });

  test("ohne Bindung → keine Frist (Infinity)", () => {
    expect(new OpeningBinding(new OpeningRegister(new JumpClock(900, 0))).latestFireDeadline()).toBe(Number.POSITIVE_INFINITY);
  });
});
