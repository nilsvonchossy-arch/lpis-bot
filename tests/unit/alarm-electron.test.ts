import { describe, expect, test } from "vitest";
import { AlarmDriver, observingEmit, type NotificationOptions } from "../../src/host/alarm-electron.js";
import { ALARM_REPEAT_MS } from "../../src/main/t5/alarm-policy.js";
import type { AppEvent } from "../../src/shared/app-bridge.js";
import { validateEvent } from "../../src/shared/ipc-contract.js";
import { entwurfTexte } from "../../src/renderer/app/entwurf-texte.js";

/** UI-5b: Abbildung der Befehle aus `AlarmPolicy` auf Electron, mit Fakes (P-008). */
function harness(options: { notifications?: boolean; window?: boolean } = {}) {
  let nowMs = 0;
  const notifications: NotificationOptions[] = [];
  const clicks: (() => void)[] = [];
  const emitted: AppEvent[] = [];
  const windowCalls: string[] = [];
  let minimized = true;
  let timer: { callback: () => void; ms: number; handle: number } | null = null;
  let handles = 0;
  const cleared: number[] = [];
  const log: { event: string; data: unknown }[] = [];
  const window = {
    isDestroyed: () => false,
    isMinimized: () => minimized,
    restore: () => { windowCalls.push("restore"); minimized = false; },
    show: () => windowCalls.push("show"),
    focus: () => windowCalls.push("focus"),
  };
  const texts = entwurfTexte.osNotification;
  const driver = new AlarmDriver({
    clock: { nowMs: () => nowMs },
    createNotification: options.notifications === false ? null : (opts) => {
      notifications.push(opts);
      return { show: () => undefined, on: (_event, listener) => clicks.push(listener) };
    },
    window: () => (options.window === false ? null : window),
    emit: (event) => emitted.push(event),
    timer: {
      set: (callback, ms) => {
        timer = { callback, ms, handle: ++handles };
        return handles;
      },
      clear: (handle) => {
        cleared.push(handle as number);
        if (timer?.handle === handle) timer = null;
      },
    },
    texts: { title: texts.title, fallback: texts.fallback, body: (key) => texts.bodies[key] ?? null },
    logger: { log: (event, data) => log.push({ event, data }) },
  });
  return {
    driver, notifications, emitted, windowCalls, cleared, log, clicks,
    sounds: () => emitted.filter((event) => event.type === "alarm.sound").map((event) => event.type === "alarm.sound" ? event.sound : undefined),
    timer: () => timer,
    fire: (advanceMs: number) => {
      nowMs += advanceMs;
      const current = timer;
      if (!current) throw new Error("kein Timer");
      timer = null;
      current.callback();
    },
  };
}

const finished = (jobId: string, outcome: "REGISTERED" | "WAITLISTED" | "GAVE_UP" | "NEVER_OPENED" | "UNCLEAR" | "ALREADY_REGISTERED"): AppEvent => ({
  type: "job.finished", result: { jobId, outcome, lv: "9001", alert: null, position: null, clockWarnings: [] },
});
const alarmNotice = (jobId: string | null, code: string, source: "job" | "session" = "job"): AppEvent => ({
  type: "notify", notice: { source, jobId, level: "alarm", code },
});

