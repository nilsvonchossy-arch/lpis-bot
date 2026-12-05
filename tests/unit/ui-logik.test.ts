import { describe, expect, test } from "vitest";
import type { AppSnapshot, JobView } from "../../src/shared/app-bridge.js";
import { createDemoBridge, demoNow } from "../../src/renderer/demo-bridge.js";
import {
  alarmTarget, appendProtocol, applyEvent, cardView, gaveUpView, historyJobs, moveItem, nextOpening, protocolLimit, usedPlanPoints, viennaToUnix, applyPower } from "../../src/renderer/app/logik.js";

/** UI-4: reine Logik der Oberfläche mit Demo-Daten (P-003). */
async function demoSnapshot(): Promise<AppSnapshot> {
  const reply = await createDemoBridge().invoke("app.snapshot", {});
  if (!reply.ok) throw new Error("Demo-Snapshot fehlt");
  return reply.value;
}

const byId = (snapshot: AppSnapshot, id: string): JobView => {
  const job = snapshot.jobs.find((entry) => entry.id === id);
  if (!job) throw new Error(id);
  return job;
};

describe("cardView: eine Aussage, Ton nach Zustand, höchstens ein Hauptknopf (E-033)", () => {
  test("Kein Platz (GAVE_UP) und Nicht geöffnet tragen nie den Erfolgston; Fixplatz und Warteliste schon", async () => {
    const snapshot = await demoSnapshot();
    expect(cardView(byId(snapshot, "demo-gave-up")).notice).toMatchObject({ tone: "danger" });
    expect(cardView({ ...byId(snapshot, "demo-gave-up"), phase: "NEVER_OPENED" }).notice?.tone).toBe("danger");
    expect(cardView(byId(snapshot, "demo-registered")).notice).toMatchObject({ tone: "success", alarm: false });
    expect(cardView(byId(snapshot, "demo-waitlisted")).notice?.tone).toBe("success");
    expect(cardView(byId(snapshot, "demo-unclear")).notice?.tone).toBe("danger");
  });

  test("Grenze erreicht: Meldung und Hinweis mit derselben Aussage → nur der Hinweis, kein Scharf-Knopf", async () => {
    const full = byId(await demoSnapshot(), "demo-full");
    expect(full.lastNotice?.code).toBe("job.opening-full");
    expect(full.hints).toContain("opening-full");
    const view = cardView(full);
    expect(view.notice).toBeNull();
    expect(view.hints).toEqual(["opening-full"]);
    expect(view.actions).not.toContain("arm");
  });

  test("andere Hinweise löschen die Meldung nicht (zu spät gestartet + knapp)", async () => {
    const view = cardView(byId(await demoSnapshot(), "demo-too-late"));
    expect(view.notice).toMatchObject({ code: "job.started-too-late" });
    expect(view.hints).toContain("too-close");
    expect(view.primary).toBe("runNow");
  });

  test("ohne Meldung gilt der Aufmerksamkeitsgrund als Alarm", async () => {
    const job: JobView = { ...byId(await demoSnapshot(), "demo-attention"), lastNotice: null, attention: { reason: "login", details: null } };
    expect(cardView(job).notice).toEqual({ code: "job.attention.login", tone: "danger", alarm: true });
    expect(cardView(job).actions.slice(0, 2)).toEqual(["openLogin", "details"]);
  });

  test("alle Zustände: höchstens ein Hauptknopf, Endzustände nur „Ergebnis ansehen“ statt zusätzlich „Details“", async () => {
    for (const job of (await demoSnapshot()).jobs) {
      const view = cardView(job);
      expect(view.primary === null || view.actions[0] === view.primary, job.id).toBe(true);
      if (["REGISTERED", "WAITLISTED", "UNCLEAR", "GAVE_UP"].includes(job.phase)) {
        expect(view.actions, job.id).toContain("result");
        expect(view.actions, job.id).not.toContain("details");
      }
      if (["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING"].includes(job.phase)) expect(view.actions, job.id).not.toContain("remove");
    }
  });
});

