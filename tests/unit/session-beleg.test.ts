/**
 * LB-34-AUDIT-N6 (OR-SESSION-C §4, D-264): Was ein Logout-Beleg ist. B1 (Adapterteil), B2–B5, B7. Der Ablaufteil von
 * B1 und B6 steht in `d098-erneuerung.test.ts`, B8 in `session-zulassung.test.ts` (S8 erweitert).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ElectronPageAdapter } from "../../src/adapters/electron-page-adapter.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { courseReader, type CourseScan } from "../../src/core/lpis/course-page.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { classifyDocument, logoutEvidence } from "../../src/core/lpis/session-evidence.js";
import { deadlineAt, type Result, type SessionPort, type SessionStatus } from "../../src/core/ports.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { courseUrl, type FakeCdp } from "../gemeinsam/fake-cdp.js";
import { electronFakeTabs } from "../gemeinsam/fake-electron.js";
import { parseHtml } from "../gemeinsam/html-tree.js";

const lpis = "https://lpis.wu.ac.at";
const base = `${lpis}/kdcs/bach-s1/s1/`;
const inPrefix = `${base}DLVO?SPP=1`;
const noTable: CourseScan = { kind: "NO_TABLE" };
const reader = courseReader("fake");
const scanOf = (html: string) => reader.scan(parseHtml(html));

describe("B2/B3: positiv erkannte Dokumente (OR-SESSION-C §1)", () => {
  test.each([
    ["Keycloak-Weiterleitung (Kette)", { url: `${lpis}/kdcs/x/`, chain: [inPrefix, "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?x=1"] }, "login-document"],
    ["Ende auf Microsoft-Login", { url: "https://login.microsoftonline.com/common/oauth2/authorize" }, "login-document"],
    ["Anmeldeformular auf LPIS", { url: `${lpis}/kdcs/login/`, scan: { kind: "LOGIN_FORM" } as CourseScan }, "login-document"],
    ["Abmeldeseite im Präfix", { url: inPrefix, scan: { kind: "LOGOUT_PAGE" } as CourseScan }, "logout-document"],
    ["„Sitzung abgelaufen“ außerhalb des Präfixes", { url: `${lpis}/kdcs/ende/`, scan: { kind: "LOGOUT_PAGE" } as CourseScan }, "logout-document"],
  ] as const)("%s → LOGGED_OUT %s", (_name, response, evidence) => {
    const snapshot = classifyDocument({ expectedBase: base, scan: noTable, status: 200, ...response }, 1);
    expect(snapshot).toEqual({ kind: "LOGGED_OUT", evidence });
    expect(logoutEvidence(snapshot, 7)).toEqual({ epoch: 7, evidence });
  });

  test("Merkmale im Scan (eng, GP43 F1): Formular mit Passwort- und Benutzerfeld → LOGIN_FORM, Abmeldesatz in Überschrift/Statusbereich → LOGOUT_PAGE", () => {
    expect(scanOf('<form><input type="text" name="u"><input type="password" name="p"></form>')).toEqual({ kind: "LOGIN_FORM" });
    expect(scanOf('<form><input type="email" name="u"><input type="password" name="p"></form>')).toEqual({ kind: "LOGIN_FORM" });
    expect(scanOf("<h2>Ihre Sitzung ist abgelaufen.</h2><p>Bitte melden Sie sich erneut an.</p>")).toEqual({ kind: "LOGOUT_PAGE" });
    expect(scanOf('<div class="b3k_alert_content">Sie wurden erfolgreich abgemeldet.</div>')).toEqual({ kind: "LOGOUT_PAGE" });
    expect(scanOf("<h1>Hinweis</h1><p>Die Anmeldung ist derzeit nicht möglich.</p>")).toEqual({ kind: "NO_TABLE", page: "info" });
    expect(scanOf("<p>bitte warten</p>")).toEqual({ kind: "BUSY" });
  });

  test.each([
    ["Passwortfeld außerhalb eines Formulars", '<div><input type="text" name="u"><input type="password" name="p"></div>'],
    ["Formular nur mit Passwortfeld (kein Benutzerfeld)", '<form><input type="password" name="pin"></form>'],
    ["zitierter Abmeldesatz im Fließtext einer Hilfeseite", "<h1>Hilfe</h1><p>Erscheint „Ihre Sitzung ist abgelaufen“, melden Sie sich neu an.</p>"],
    ["zitierter Abmeldesatz in einer Hilfe-Überschrift", "<h2>Was bedeutet „Sie wurden abgemeldet“?</h2>"],
  ])("GP43 F1 negativ: %s → kein LOGIN_FORM/LOGOUT_PAGE, kein Beleg", (_name, html) => {
    const scan = scanOf(html);
    expect(["LOGIN_FORM", "LOGOUT_PAGE"]).not.toContain(scan.kind);
    expect(logoutEvidence(classifyDocument({ url: inPrefix, expectedBase: base, scan, status: 200 }, 1), 3)).toBeNull();
  });

  test("GP43 F1 negativ: Status unbekannt (null/fehlend) ist nie ein Beleg, auch nicht bei Login-Ort oder Abmeldeseite", () => {
    for (const status of [null, undefined]) {
      expect(classifyDocument({ url: "https://bach-id.wu.ac.at/realms/wu", expectedBase: base, scan: noTable, status }, 1).kind).not.toBe("LOGGED_OUT");
      expect(classifyDocument({ url: inPrefix, expectedBase: base, scan: { kind: "LOGOUT_PAGE" }, status }, 1).kind).not.toBe("LOGGED_OUT");
      expect(classifyDocument({ url: inPrefix, expectedBase: base, scan: { kind: "LOGIN_FORM" }, status }, 1).kind).not.toBe("LOGGED_OUT");
    }
  });

  test("B2 im Electron-Adapter: Weiterleitungskette über den Login-Host (CDP redirectResponse) → login-document", async () => {
    const tabs = electronFakeTabs((fake) => {
      fake.behave["Page.navigate"] = (params, cdp) => land(cdp, "http://127.0.0.1/login/keycloak/form", "<p>Anmeldung</p>", [String(params.url)]);
    });
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    const loaded = await adapter.loadAndScan(courseUrl, fixtureAdmission);
    expect(loaded).toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document" } });
  });
});

/** Fake-CDP: Navigation landet (nach Weiterleitungen `chain`) auf `url` mit einem Dokument ohne Kurstabelle. */
function land(cdp: FakeCdp, url: string, html: string, chain: string[] = [], status = 200) {
  const id = cdp.commit(url);
  cdp.emit("Network.responseReceived", { loaderId: id, frameId: "f", type: "Document", response: { status } });
  for (const [index, from] of chain.entries()) {
    cdp.emit("Network.requestWillBeSent", {
      loaderId: id, frameId: "f", type: "Document", request: { method: "GET", url: chain[index + 1] ?? url }, redirectResponse: { url: from },
    });
  }
  const document = parseHtml(html);
  cdp.dom = { document: root(...document.childNodes), submit: el("button", {}, [text("x")]) } as unknown as FakeCdp["dom"];
  queueMicrotask(() => cdp.loaded(id));
  return { frameId: "f", loaderId: id };
}