describe("UI-5b · Alarm an Electron", () => {
  test.each([
    ["REGISTERED", "job.result.success", "normal", "success"],
    ["ALREADY_REGISTERED", "job.result.success", "normal", "success"],
    ["WAITLISTED", "job.result.waitlist", "normal", "success"],
    ["GAVE_UP", "job.result.no-place", "normal", "no-place"],
    ["NEVER_OPENED", "job.result.gave-up", "normal", "gave-up"],
  ] as const)("Ergebnis %s → eine stille Benachrichtigung, ein Ton, kein Fenster nach vorn, kein Takt", (outcome, key, urgency, sound) => {
    const h = harness();
    h.driver.observe(finished("A", outcome));
    expect(h.notifications).toEqual([{ title: "Platzhirsch", body: entwurfTexte.osNotification.bodies[key], silent: true, urgency }]);
    expect(h.sounds()).toEqual([sound]);
    expect(h.windowCalls).toEqual([]);
    expect(h.timer()).toBeNull();
  });

  test("D-205: „Kein Platz“ ist weder als Text noch als Ton ein Erfolg", () => {
    const h = harness();
    h.driver.observe(finished("A", "GAVE_UP"));
    expect(h.sounds()).not.toContain("success");
    expect(h.notifications[0]?.body).not.toMatch(/angemeldet|erhalten:|Fixplatz/i);
  });

  test("unklar → dringende Benachrichtigung, Fenster wiederhergestellt und fokussiert, Alarmton mit Wiederholung", () => {
    const h = harness();
    h.driver.observe(finished("A", "UNCLEAR"));
    expect(h.notifications).toEqual([{ title: "Platzhirsch", body: entwurfTexte.osNotification.bodies["job.result.unclear"], silent: true, urgency: "critical" }]);
    expect(h.windowCalls).toEqual(["restore", "show", "focus"]);
    expect(h.sounds()).toEqual(["alarm"]);
    expect(h.timer()?.ms).toBe(ALARM_REPEAT_MS);
    h.fire(ALARM_REPEAT_MS);
    expect(h.sounds()).toEqual(["alarm", "alarm"]);
    expect(h.timer()?.ms).toBe(ALARM_REPEAT_MS);
  });

  test("die zugehörige Meldung job.outcome.UNCLEAR löst keinen zweiten Alarm aus", () => {
    const h = harness();
    h.driver.observe(finished("A", "UNCLEAR"));
    h.driver.observe(alarmNotice("A", "job.outcome.UNCLEAR"));
    expect(h.notifications).toHaveLength(1);
  });

  test("Alarm-Meldung (braucht dich) → Alarm; unbekannter Schlüssel → allgemeiner Text, nie der Schlüssel", () => {
    const h = harness();
    h.driver.observe(alarmNotice("A", "job.attention.login"));
    expect(h.notifications[0]).toEqual({ title: "Platzhirsch", body: entwurfTexte.osNotification.fallback, silent: true, urgency: "critical" });
    expect(h.windowCalls).toEqual(["restore", "show", "focus"]);
    expect(h.sounds()).toEqual(["alarm"]);
  });

  test("Info- und Ergebnis-Meldungen lösen nichts aus", () => {
    const h = harness();
    h.driver.observe({ type: "notify", notice: { source: "job", jobId: "A", level: "info", code: "job.armed" } });
    h.driver.observe({ type: "notify", notice: { source: "job", jobId: "A", level: "result", code: "job.outcome.REGISTERED" } });
    h.driver.observe({ type: "limits.changed", limits: { maxJobsPerOpening: 5, openings: [] } });
    expect(h.notifications).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  test("Bestätigung stoppt nur bestätigte Alarme: der Ton läuft weiter, bis der letzte bestätigt ist", () => {
    const h = harness();
    h.driver.observe(alarmNotice("A", "job.attention.login"));
    h.driver.observe(alarmNotice("B", "job.missed"));
    h.driver.acknowledge("A");
    expect(h.sounds()).toEqual(["alarm"]);
    expect(h.timer()).not.toBeNull();
    h.fire(ALARM_REPEAT_MS);
    expect(h.sounds()).toEqual(["alarm", "alarm"]);
    h.driver.acknowledge("B");
    expect(h.sounds()).toEqual(["alarm", "alarm", null]);
    expect(h.timer()).toBeNull();
    expect(h.cleared.length).toBeGreaterThan(0);
  });

  test("Bestätigung mit null bestätigt alle, auch Alarme ohne Auftrag (Session)", () => {
    const h = harness();
    h.driver.observe(alarmNotice(null, "session.login-failed", "session"));
    h.driver.observe(alarmNotice("A", "job.missed"));
    h.driver.acknowledge(null);
    expect(h.sounds()).toEqual(["alarm", null]);
    expect(h.timer()).toBeNull();
  });

  test("Testalarm: Benachrichtigung, Fenster nach vorn, Ton einmal, kein Takt; ein laufender Alarm bleibt", () => {
    const h = harness();
    h.driver.test();
    expect(h.notifications).toEqual([{ title: "Platzhirsch", body: entwurfTexte.osNotification.bodies["settings.test-alarm"], silent: true, urgency: "critical" }]);
    expect(h.windowCalls).toEqual(["restore", "show", "focus"]);
    expect(h.sounds()).toEqual(["alarm"]);
    expect(h.timer()).toBeNull();
    h.driver.observe(alarmNotice("A", "job.missed"));
    h.driver.test();
    expect(h.timer()).not.toBeNull();
  });

  test("Klick auf die Benachrichtigung holt das Fenster nach vorn", () => {
    const h = harness();
    h.driver.observe(finished("A", "REGISTERED"));
    h.clicks[0]?.();
    expect(h.windowCalls).toEqual(["restore", "show", "focus"]);
  });

  test("ohne Benachrichtigungen und ohne Fenster: Ton läuft weiter, laut protokolliert, nichts wirft", () => {
    const h = harness({ notifications: false, window: false });
    h.driver.observe(alarmNotice("A", "job.missed"));
    expect(h.sounds()).toEqual(["alarm"]);
    expect(h.log.map((entry) => entry.event)).toContain("alarm.notification-unsupported");
  });

  test("dispose löscht den Wiederholungstimer", () => {
    const h = harness();
    h.driver.observe(alarmNotice("A", "job.missed"));
    h.driver.dispose();
    expect(h.timer()).toBeNull();
  });

  test("jedes gesendete Ereignis erfüllt den IPC-Vertrag; observingEmit sendet zuerst und beobachtet dann", () => {
    const h = harness();
    const sent: AppEvent[] = [];
    const emit = observingEmit((event) => sent.push(event), () => h.driver);
    emit(finished("A", "UNCLEAR"));
    h.driver.acknowledge("A");
    expect(sent).toHaveLength(1);
    for (const event of h.emitted) expect(validateEvent(event).ok).toBe(true);
  });
});
