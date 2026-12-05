import { describe, expect, test } from "vitest";
import { AlarmDriver, observingEmit, type NotificationOptions } from "../../src/host/alarm-electron.js";
import { ALARM_REPEAT_MS, alarmTextKeys } from "../../src/main/t5/alarm-policy.js";
import type { FireLastAnswer } from "../../src/core/ports.js";
import type { AppEvent } from "../../src/shared/app-bridge.js";
import { validateEvent } from "../../src/shared/ipc-contract.js";
import { texts as appTexts } from "../../src/renderer/texte.js";

const entwurfTexte = appTexts.app;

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

type Outcome = "REGISTERED" | "WAITLISTED" | "GAVE_UP" | "NEVER_OPENED" | "UNCLEAR" | "ALREADY_REGISTERED";
/** UI-REASON: GAVE_UP trägt den Feuergrund des Kerns (`lastAnswer`); ohne Angabe fehlt er wie bei älteren Ständen. */
const finished = (jobId: string, outcome: Outcome, lastAnswer?: FireLastAnswer): AppEvent => ({
  type: "job.finished",
  result: { jobId, outcome, lv: "9001", alert: null, position: null, clockWarnings: [], ...(lastAnswer ? { lastAnswer } : {}) },
});
const alarmNotice = (jobId: string | null, code: string, source: "job" | "session" = "job"): AppEvent => ({
  type: "notify", notice: { source, jobId, level: "alarm", code },
});