describe("B1 (Adapterteil): Pfadabweichung allein ist kein Logout", () => {
  test("LPIS-Infoseite außerhalb des Session-Präfixes → UNEXPECTED_PAGE lpis-info, ohne URL-Werte (P-003)", async () => {
    const tabs = electronFakeTabs((fake) => {
      fake.behave["Page.navigate"] = (_params, cdp) => land(cdp, "http://127.0.0.1/kdcs/info/geheim-sid/Hinweis?x=tok", "<h1>Hinweis</h1><p>Wartungsarbeiten</p>");
    });
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    const loaded = await adapter.loadAndScan(courseUrl, fixtureAdmission);
    expect(loaded).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "lpis-info" } });
    expect(JSON.stringify(loaded)).not.toMatch(/geheim|tok|kdcs/);
  });

  test("Klassen: fremder Ursprung → foreign, Status 500 → lpis-error, sonst lpis-other", () => {
    expect(classifyDocument({ url: "https://example.org/x", expectedBase: base, scan: noTable }, 1)).toEqual({ kind: "UNEXPECTED_PAGE", pageClass: "foreign" });
    expect(classifyDocument({ url: `${lpis}/kdcs/x/`, expectedBase: base, scan: noTable, status: 500 }, 1)).toEqual({ kind: "UNEXPECTED_PAGE", pageClass: "lpis-error" });
    expect(classifyDocument({ url: `${lpis}/kdcs/x/`, expectedBase: base, scan: noTable }, 1)).toEqual({ kind: "UNEXPECTED_PAGE", pageClass: "lpis-other" });
  });
});