describe("Zustand aus Ereignissen", () => {
  test("job.changed ersetzt oder ergänzt, job.removed entfernt, plan.updated/session.changed/clock.changed setzen", async () => {
    const snapshot = await demoSnapshot();
    const armed = applyEvent(snapshot, { type: "job.changed", job: { ...byId(snapshot, "demo-ready"), phase: "ARMED" } });
    expect(byId(armed, "demo-ready").phase).toBe("ARMED");
    expect(armed.jobs).toHaveLength(snapshot.jobs.length);
    const added = applyEvent(snapshot, { type: "job.changed", job: { ...byId(snapshot, "demo-ready"), id: "neu" } });
    expect(added.jobs).toHaveLength(snapshot.jobs.length + 1);
    expect(applyEvent(snapshot, { type: "job.removed", id: "demo-ready" }).jobs.some((job) => job.id === "demo-ready")).toBe(false);
    expect(applyEvent(snapshot, { type: "session.changed", session: { phase: "LOGGED_OUT", since: null } }).session.phase).toBe("LOGGED_OUT");
    const clock = applyEvent(snapshot, { type: "clock.changed", clock: { measuredAt: 1, warnings: [], visible: [], alarm: true }, serverOffset: 0.5 }).clock;
    expect(clock).toMatchObject({ alarm: true, serverOffset: 0.5 });
    expect(applyEvent(snapshot, { type: "notify", notice: { source: "job", jobId: null, level: "info", code: "x" } })).toBe(snapshot);
  });

  test("Alarm öffnet nur für bekannte Aufträge und nur bei Alarm-Meldungen", async () => {
    const snapshot = await demoSnapshot();
    const notify = (level: "info" | "alarm", jobId: string | null = null) => ({ type: "notify" as const, notice: { source: "job" as const, jobId, level, code: "c" } });
    expect(alarmTarget(snapshot, notify("alarm", "demo-attention"))).toBe("demo-attention");
    expect(alarmTarget(snapshot, notify("info", "demo-attention"))).toBeNull();
    expect(alarmTarget(snapshot, notify("alarm", "fremd"))).toBeNull();
    expect(alarmTarget(snapshot, notify("alarm"))).toBeNull();
  });

  test("Protokoll: nur Meldungen, neueste zuerst, höchstens 200 Einträge", () => {
    let entries = appendProtocol([], { type: "job.removed", id: "x" }, 1);
    expect(entries).toEqual([]);
    for (let index = 0; index < protocolLimit + 5; index++) {
      entries = appendProtocol(entries, { type: "notify", notice: { source: "session", jobId: null, level: "info", code: `c${index}` } }, index);
    }
    expect(entries).toHaveLength(protocolLimit);
    expect(entries[0]).toEqual({ at: protocolLimit + 4, jobId: null, level: "info", code: `c${protocolLimit + 4}` });
  });
});

