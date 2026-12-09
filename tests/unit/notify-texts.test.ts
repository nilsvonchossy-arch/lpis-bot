import { readFileSync } from "node:fs";
import { engineConfig } from "../../src/core/config.js";
import { expect, test } from "vitest";
import {
  attentionCode, attentionReasons, initialJobState, jobOutcomes, jobPhases, restoreJob, transitionJob, type JobEvent, type JobState,
} from "../../src/core/engine/job-machine.js";
import { initialSessionState, sessionPhases, transitionSession, type SessionEvent } from "../../src/core/engine/session-machine.js";
import { texts } from "../../src/renderer/texte.js";

/** P-004: Jeder Meldecode aus Auftrag, Session und JobRunner hat einen Benutzertext in `texte.ts`. */
test("alle notify-Codes haben einen Text", () => {
  const codes = new Set<string>([
    "job.invalid-transition", "job.guard-failed", "job.session-unavailable", "job.click-refused", "job.opening-rejected",
    "job.click-synthetic-signature", "job.click-outcome-unknown", "job.recovery-deadline", "fire.late-join", "fire.gate-error",
    "session.invalid-transition", "session.show-login-window", "session.hide-login-window",
    ...jobOutcomes.map((outcome) => `job.outcome.${outcome}`),
    ...attentionReasons.map(attentionCode),
    // LB-40c-A: Netz-Hinweise (D-113/D-173), Öffnungsgrenze (E-031), Öffnungs-Infos und Signaturwarnung.
    "job.network-warning", "job.network-alarm", "job.opening-full", "job.clock-measure-truncated", "opening.window-widened", "opening.anchor-estimated",
    "job.synthetic-signature-live", "job.session-ttl-capped", "job.early-session-renewal-failed",
    // LB-VORLAUF (D-346): Vorlauf je Auftrag.
    "job.arrival-mismatch", "fire.arrival-kept",
  ]);
  // Alle Codes, die die Automaten über alle Zustände und Ereignisse tatsächlich erzeugen.
  const jobEvents: JobEvent[] = [
    { type: "disarm" }, { type: "tabCrashed" }, { type: "stop" }, { type: "finished", outcome: "UNCLEAR" },
    ...attentionReasons.map((reason): JobEvent => ({ type: "problem", reason })),
    { type: "halt", reason: "unclear-start" }, { type: "halt", reason: "started-too-late" },
  ];
  for (const phase of jobPhases) {
    const state: JobState = { ...initialJobState, phase, opensAt: 100, attention: { reason: "layout", from: "HOLDING", details: null } };
    for (const event of jobEvents) {
      const result = transitionJob(state, event);
      for (const effect of result.ok ? result.effects : []) {
        if (effect.type === "notify") codes.add(effect.code);
      }
    }
    for (const effect of restoreJob({ ...state, opensAt: phase === "ARMED" ? 200 : 100 }, 150).effects) {
      if (effect.type === "notify") codes.add(effect.code);
    }
  }
  const sessionEvents: SessionEvent[] = [
    { type: "expired" }, { type: "clearData", confirmedByUser: true },
    { type: "loginResult", result: { kind: "FAILED" } }, { type: "loginResult", result: { kind: "INTERACTIVE_REQUIRED" } },
  ];
  for (const phase of sessionPhases) {
    for (const event of sessionEvents) {
      const result = transitionSession({ ...initialSessionState, phase, baseUrl: phase === "LOGGED_IN" ? "x" : null }, event);
      for (const effect of result.ok ? result.effects : []) {
        if (effect.type === "notify") codes.add(effect.code);
      }
    }
  }
  const missing = [...codes].filter((code) => !Object.hasOwn(texts.notify, code));
  expect(missing).toEqual([]);
  expect(codes.size).toBeGreaterThan(25);
});

/** D-122 / LB-40c-A Punkt 12: verallgemeinerter Text für den unklaren Klick (auch Abmeldung). */
test("D-122: Wortlaut job.click-outcome-unknown", () => {
  expect(texts.notify["job.click-outcome-unknown"]).toMatchInlineSnapshot(`"Nach dem Klick kam keine sichere Antwort (z. B. Absturz, Verbindungsfehler oder Abmeldung). Bitte in LPIS prüfen, ob du angemeldet bist."`);
});

/** LB-40c-A 1a, 15, 16, 18, 19: eigene Texte für „bleibt scharf“, zu später Start, ungeklärter Start und Grenze je Öffnung. */
test("LB-40c-A: neue Texte vorhanden und vom NEEDS_ATTENTION-Text verschieden", () => {
  for (const code of ["job.network-warning", "job.network-alarm", "job.started-too-late", "job.unclear-start", "job.opening-full",
    "opening.window-widened", "opening.anchor-estimated"]) {
    expect(texts.notify[code as keyof typeof texts.notify], code).toBeTruthy();
  }
  expect(texts.notify["job.network-warning"]).not.toBe(texts.notify["job.attention.network"]);
  expect(texts.notify["job.network-warning"]).toContain("bleibt scharf");
  expect(texts.notify["job.network-alarm"]).toContain("bleibt scharf");
});