describe("B5: nie logout-observed (Tabellentest)", () => {
  const cases: [string, PageSnapshot | null][] = [
    ["session-changed (kein Dokument)", null],
    ["Netzfehler (kein Dokument)", null],
    ["Status 500 im Präfix", classifyDocument({ url: inPrefix, expectedBase: base, scan: noTable, status: 500 }, 1)],
    ["Status 500 auf dem Login-Host", classifyDocument({ url: "https://bach-id.wu.ac.at/realms/wu", expectedBase: base, scan: noTable, status: 500 }, 1)],
    ["Status 503 mit Abmeldetext", classifyDocument({ url: inPrefix, expectedBase: base, scan: { kind: "LOGOUT_PAGE" }, status: 503 }, 1)],
    ["leere Seite im Präfix", classifyDocument({ url: inPrefix, expectedBase: base, scan: noTable, status: 200 }, 1)],
    ["Warteseite", classifyDocument({ url: inPrefix, expectedBase: base, scan: { kind: "BUSY" } }, 1)],
    ["Pfadabweichung (andere Session)", classifyDocument({ url: `${lpis}/kdcs/bach-s1/s2/DLVO`, expectedBase: base, scan: noTable }, 1)],
    ["Login-Pfad auf echtem LPIS-Host ohne Formular", classifyDocument({ url: `${lpis}/login/x`, expectedBase: base, scan: noTable }, 1)],
  ];
  test.each(cases)("%s → kein Beleg", (_name, snapshot) => {
    expect(snapshot?.kind).not.toBe("LOGGED_OUT");
    expect(logoutEvidence(snapshot, 3)).toBeNull();
  });
});

describe("B4: Beleg mit alter Epoche bewirkt nichts", () => {
  test("Login-Dokument einer Anfrage der Epoche 1, aktuelle Epoche 2 → kein Login-Start, keine Entwertung", async () => {
    let logins = 0;
    let since = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async (): Promise<Result<SessionStatus>> => {
        logins += 1;
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: `${lpis}/kdcs/i/s${logins}/`, since: since++ } };
      },
    };
    const events: string[] = [];
    const manager = new SessionManager(port, undefined, { log: (event) => events.push(event) });
    const clock = { now: () => 10 };
    await manager.ensure("job-a", deadlineAt(1000, "caller"), clock, { reason: "initial" });
    const oldEpoch = manager.epoch;
    await manager.ensure("job-a", deadlineAt(1000, "caller"), clock, {
      reason: "logout-observed", evidence: { epoch: oldEpoch, evidence: "logout-document" },
    });
    expect(logins).toBe(2);
    const stale = logoutEvidence({ kind: "LOGGED_OUT", evidence: "login-document" }, oldEpoch);
    expect(stale).not.toBeNull();
    const before = manager.epoch;
    const result = await manager.ensure("job-b", deadlineAt(1000, "caller"), clock, { reason: "logout-observed", evidence: stale! });
    expect(result.ok).toBe(true);
    expect(logins).toBe(2);
    expect(manager.epoch).toBe(before);
    expect(manager.current.phase).toBe("LOGGED_IN");
  });
});

describe("B7: Belege entstehen nur in src/core/lpis (statisch)", () => {
  const srcRoot = fileURLToPath(new URL("../../src", import.meta.url));
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(c|m)?tsx?$/.test(name) ? [path] : [];
  });
  test("Belegwerte und LOGGED_OUT-Seiten-Snapshots nur in session-evidence.ts (bzw. Typ in model.ts)", () => {
    const offenders: string[] = [];
    for (const path of files(srcRoot)) {
      const name = relative(srcRoot, path).replaceAll("\\", "/");
      const source = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      if (/["'`](login|logout)-document["'`]/.test(source) && !["core/lpis/session-evidence.ts", "core/lpis/model.ts"].includes(name)) {
        offenders.push(`${name}: Belegwert`);
      }
      // Ein Seiten-Snapshot „ausgeloggt“ (mit Beleg) wird nirgends sonst gebaut.
      if (/kind:\s*["']LOGGED_OUT["']\s*,\s*evidence/.test(source) && name !== "core/lpis/session-evidence.ts") {
        offenders.push(`${name}: LOGGED_OUT-Snapshot`);
      }
    }
    expect(offenders).toEqual([]);
    // Der Runner bildet den Beleg nur über logoutEvidence (keine eigene Epochenangabe im Beleg).
    const runner = readFileSync(join(srcRoot, "core/engine/job-runner.ts"), "utf8");
    expect(runner).toMatch(/logoutEvidence\(/);
    expect(runner).not.toMatch(/evidence:\s*\{\s*epoch/);
  });
});
