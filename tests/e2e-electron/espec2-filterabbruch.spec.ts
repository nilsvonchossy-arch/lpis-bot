import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { startExpiringFake } from "./espec2/fake-ablauf.js";
import type { Espec2Result } from "./espec2/haupt.cjs";

/**
 * LB-ESPEC2 (D-273; D-269 D1, GP45 R2; OR-SESSION-E E2/E3): Session-Ablauf im **echten Electron**. LPIS (Fake auf
 * 127.0.0.1) weist die Kurs-Anfrage der abgelaufenen Session per 302 auf einen Login-Host der festen Liste ab, der
 * Kurs-Tab-Filter bricht die Weiterleitung ab (`ERR_BLOCKED_BY_CLIENT`). Der echte `ElectronPageAdapter` muss die
 * Abweisung trotzdem erkennen, und der Einzelauftrag erholt sich automatisch (AC-11): zweiter stiller Login, REGISTERED.
 *
 * Läuft nur in CI (Electron, P-008) im Schritt „Electron-Specs“ mit `ELECTRON_ADAPTER_E2E=1` (oder einzeln mit
 * `ELECTRON_SESSION_E2E=1`). Braucht keinen angeschlossenen Host: Die Spec startet einen eigenen Test-Hauptprozess
 * (`espec2/haupt.cts`), den sie vorher in einen Testbau übersetzt; die App lädt ihn nie.
 *
 * Messauftrag D-271: Der Zähler `navigation.no-loader-id` wird als Artefakt ausgegeben
 * (`test-results/espec2/navigation-zaehler-<Plattform>.json`, nur Zahlen und Klassen) und im Log gedruckt.
 */
test.skip(!process.env.ELECTRON_ADAPTER_E2E && !process.env.ELECTRON_SESSION_E2E, "Nur in CI mit ELECTRON_ADAPTER_E2E=1 (Electron, P-008)");
test.setTimeout(5 * 60 * 1000);

const repo = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

test.beforeAll(() => {
  // Testbau des Hauptprozesses (tsc aus dem Projekt, kein neues Paket); Ausgabe unter /test-results (git-ignoriert).
  execFileSync(process.execPath, [repo("node_modules/typescript/bin/tsc"), "-p", repo("tests/e2e-electron/espec2/tsconfig.json")], { stdio: "inherit" });
});

test("D1/E2/E3: LPIS 302 → Login-Host, Filter bricht ab → Abweisung erkannt, Einzelauftrag erholt sich (AC-11), REGISTERED", async ({}, testInfo) => {
  const fake = await startExpiringFake();
  let result: Espec2Result | null = null;
  try {
    const application = await electron.launch({
      args: [repo("test-results/espec2-build/tests/e2e-electron/espec2/haupt.cjs")],
      env: { ...process.env, ESPEC2_BASE: fake.baseUrl, PLATZHIRSCH_TESTNETZ: "sperren" },
    });
    try {
      result = await application.evaluate(async () => (globalThis.__espec2Result ? await globalThis.__espec2Result : null));
    } finally {
      await application.close();
    }
  } finally {
    await fake.close();
  }
  const counters = fake.counters();
  const posts = fake.getRequests().filter((entry) => entry.method === "POST" && entry.path.includes("DLVO")).length;
  expect(result, "Testhauptprozess lieferte kein Ergebnis").not.toBeNull();
  const run = result!;
  const path = run.noLoaderId.total === 0 ? "E3-login-document" : "E2-session-suspect";

  // Artefakt (D-271) und Log: nur Zahlen, Klassen und Ereignisnamen (P-003).
  const measurement = {
    platform: process.platform, path, noLoaderId: run.noLoaderId, phase: run.phase, phases: run.phases, error: run.error,
    logins: run.logins, loginReasons: run.loginReasons, evidence: run.evidence, suspect: run.suspect,
    filter: { allowedLoopback: run.filter.allowedLoopback, appRuleAllowed: run.filter.appRuleAllowed, blocked: run.filter.blocked },
    server: { ...counters, posts }, notices: run.notices,
    // LB-ESPEC3: Ereigniszähler des Kerns und Adapters (nur Ereignisnamen und Zahlen), damit ein Stillstand vor der ersten
    // Navigation (z. B. `adapter.cdp-unavailable`) im Artefakt sichtbar ist.
    events: run.events,
  };
  const out = repo(`test-results/espec2/navigation-zaehler-${process.platform}.json`);
  mkdirSync(repo("test-results/espec2"), { recursive: true });
  writeFileSync(out, `${JSON.stringify(measurement, null, 2)}\n`);
  await testInfo.attach("navigation-zaehler", { path: out, contentType: "application/json" });
  console.log(`LB-ESPEC2 ${JSON.stringify(measurement)}`);

  // Lauf ohne Fehler und ohne Zeitgrenze.
  expect(run.error).toBeNull();
  // Die abgelaufene Session hat LPIS (Fake) tatsächlich per 302 auf den Login-Host abgewiesen.
  expect(counters.expiredRedirects).toBeGreaterThanOrEqual(1);
  // Der Filter hat genau diese Weiterleitung im Hauptrahmen abgebrochen; die unveränderte App-Regel hätte nichts
  // außerhalb des Fakes zugelassen (P-001).
  expect(run.filter.blocked).toContainEqual({ hostClass: "login", resourceType: "mainFrame", method: "GET" });
  expect(run.filter.appRuleAllowed).toBe(0);
  // Erkannt: mit loaderId als Beleg `login-document` (E3, Login mit Beleg), ohne loaderId als `session-suspect` (E2).
  // Der Login-Grund `logout-observed` entsteht nur aus einem angenommenen Beleg derselben Epoche (SessionManager.reasonFor).
  if (path === "E3-login-document") {
    expect(run.loginReasons).toEqual(["initial", "logout-observed"]);
    expect(run.suspect).toEqual([]);
  } else {
    expect(run.suspect.length).toBeGreaterThanOrEqual(1);
    expect(run.loginReasons).toEqual(["initial", "planned"]);
  }
  // AC-11: automatisch erholt – genau zwei stille Logins, die zweite Session lädt und klickt einmal, REGISTERED.
  expect(run.logins).toBe(2);
  expect(counters.courseRequestsPerSession).toHaveLength(2);
  expect(counters.courseRequestsPerSession[1]).toBeGreaterThanOrEqual(1);
  expect(counters.otherSessionRequests).toBe(0);
  expect(posts).toBe(1);
  expect(run.phase).toBe("REGISTERED");
});