/** PR-28 G8 (P-004): Die Grenze je Öffnung steht nur in der Konfiguration; die Texte nennen ihren Wert. */
test("G8: Texte zur Grenze je Öffnung aus maxJobsPerOpening", () => {
  const limit = String(engineConfig.maxJobsPerOpening);
  expect(texts.notify["job.opening-full"]).toContain(` ${limit} Aufträge`);
  expect(texts.jobList.openingFull).toContain(` ${limit} Aufträge`);
  const source = readFileSync("src/renderer/texte.ts", "utf8");
  expect(source).not.toMatch(/schon \d+ Aufträge/);
});

/** LB-40c-A-N4-TEXTE (UI-3-H2 §4 Punkt 3, OR-POST §2): Login-Fenster und gesperrtes Absenden, ohne Adresse. */
test("Login-Texte und session.submit-blocked: vollständig, ohne Adresse oder Session-Pfad", () => {
  const login = texts.login;
  // UI-3-ANSCHLUSS: `oidcError` verlangt `LoginTexts` der App-Session (Login-Fehler aus OIDC, int9); erst der Anschluss
  // übergibt `texts.login` an die Session, deshalb fehlte der Text bisher (Erwartung ergänzt, Regel 6).
  expect(Object.keys(login).sort()).toEqual(["blocked", "failed", "halted", "idle", "oidcError", "ok", "title"]);
  const all = [...Object.values(login), texts.notify["session.submit-blocked"]];
  for (const text of all) {
    expect(text.trim().length, text).toBeGreaterThan(0);
    expect(text, text).not.toMatch(/https?:|www\.|\.at\b|\/kdcs|\/lpis|@/i);
  }
});

/** OR-HOST §4: Ablehnungen des Hosts haben eigene Texte; die Höchstzahl kommt aus der Konfiguration. */
test("Host-Fehler opening-running, opening-passed, too-many-jobs", () => {
  expect(Object.keys(texts.jobList.errors).sort()).toEqual(["opening-passed", "opening-running", "too-many-jobs"]);
  expect(texts.jobList.errors["too-many-jobs"]).toContain(` ${String(engineConfig.maxParallelJobs)} Aufträge`);
  expect(readFileSync("src/renderer/texte.ts", "utf8")).not.toMatch(/schon \d+ Aufträge/);
});

/**
 * UI-G3 (PR-65 G-3, D-305): Im Stand ohne Übernahme des sichtbaren Logins versprechen die Session-/Login-Texte keine
 * Fortsetzung, die nur der Login-Strang leisten könnte, und nennen den tatsächlich vorhandenen Knopf.
 */
test("UI-G3: Login-Texte ohne falsche Zusage, Knopfname stimmt mit der Oberfläche überein", () => {
  const keys = ["job.attention.login", "job.session-unavailable", "session.login-failed", "session.interactive-required", "session.show-login-window", "session.hide-login-window"] as const;
  for (const key of keys) {
    const text = texts.notify[key];
    expect(text, key).not.toMatch(/meldet sich neu an|setzt den Auftrag (danach )?fort|läuft weiter|ist geöffnet/);
  }
  const button = `„${texts.app.session.openLogin}“`;
  for (const key of ["job.attention.login", "job.session-unavailable", "session.login-failed", "session.interactive-required", "session.show-login-window"] as const) {
    expect(texts.notify[key], key).toContain(button);
  }
  expect(texts.notify["job.attention.login"]).toMatch(/^Die LPIS-Anmeldung ist abgelaufen\./);
  expect(texts.notify["job.attention.login"]).toContain("endet dieser Auftrag");
  expect(texts.notify["job.session-unavailable"]).toContain("Dieser Auftrag ist beendet");
});

/**
 * LB-HOST1-G3MERGE (D-305, OR-HOST-B): Seit N4 endet eine Erholung auch, wenn die stille Anmeldung hängt oder scheitert
 * (Wartefrist 35 s, Uhrfehler) – nicht nur bei verlangter Eingabe. Der Text nennt beide Ausgänge; neue Ausgänge aus
 * N3–N5 laufen auf vorhandene Codes (keine neuen Notify-Codes ohne Text).
 */
test("LB-HOST1-G3MERGE: job.attention.login nennt auch das Scheitern der stillen Anmeldung", () => {
  expect(texts.notify["job.attention.login"]).toContain("Gelingt das nicht oder verlangt LPIS eine Eingabe, endet dieser Auftrag.");
  const manager = readFileSync("src/core/engine/session-manager.ts", "utf8");
  for (const [, code] of manager.matchAll(/this\.report\("(?:info|alarm)", "([^"]+)"\)/g)) {
    expect(texts.notify, code).toHaveProperty([code!]);
  }
});