describe("Übersicht, Verlauf, Editor", () => {
  test("nächste Öffnung: nur scharfe Aufträge in der Zukunft (LPIS-Zeit), Belegung aus limits", async () => {
    const snapshot = await demoSnapshot();
    const next = nextOpening(snapshot, demoNow);
    expect(next).toMatchObject({ armed: 5, used: 5, max: 5 });
    expect(next?.opensAt).toBe(demoNow + 12 * 60 + 41);
    // Mit Offset liegt die Öffnung schon hinter der Serverzeit → keine.
    expect(nextOpening({ ...snapshot, clock: { ...snapshot.clock, serverOffset: 13 * 60 } }, demoNow)?.opensAt).not.toBe(next?.opensAt);
    expect(nextOpening({ ...snapshot, jobs: [] }, demoNow)).toBeNull();
  });

  test("Verlauf: nur Endzustände, neueste Öffnung zuerst", async () => {
    const jobs = historyJobs((await demoSnapshot()).jobs);
    expect(jobs.map((job) => job.phase).every((phase) => ["REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED", "GAVE_UP", "UNCLEAR"].includes(phase))).toBe(true);
    expect(jobs.length).toBeGreaterThan(2);
    const times = jobs.map((job) => job.opensAt ?? 0);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  test("ein Auftrag je Planpunkt: belegte Planpunkte ohne den gerade bearbeiteten", async () => {
    const snapshot = await demoSnapshot();
    const ready = byId(snapshot, "demo-ready");
    expect(usedPlanPoints(snapshot.jobs, null).has(ready.sppId)).toBe(true);
    expect(usedPlanPoints(snapshot.jobs, ready.id).has(ready.sppId)).toBe(false);
  });

  test("moveItem verschiebt nur innerhalb der Grenzen", () => {
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    const same = ["a", "b"];
    expect(moveItem(same, 0, -1)).toBe(same);
    expect(moveItem(same, 1, 1)).toBe(same);
  });

  test("Wiener Zeit → Unix-Sekunden, auch an den Tagen der Zeitumstellung; Unsinn → null (P-009)", () => {
    expect(viennaToUnix("2027-01-28T14:00")).toBe(Date.UTC(2027, 0, 28, 13, 0, 0) / 1000);
    expect(viennaToUnix("2027-07-01T09:30:15")).toBe(Date.UTC(2027, 6, 1, 7, 30, 15) / 1000);
    // 28.03.2027: 02:00 → 03:00 MESZ; 04:00 Ortszeit = 02:00 UTC.
    expect(viennaToUnix("2027-03-28T04:00")).toBe(Date.UTC(2027, 2, 28, 2, 0, 0) / 1000);
    // 31.10.2027: 03:00 → 02:00 MEZ; 12:00 Ortszeit = 11:00 UTC.
    expect(viennaToUnix("2027-10-31T12:00")).toBe(Date.UTC(2027, 9, 31, 11, 0, 0) / 1000);
    for (const bad of ["", "2027-13-01T10:00", "2027-01-28 14:00", "2027-01-28T25:00", "abc"]) expect(viennaToUnix(bad), bad).toBeNull();
  });
});

test("UI-5b: Strom-/Netzhinweise: zeigen, entfernen, „wieder da“ ersetzt „weg“, Fremdereignisse ändern nichts", () => {
  const show = (code: "battery-low" | "battery-unknown" | "network-lost" | "network-back") => ({ type: "power.changed", kind: "show", code }) as const;
  const clear = (code: "battery-low" | "battery-unknown" | "network-lost" | "network-back") => ({ type: "power.changed", kind: "clear", code }) as const;
  let codes = applyPower([], show("battery-unknown"));
  codes = applyPower(codes, show("network-lost"));
  expect(codes).toEqual(["battery-unknown", "network-lost"]);
  codes = applyPower(codes, clear("network-lost"));
  codes = applyPower(codes, show("network-back"));
  expect(codes).toEqual(["battery-unknown", "network-back"]);
  codes = applyPower(codes, show("network-lost"));
  expect(codes).toEqual(["battery-unknown", "network-lost"]);
  codes = applyPower(codes, show("battery-unknown"));
  expect(codes).toEqual(["network-lost", "battery-unknown"]);
  expect(applyPower(codes, { type: "alarm.sound", sound: null })).toBe(codes);
  expect(applyPower(codes, clear("battery-unknown"))).toEqual(["network-lost"]);
});

describe("PR-44 M2 · Karte: „Kein Platz“ nur bei echter Platzantwort", () => {
  const gaveUp = async (patch: Partial<JobView>): Promise<JobView> => ({ ...byId(await demoSnapshot(), "demo-gave-up"), ...patch });
  const outcome = (endReason?: JobView["outcome"] extends infer O ? O extends { endReason?: infer R } ? R : never : never) =>
    ({ outcome: "GAVE_UP" as const, lv: null, position: null, alert: null, ...(endReason === undefined ? {} : { endReason }) });

  test("Host meldet Platzantwort → „Kein Platz“ mit der Meldung", async () => {
    const job = await gaveUp({ outcome: outcome("no-place") });
    expect(gaveUpView(job)).toEqual({ place: true });
    expect(cardView(job).notice?.code).toBe("job.outcome.GAVE_UP");
  });

  test.each(["recovery-deadline", "too-late-for-login", "stopped", "network", "button-changed", "other"] as const)("Host meldet %s → „Nicht angemeldet“ + Grund, keine „Kein Platz“-Meldung", async (reason) => {
    const job = await gaveUp({ outcome: outcome(reason), lastNotice: { level: "result", code: "job.outcome.GAVE_UP" } });
    expect(gaveUpView(job)).toEqual({ place: false, reason });
    expect(cardView(job).notice).toBeNull();
  });

  test("Stopp ohne Ergebnis (outcome null) → Grund aus der letzten Meldung", async () => {
    const job = await gaveUp({ outcome: null, lastNotice: { level: "alarm", code: "job.stopped-by-user" } });
    expect(gaveUpView(job)).toEqual({ place: false, reason: "stopped" });
  });

  test("ohne Angabe des Hosts (älterer Stand) und ohne verwertbare Meldung → nie „Kein Platz“", async () => {
    for (const job of [
      await gaveUp({ outcome: outcome() }),
      await gaveUp({ outcome: outcome(null), lastNotice: { level: "result", code: "job.outcome.GAVE_UP" } }),
      await gaveUp({ outcome: null, lastNotice: null }),
      await gaveUp({ outcome: null, lastNotice: { level: "info", code: "job.session-changed" } }),
    ]) {
      expect(gaveUpView(job)).toEqual({ place: false, reason: "other" });
    }
  });

  test("andere Endzustände sind nicht betroffen", async () => {
    expect(gaveUpView({ ...(await gaveUp({})), phase: "WAITLISTED" })).toBeNull();
  });
});