describe("UI-5b · Alarm an Electron", () => {
  test.each([
    ["REGISTERED", "job.result.success", "normal", "success"],
    ["ALREADY_REGISTERED", "job.result.success", "normal", "success"],
    // PR-44 M1: eigener ruhiger Ton statt „success“ (Erwartung bewusst geändert).
    ["WAITLISTED", "job.result.waitlist", "normal", "waitlist"],
    // UI-REASON (PR-44b M2-Rest): „Kein Platz“ nur mit Platzantwort des Kerns (`lastAnswer: "full"`).
    ["GAVE_UP", "job.result.no-place", "normal", "no-place"],
    ["NEVER_OPENED", "job.result.gave-up", "normal", "gave-up"],
  ] as const)("Ergebnis %s → eine stille Benachrichtigung, ein Ton, kein Fenster nach vorn, kein Takt", (outcome, key, urgency, sound) => {
    const h = harness();
    h.driver.observe(finished("A", outcome, outcome === "GAVE_UP" ? "full" : undefined));
    expect(h.notifications).toEqual([{ title: "Platzhirsch", body: entwurfTexte.osNotification.bodies[key], silent: true, urgency }]);
    expect(h.sounds()).toEqual([sound]);
    expect(h.windowCalls).toEqual([]);
    expect(h.timer()).toBeNull();
  });

  test("D-205: „Kein Platz“ ist weder als Text noch als Ton ein Erfolg", () => {
    const h = harness();
    h.driver.observe(finished("A", "GAVE_UP", "full"));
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

const notice = (jobId: string, code: string, level: "info" | "result" | "alarm" = "alarm"): AppEvent => ({
  type: "notify", notice: { source: "job", jobId, level, code },
});
const changed = (id: string, phase: "ARMED" | "PREFLIGHT" | "FIRING" | "GAVE_UP"): AppEvent => ({
  type: "job.changed",
  job: {
    id, sppId: "900001", title: "Demo-Kurs", groups: ["9001"], waitlist: "none", opensAt: null, opensAtSource: null, phase,
    immediate: false, attention: null, outcome: null, lastNotice: null, hints: [],
  },
});
const bodies = entwurfTexte.osNotification.bodies;

describe("PR-44 M1 · Warteliste eigener ruhiger Ton", () => {
  test("WAITLISTED: Ton „waitlist“, kein Erfolgston, kein Alarm, kein Fenster nach vorn, normale Dringlichkeit", () => {
    const h = harness();
    h.driver.observe(finished("A", "WAITLISTED"));
    expect(h.sounds()).toEqual(["waitlist"]);
    expect(h.notifications[0]?.urgency).toBe("normal");
    expect(h.windowCalls).toEqual([]);
    expect(h.timer()).toBeNull();
    expect(validateEvent(h.emitted.find((event) => event.type === "alarm.sound")).ok).toBe(true);
  });
});

describe("PR-44 M2 · „Kein Platz“ nur bei echter Platzantwort", () => {
  test("GAVE_UP mit Platzantwort des Kerns (lastAnswer full) → „Kein Platz“", () => {
    const h = harness();
    h.driver.observe(notice("A", "job.session-changed", "info"));
    h.driver.observe(notice("A", "job.outcome.GAVE_UP", "result"));
    h.driver.observe(finished("A", "GAVE_UP", "full"));
    expect(h.notifications.map((entry) => entry.body)).toEqual([bodies["job.result.no-place"]]);
    expect(h.sounds()).toEqual(["no-place"]);
  });

  test.each([
    ["job.recovery-deadline", "job.result.not-registered.recovery-deadline"],
    ["job.too-late-for-login", "job.result.not-registered.too-late-for-login"],
    ["job.stopped-by-user", "job.result.not-registered.stopped"],
    ["job.unbekannter-abbruch", "job.result.not-registered.other"],
  ])("GAVE_UP nach %s → „Nicht angemeldet“ + Grund, nie „Kein Platz“ (Text und Ton)", (code, key) => {
    const h = harness();
    h.driver.observe(notice("A", code));
    // Wie im Host: Die Ergebnis-Meldung kommt nach dem Grund und vor `job.finished`.
    h.driver.observe(notice("A", "job.outcome.GAVE_UP", "result"));
    h.driver.observe(finished("A", "GAVE_UP", "none"));
    const bodiesShown = h.notifications.map((entry) => entry.body);
    expect(bodiesShown).toContain(bodies[key]);
    expect(bodiesShown).not.toContain(bodies["job.result.no-place"]);
    expect(bodies[key]).toMatch(/^Nicht angemeldet/);
    expect(h.sounds()).not.toContain("no-place");
    expect(h.sounds()).not.toContain("success");
  });

  test("Grund gilt nur für den eigenen Auftrag und nur bis zu dessen Ergebnis", () => {
    const h = harness();
    h.driver.observe(notice("A", "job.recovery-deadline"));
    h.driver.observe(finished("B", "GAVE_UP", "none"));
    h.driver.observe(finished("A", "GAVE_UP", "none"));
    h.driver.observe(finished("A", "GAVE_UP", "none"));
    const results = h.notifications.map((entry) => entry.body).filter((body) => body !== entwurfTexte.osNotification.fallback);
    // B hat keinen eigenen Grund (other); A nur beim ersten Ergebnis (danach other).
    expect(results).toEqual([
      bodies["job.result.not-registered.other"], bodies["job.result.not-registered.recovery-deadline"], bodies["job.result.not-registered.other"],
    ]);
  });

  test("neuer Lauf (Wechsel aus GAVE_UP nach ARMED) verwirft den alten Grund; Phasenwechsel im Lauf nicht", () => {
    const h = harness();
    h.driver.observe(changed("A", "GAVE_UP"));
    h.driver.observe(notice("A", "job.recovery-deadline"));
    h.driver.observe(changed("A", "ARMED"));
    h.driver.observe(finished("A", "GAVE_UP", "none"));
    h.driver.observe(changed("A", "ARMED"));
    h.driver.observe(notice("A", "job.recovery-deadline"));
    // Die Phase im Host hinkt nach: erneutes ARMED im selben Lauf darf den Grund nicht löschen.
    h.driver.observe(changed("A", "ARMED"));
    h.driver.observe(changed("A", "FIRING"));
    h.driver.observe(finished("A", "GAVE_UP", "none"));
    const results = h.notifications.map((entry) => entry.body).filter((body) => body !== entwurfTexte.osNotification.fallback);
    expect(results).toEqual([bodies["job.result.not-registered.other"], bodies["job.result.not-registered.recovery-deadline"]]);
  });
});

describe("UI-REASON · Feuergrund des Kerns (job.finished.lastAnswer, D-240)", () => {
  test.each([
    ["network", "job.result.not-registered.network"],
    ["button-changed", "job.result.not-registered.button-changed"],
    ["none", "job.result.not-registered.other"],
    [undefined, "job.result.not-registered.other"],
  ] as const)("GAVE_UP mit lastAnswer %s → „Nicht angemeldet“ + Grund, Warnton, nie „Kein Platz“", (lastAnswer, key) => {
    const h = harness();
    // Auch ohne jede Meldung im Lauf: Fehlende Platzantwort ist nie „Kein Platz“.
    h.driver.observe(finished("A", "GAVE_UP", lastAnswer));
    expect(h.notifications).toEqual([{ title: "Platzhirsch", body: bodies[key], silent: true, urgency: "normal" }]);
    expect(bodies[key]).toMatch(/^Nicht angemeldet/);
    expect(h.sounds()).toEqual(["gave-up"]);
  });

  test("Feuergrund des Kerns geht vor einer früheren Meldung; „full“ gilt auch nach einer Info-Meldung", () => {
    const h = harness();
    h.driver.observe(notice("A", "job.network-warning", "info"));
    h.driver.observe(finished("A", "GAVE_UP", "network"));
    h.driver.observe(finished("B", "GAVE_UP", "full"));
    expect(h.notifications.map((entry) => entry.body)).toEqual([bodies["job.result.not-registered.network"], bodies["job.result.no-place"]]);
  });
});

describe("PR-38 G4 · Schlüssel vollständig", () => {
  test("jeder Textschlüssel der Alarm-Politik hat einen Text der OS-Benachrichtigung", () => {
    const missing = alarmTextKeys.filter((key) => typeof bodies[key] !== "string" || bodies[key].length === 0);
    expect(missing).toEqual([]);
  });
});
