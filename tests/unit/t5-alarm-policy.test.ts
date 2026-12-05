import { describe, expect, test } from "vitest";
import { ALARM_REPEAT_MS, AlarmPolicy } from "../../src/main/t5/alarm-policy.js";

function harness() {
  let nowMs = 0;
  return {
    policy: new AlarmPolicy({ nowMs: () => nowMs }),
    advanceBy: (ms: number) => { nowMs += ms; },
  };
}

const ring = [
  { kind: "playSound", sound: "alarm" },
  { kind: "scheduleRepeat", ms: ALARM_REPEAT_MS },
];
const foreground = { kind: "bringToFront" };
const stop = [{ kind: "stopSound" }];

describe("T5 · Alarm-Politik", () => {
  test.each([
    ["success", "result", "success"],
    // PR-44 M1 (PR-38 G3): Warteliste eigener ruhiger Ton und eigene Schwere statt „success“ (Erwartung bewusst geändert).
    ["waitlist", "waitlist", "waitlist"],
    ["no-place", "warning", "no-place"],
    ["gave-up", "result", "gave-up"],
    // PR-44 M2: GAVE_UP ohne Platzantwort → „Nicht angemeldet“ mit Grund, Warnung, nie der „Kein Platz“-Ton.
    ["not-registered-stopped", "warning", "gave-up", "job.result.not-registered.stopped"],
    ["not-registered-recovery-deadline", "warning", "gave-up", "job.result.not-registered.recovery-deadline"],
    ["not-registered-too-late-for-login", "warning", "gave-up", "job.result.not-registered.too-late-for-login"],
    ["not-registered", "warning", "gave-up", "job.result.not-registered.other"],
  ] as const)("%s meldet genau einmal mit passender Schwere und Ton", (kind, severity, sound, key?: string) => {
    const { policy, advanceBy } = harness();
    expect(policy.result("A", kind)).toEqual([
      { kind: "notify", textKey: key ?? `job.result.${kind}`, severity },
      { kind: "playSound", sound },
    ]);
    advanceBy(ALARM_REPEAT_MS);
    expect(policy.repeat()).toEqual([]);
  });

  test.each([
    ["unclear", false],
    ["missed", false],
    ["gave-up", true],
  ] as const)("%s löst einen Alarm aus (nach Klick: %s)", (kind, afterClick) => {
    const { policy } = harness();
    expect(policy.result("A", kind, afterClick)).toEqual([
      { kind: "notify", textKey: `job.result.${kind}`, severity: "alarm" },
      foreground,
      ...ring,
    ]);
    expect(policy.acknowledge("A")).toEqual(stop);
  });

  test("ein Alarm wiederholt nur den Ton zum fälligen Zeitpunkt und holt keine verpassten Takte nach", () => {
    const { policy, advanceBy } = harness();
    expect(policy.attention("A", "job.attention.login")).toEqual([
      { kind: "notify", textKey: "job.attention.login", severity: "alarm" },
      foreground,
      ...ring,
    ]);
    advanceBy(ALARM_REPEAT_MS - 1);
    advanceBy(0.5);
    expect(policy.repeat()).toEqual([{ kind: "scheduleRepeat", ms: 1 }]);
    advanceBy(0.5);
    expect(policy.repeat()).toEqual(ring);
    expect(policy.repeat()).toEqual([{ kind: "scheduleRepeat", ms: ALARM_REPEAT_MS }]);
    advanceBy(3 * ALARM_REPEAT_MS);
    expect(policy.repeat()).toEqual(ring);
    expect(policy.repeat()).toEqual([{ kind: "scheduleRepeat", ms: ALARM_REPEAT_MS }]);
    expect(policy.acknowledge("A")).toEqual(stop);
    advanceBy(ALARM_REPEAT_MS);
    expect(policy.repeat()).toEqual([]);
  });

  test("mehrere Aufträge teilen einen Takt und werden einzeln bestätigt", () => {
    const { policy, advanceBy } = harness();
    policy.attention("A", "job.attention.login");
    advanceBy(ALARM_REPEAT_MS - 1);
    expect(policy.attention("B", "job.attention.login")).toEqual([
      { kind: "notify", textKey: "job.attention.login", severity: "alarm" },
      foreground,
    ]);
    expect(policy.attention("A", "job.attention.login")).toEqual([]);
    expect(policy.acknowledge("unbekannt")).toEqual([]);
    expect(policy.acknowledge("A")).toEqual([]);
    advanceBy(1);
    expect(policy.repeat()).toEqual(ring);
    expect(policy.acknowledge("A")).toEqual([]);
    expect(policy.acknowledge("B")).toEqual(stop);
    advanceBy(ALARM_REPEAT_MS);
    expect(policy.repeat()).toEqual([]);
  });

  test("eine neue Meldung desselben Auftrags wird sichtbar und alle Bestätigungen sind idempotent", () => {
    const { policy, advanceBy } = harness();
    expect(policy.acknowledge()).toEqual([]);
    policy.attention("A", "job.attention.login");
    expect(policy.attention("A", "job.attention.layout")).toEqual([
      { kind: "notify", textKey: "job.attention.layout", severity: "alarm" },
      foreground,
    ]);
    policy.result("B", "missed");
    expect(policy.acknowledge()).toEqual(stop);
    expect(policy.acknowledge("A")).toEqual([]);
    advanceBy(ALARM_REPEAT_MS);
    expect(policy.repeat()).toEqual([]);
    expect(policy.attention("A", "job.attention.layout")).toEqual([
      { kind: "notify", textKey: "job.attention.layout", severity: "alarm" },
      foreground,
      ...ring,
    ]);
  });

  test("der Testalarm spielt einmal und verstellt den Takt eines echten Alarms nicht", () => {
    const { policy, advanceBy } = harness();
    const preview = [
      { kind: "notify", textKey: "settings.test-alarm", severity: "alarm" },
      foreground,
      { kind: "playSound", sound: "alarm" },
    ];
    expect(policy.testAlarm()).toEqual(preview);
    advanceBy(ALARM_REPEAT_MS);
    expect(policy.repeat()).toEqual([]);
    policy.attention("A", "job.attention.layout");
    advanceBy(ALARM_REPEAT_MS - 1);
    expect(policy.testAlarm()).toEqual(preview);
    advanceBy(1);
    expect(policy.repeat()).toEqual(ring);
    expect(policy.acknowledge("A")).toEqual(stop);
  });
});

describe("PR-44 M1 · Warteliste", () => {
  test("Warteliste klingt weder wie Erfolg noch wie Alarm und hat eine eigene Schwere", () => {
    const { policy } = harness();
    const commands = policy.result("A", "waitlist");
    expect(commands).toContainEqual({ kind: "playSound", sound: "waitlist" });
    expect(commands).not.toContainEqual(expect.objectContaining({ sound: "success" }));
    expect(commands).not.toContainEqual(expect.objectContaining({ sound: "alarm" }));
    expect(commands).not.toContainEqual({ kind: "bringToFront" });
    expect(commands.find((command) => command.kind === "notify")).toMatchObject({ severity: "waitlist" });
  });
});
