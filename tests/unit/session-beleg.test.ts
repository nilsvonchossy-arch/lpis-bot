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
import { safeLogger } from "../../src/core/engine/safe-logger.js";
import { withoutUrls } from "../../src/core/engine/describe-error.js";
import { courseReader, type CourseScan } from "../../src/core/lpis/course-page.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { classifyDocument, logoutEvidence, lpisRejectedSession, redirectStations } from "../../src/core/lpis/session-evidence.js";
import { deadlineAt, type OperationLimit, type Result, type SessionPort, type SessionStatus } from "../../src/core/ports.js";
import { boundGate, course as gateCourse } from "../gemeinsam/gate.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { courseUrl, fakeTabs, type FakeCdp } from "../gemeinsam/fake-cdp.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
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
    ["Anmeldeformular auf LPIS", { url: `${lpis}/kdcs/login/`, scan: { kind: "LOGIN_FORM" } as CourseScan }, "login-document"],
    ["Abmeldeseite im Präfix", { url: inPrefix, scan: { kind: "LOGOUT_PAGE" } as CourseScan }, "logout-document"],
    ["„Sitzung abgelaufen“ außerhalb des Präfixes", { url: `${lpis}/kdcs/ende/`, scan: { kind: "LOGOUT_PAGE" } as CourseScan }, "logout-document"],
  ] as const)("%s → LOGGED_OUT %s", (_name, response, evidence) => {
    const snapshot = classifyDocument({ admitted: true, expectedBase: base, status: 200, ...response }, 1);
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
    expect(logoutEvidence(classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan, status: 200 }, 1), 3)).toBeNull();
  });

  test("GP43 F1 negativ: Status unbekannt (null/fehlend) ist nie ein Beleg, auch nicht bei Login-Ort oder Abmeldeseite", () => {
    for (const status of [null, undefined]) {
      expect(classifyDocument({ admitted: true, url: "https://bach-id.wu.ac.at/realms/wu", expectedBase: base, scan: noTable, status }, 1).kind).not.toBe("LOGGED_OUT");
      expect(classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan: { kind: "LOGOUT_PAGE" }, status }, 1).kind).not.toBe("LOGGED_OUT");
      expect(classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan: { kind: "LOGIN_FORM" }, status }, 1).kind).not.toBe("LOGGED_OUT");
    }
  });

});

const mark = "MARK7x";
const bach = `https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?client=${mark}-q&state=${mark}-s`;
const course = `http://127.0.0.1/kdcs/i/s/DLVO?SPP=1&t=${mark}-sid`;
const errorPage = "chrome-error://chromewebdata/";
type Hop = { from: string; status: number; to: string };

/**
 * Fake-CDP: Navigation mit Weiterleitungsstationen `hops` (wie Chromium: `requestWillBeSent` mit `redirectResponse`),
 * danach Commit auf `url`. `status: null` = keine Antwort (Filterabbruch, Chromium-Fehlerseite).
 */
function land(cdp: FakeCdp, url: string, html: string, hops: Hop[] = [], status: number | null = 200, extra: (loaderId: string) => void = () => undefined) {
  const id = cdp.commit(url);
  for (const hop of hops) {
    cdp.emit("Network.requestWillBeSent", {
      loaderId: id, frameId: "f", type: "Document", request: { method: "GET", url: hop.to }, redirectResponse: { url: hop.from, status: hop.status },
    });
  }
  extra(id);
  if (status !== null) cdp.emit("Network.responseReceived", { loaderId: id, frameId: "f", type: "Document", response: { status } });
  const document = parseHtml(html);
  cdp.dom = { document: root(...document.childNodes), submit: el("button", {}, [text("x")]) } as unknown as FakeCdp["dom"];
  queueMicrotask(() => cdp.loaded(id));
  return { frameId: "f", loaderId: id };
}

async function electronLoad(navigate: (cdp: FakeCdp) => unknown, limit?: OperationLimit) {
  const events: { event: string; data?: unknown }[] = [];
  const tabs = electronFakeTabs((fake) => {
    fake.autoLoad = false;
    fake.behave["Page.navigate"] = (_params, cdp) => navigate(cdp);
  });
  const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event, data) => events.push({ event, data }) }, "fake");
  const loaded = await adapter.loadAndScan(course, fixtureAdmission, limit);
  return { loaded, events };
}

/**
 * GP45 R2: echter Electron-Abbruch – Chromium meldet die Stationen (`requestWillBeSent`, beim Redirect mit
 * `redirectResponse`), der Netzfilter bricht ab, `Page.navigate` antwortet mit `errorText`; kein Commit, kein DOM.
 */
function blocked(cdp: FakeCdp, hops: Hop[], options: { loaderInAnswer?: boolean; errorText?: string; loaderId?: string } = {}) {
  const loaderId = options.loaderId ?? "lnav";
  cdp.emit("Network.requestWillBeSent", { loaderId, frameId: "f", type: "Document", request: { method: "GET", url: hops[0]?.from ?? course } });
  for (const hop of hops) {
    cdp.emit("Network.requestWillBeSent", {
      loaderId, frameId: "f", type: "Document", request: { method: "GET", url: hop.to }, redirectResponse: { url: hop.from, status: hop.status },
    });
  }
  return { frameId: "f", ...(options.loaderInAnswer === false ? {} : { loaderId }), errorText: options.errorText ?? "net::ERR_BLOCKED_BY_CLIENT" };
}

describe("OR-SESSION-D (D1–D7): login-document aus der LPIS-Weiterleitung", () => {
  test("D1/E3 (GP45 R2): LPIS 302 → bach-id, Netzfilter bricht ab, Page.navigate mit errorText und loaderId, kein Commit, kein DOM → login-document", async () => {
    const { loaded, events } = await electronLoad((cdp) => blocked(cdp, [{ from: course, status: 302, to: bach }]));
    expect(loaded).toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" } });
    expect(events.map((entry) => entry.event)).toContain("adapter.evidence-without-document");
    expect(events.map((entry) => entry.event)).not.toContain("navigation.no-loader-id");
  });

  test("E2 (Adapter, OR-SESSION-E): derselbe Abbruch ohne loaderId → kein Beleg, session-suspect, Zähler navigation.no-loader-id", async () => {
    const { loaded, events } = await electronLoad((cdp) => blocked(cdp, [{ from: course, status: 302, to: bach }], { loaderInAnswer: false }));
    expect(loaded).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" } });
    const counted = events.filter((entry) => entry.event === "navigation.no-loader-id");
    expect(counted).toEqual([{ event: "navigation.no-loader-id", data: { outcome: "failed", error: "Page.navigate: net::ERR_BLOCKED_BY_CLIENT", count: 1 } }]);
  });

  test("D1 (GP45 R2): Zeitüberschreitung ohne DOMContentLoaded nach LPIS 302 → bach-id → login-document; ohne Stationen bleibt es ein Fehler", async () => {
    const hang = (cdp: FakeCdp, hops: Hop[]) => {
      const answer = blocked(cdp, hops);
      return { frameId: answer.frameId, loaderId: answer.loaderId };
    };
    const limit: OperationLimit = { budgetMs: 40, reason: "caller" };
    expect((await electronLoad((cdp) => hang(cdp, [{ from: course, status: 302, to: bach }]), limit)).loaded)
      .toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" } });
    const plain = await electronLoad((cdp) => hang(cdp, []), limit);
    expect(plain.loaded.ok).toBe(false);
  });

  test("D1 (GP45 R2): errorText ohne belegende Stationen bleibt io (mit und ohne loaderId)", async () => {
    for (const loaderInAnswer of [true, false]) {
      const plain = await electronLoad((cdp) => blocked(cdp, [{ from: course, status: 302, to: `https://example.org/${mark}` }], { loaderInAnswer }));
      expect(plain.loaded).toEqual({ ok: false, error: { code: "io", details: "Page.navigate: net::ERR_BLOCKED_BY_CLIENT" } });
    }
  });

  test("E1 (Adapter, GP46 R1-Rest): Abbruch ohne loaderId, die alte Seite navigiert sich selbst an dieselbe URL und erhält 302 → bach-id → kein Beleg, session-suspect", async () => {
    // Die Selbstnavigation (eigener Loader „lalt“, gleiche Adresse) ist die einzige beobachtete Anfrage; N10 hätte sie zugeordnet.
    const { loaded } = await electronLoad((cdp) => {
      blocked(cdp, [{ from: course, status: 302, to: bach }], { loaderId: "lalt" });
      return { frameId: "f", errorText: "net::ERR_ABORTED" };
    });
    expect(loaded).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" } });
  });

  test("LB-34-T1 (PR-57b H1′, Mutation N7): Dokument geladen nach LPIS 302 → bach-id, DOM-Scan wirft (Runtime.evaluate) → login-document aus den Stationen des zugelassenen Loaders", async () => {
    const scanFails = async (hops: Hop[]) => {
      const events: { event: string; data?: unknown }[] = [];
      const tabs = electronFakeTabs((fake) => {
        fake.autoLoad = false;
        fake.behave["Page.navigate"] = (_params, cdp) => land(cdp, errorPage, "<p>x</p>", hops, null);
        fake.behave["Runtime.evaluate"] = () => { throw new Error(`Protocol error (Runtime.evaluate): kaputt ${mark}`); };
      });
      const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, { log: (event, data) => events.push({ event, data }) }, "fake");
      return { loaded: await adapter.loadAndScan(course, fixtureAdmission), events };
    };
    const { loaded, events } = await scanFails([{ from: course, status: 302, to: bach }]);
    expect(loaded).toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" } });
    expect(events).toContainEqual({ event: "adapter.evidence-without-document", data: { outcome: "scan-failed" } });
    // Gegenstück: ohne belegende Stationen bleibt ein gescheiterter Scan ein Fehler (kein Beleg aus dem Nichts).
    const plain = await scanFails([]);
    expect(plain.loaded.ok).toBe(false);
  });

  test("D2: LPIS 302 → LPIS 302 → bach-id → login-document", async () => {
    const hop = "http://127.0.0.1/kdcs/i/s/start";
    const { loaded } = await electronLoad((cdp) => land(cdp, errorPage, "<p>x</p>", [{ from: course, status: 302, to: hop }, { from: hop, status: 301, to: bach }], null));
    expect(loaded).toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" } });
  });

  test("D3: LPIS 302 → fremder Host → bach-id → kein Beleg, unexpected-page", async () => {
    const other = `https://example.org/hop?x=${mark}`;
    const { loaded } = await electronLoad((cdp) => land(cdp, errorPage, "<p>x</p>", [{ from: course, status: 302, to: other }, { from: other, status: 302, to: bach }], null));
    expect(loaded).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "foreign" } });
  });

  test("D4: Zwischenhalt LPIS 302 → bach-id 302 → LPIS 200 → login-document mit loginHostLoaded (Filterfehler, laut im Runner)", async () => {
    const fresh = "http://127.0.0.1/kdcs/i/s9/";
    const { loaded } = await electronLoad((cdp) => land(cdp, fresh, "<h1>Studium</h1>", [{ from: course, status: 302, to: bach }, { from: bach, status: 302, to: fresh }], 200));
    expect(loaded).toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document", loginHostLoaded: true, via: "navigation" } });
  });

  test("D5: gleiche Kette wie D1 aus einer Anfrage der alten Epoche → kein Beleg, nichts entwertet, kein Login", async () => {
    let logins = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async (): Promise<Result<SessionStatus>> => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${lpis}/kdcs/i/s${++logins}/`, since: logins } }),
    };
    const manager = new SessionManager(port);
    const clock = { now: () => 10 };
    await manager.ensure("job-a", deadlineAt(1000, "caller"), clock, { reason: "initial" });
    const old = manager.epoch;
    await manager.ensure("job-a", deadlineAt(1000, "caller"), clock, { reason: "logout-observed", evidence: { epoch: old, evidence: "logout-document" } });
    const snapshot = classifyDocument({ admitted: true, url: errorPage, stations: redirectStations([{ from: inPrefix, status: 302, to: bach }], base), status: null, expectedBase: base, scan: noTable }, 1);
    expect(snapshot.kind).toBe("LOGGED_OUT");
    const before = { epoch: manager.epoch, logins };
    await manager.ensure("job-b", deadlineAt(1000, "caller"), clock, { reason: "logout-observed", evidence: logoutEvidence(snapshot, old)! });
    expect({ epoch: manager.epoch, logins }).toEqual(before);
    expect(manager.current.phase).toBe("LOGGED_IN");
  });

  test("D6: Weiterleitung auf bach-id aus Unterressource bzw. Unterrahmen → kein Beleg", async () => {
    // GP45 R3: derselbe Loader wie das Ergebnis; nur Typ bzw. Rahmen unterscheiden sich (oder `frameId` fehlt).
    for (const event of [
      { frameId: "f", type: "Script" },
      { frameId: "sub", type: "Document" },
      { type: "Document" },
    ]) {
      const { loaded } = await electronLoad((cdp) => land(cdp, course, "<p>leer</p>", [], 200, (loaderId) => {
        cdp.emit("Network.requestWillBeSent", { loaderId, ...event, request: { method: "GET", url: bach }, redirectResponse: { url: course, status: 302 } });
      }));
      expect(loaded.ok && loaded.value.kind).not.toBe("LOGGED_OUT");
    }
    expect(lpisRejectedSession(redirectStations([{ from: inPrefix, status: 302, to: bach }], base))).toBe(true);
  });

  test("D7 (P-003): Snapshot und Adapter-Log bei D1/D4 ohne URL-, Query- oder Location-Werte", async () => {
    const fresh = `http://127.0.0.1/kdcs/i/${mark}-new/`;
    for (const navigate of [
      (cdp: FakeCdp) => land(cdp, errorPage, "<p>x</p>", [{ from: course, status: 302, to: bach }], null),
      (cdp: FakeCdp) => land(cdp, fresh, "<h1>x</h1>", [{ from: course, status: 302, to: bach }, { from: bach, status: 302, to: fresh }], 200),
      (cdp: FakeCdp) => blocked(cdp, [{ from: course, status: 302, to: bach }], { errorText: `net::ERR_BLOCKED_BY_CLIENT at ${bach}` }),
    ]) {
      const { loaded, events } = await electronLoad(navigate);
      expect(loaded.ok && loaded.value.kind).toBe("LOGGED_OUT");
      expect(JSON.stringify(loaded)).not.toContain(mark);
      expect(JSON.stringify(events)).not.toContain(mark);
      expect(JSON.stringify(loaded)).not.toMatch(/bach-id|kdcs|https?:/);
    }
  });

  test("D7 (GP45 R4): Fehlerpfad mit Markerwerten – errorText und Ausnahmetexte erreichen Ergebnis und Log nur als Klasse", async () => {
    const failed = await electronLoad((cdp) => blocked(cdp, [], { errorText: `net::ERR_NAME_NOT_RESOLVED at ${course}` }));
    expect(failed.loaded).toEqual({ ok: false, error: { code: "io", details: "Page.navigate: net::ERR_NAME_NOT_RESOLVED" } });
    const odd = await electronLoad((cdp) => blocked(cdp, [], { errorText: `Fehler bei ${course}` }));
    expect(odd.loaded).toEqual({ ok: false, error: { code: "io", details: "Page.navigate: other" } });
    // Ausnahme mit Adresse im Text (z. B. abgelehntes Page.navigate) → Log ohne Adresswerte.
    const thrown = await electronLoad(() => { throw new Error(`Navigation to ${course} failed`); });
    // GP46 R4-Rest: relative Location/Pfade und Query-Werte in Freitext.
    const relative = await electronLoad(() => { throw new Error(`Weiterleitung auf /kdcs/${mark}-node/x/?code=${mark}-c&state=${mark}-s abgebrochen`); });
    const query = await electronLoad(() => { throw new Error(`Abbruch bei DLVO?SPP=${mark} und &state=${mark}-s`); });
    for (const result of [failed, odd, thrown, relative, query]) {
      expect(JSON.stringify(result.loaded)).not.toContain(mark);
      expect(JSON.stringify(result.events)).not.toContain(mark);
    }
  });

  test("D7 (GP46 R4-Rest): Logger-Freitext ohne Pfade, Query-Werte und Adressen; gewöhnlicher Text bleibt", () => {
    const seen: unknown[] = [];
    const logger = safeLogger({ log: (_event, fields) => seen.push(fields) })!;
    logger.log("x", { a: `Location: /kdcs/${mark}/s/?code=${mark}`, b: `https://lpis.wu.ac.at/${mark}`, c: `seite?x=${mark}&y=${mark}`, n: 3, d: "Page.navigate: net::ERR_ABORTED" });
    expect(JSON.stringify(seen)).not.toContain(mark);
    expect(seen[0]).toMatchObject({ n: 3, d: "Page.navigate: net::ERR_ABORTED" });
    expect(withoutUrls("Vorgang abgebrochen: budget (40 ms)")).toBe("Vorgang abgebrochen: budget (40 ms)");
  });

  test("Regel: erste Station nicht von LPIS, Status kein 3xx, Ende vor dem Verlassen → kein Beleg", () => {
    const st = (from: string, status: number, to: string) => redirectStations([{ from, status, to }], base)[0]!;
    expect(lpisRejectedSession([st(bach, 302, inPrefix)])).toBe(false);
    expect(lpisRejectedSession([st(inPrefix, 200, bach)])).toBe(false);
    expect(lpisRejectedSession([st(inPrefix, 302, `${lpis}/kdcs/x/`)])).toBe(false);
    expect(lpisRejectedSession([])).toBe(false);
    expect(lpisRejectedSession([st(inPrefix, 307, "https://login.microsoftonline.com/common")])).toBe(true);
  });
});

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
    expect(classifyDocument({ admitted: true, url: "https://example.org/x", expectedBase: base, scan: noTable }, 1)).toEqual({ kind: "UNEXPECTED_PAGE", pageClass: "foreign" });
    expect(classifyDocument({ admitted: true, url: `${lpis}/kdcs/x/`, expectedBase: base, scan: noTable, status: 500 }, 1)).toEqual({ kind: "UNEXPECTED_PAGE", pageClass: "lpis-error" });
    expect(classifyDocument({ admitted: true, url: `${lpis}/kdcs/x/`, expectedBase: base, scan: noTable }, 1)).toEqual({ kind: "UNEXPECTED_PAGE", pageClass: "lpis-other" });
  });
});

describe("B5: nie logout-observed (Tabellentest)", () => {
  const cases: [string, PageSnapshot | null][] = [
    ["session-changed (kein Dokument)", null],
    ["Netzfehler (kein Dokument)", null],
    ["Status 500 im Präfix", classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan: noTable, status: 500 }, 1)],
    ["Status 500 auf dem Login-Host", classifyDocument({ admitted: true, url: "https://bach-id.wu.ac.at/realms/wu", expectedBase: base, scan: noTable, status: 500 }, 1)],
    ["Status 503 mit Abmeldetext", classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan: { kind: "LOGOUT_PAGE" }, status: 503 }, 1)],
    ["leere Seite im Präfix", classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan: noTable, status: 200 }, 1)],
    ["Warteseite", classifyDocument({ admitted: true, url: inPrefix, expectedBase: base, scan: { kind: "BUSY" } }, 1)],
    ["Pfadabweichung (andere Session)", classifyDocument({ admitted: true, url: `${lpis}/kdcs/bach-s1/s2/DLVO`, expectedBase: base, scan: noTable }, 1)],
    ["Login-Pfad auf echtem LPIS-Host ohne Formular", classifyDocument({ admitted: true, url: `${lpis}/login/x`, expectedBase: base, scan: noTable }, 1)],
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

/** Uhr, deren erster Wartepunkt (BUSY-Takt des Gates) eine Selbstnavigation der Warteseite auslöst. */
class SelfNavClock extends JumpClock {
  onSleep: (() => void) | undefined;
  override async sleepUntil(deadline: number, signal?: AbortSignal): Promise<void> {
    const run = this.onSleep;
    this.onSleep = undefined;
    run?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return super.sleepUntil(deadline, signal);
  }
}

describe("GP45 R1: Beleg nur vom zugelassenen Loader", () => {
  // OR-SESSION-E: ohne Zuordnung `session-suspect` (vorher in N10 die Seitenklasse); in beiden Fällen kein Beleg.
  const selfNavigations: [string, (cdp: FakeCdp) => unknown, string][] = [
    ["LPIS 302 → bach-id, Fehlerseite ohne Status", (cdp) => land(cdp, errorPage, "<p>x</p>", [{ from: course, status: 302, to: bach }], null), "session-suspect"],
    ["200-Anmeldeformular auf LPIS", (cdp) => land(cdp, "http://127.0.0.1/kdcs/login/", '<form><input type="text" name="u"><input type="password" name="p"></form>', [], 200), "session-suspect"],
  ];

  test.each(selfNavigations)("Adapter: Warteseite navigiert selbst (%s) → scan liefert UNEXPECTED_PAGE, kein LOGGED_OUT", async (_name, selfNav, pageClass) => {
    const tabs = electronFakeTabs((fake) => {
      fake.autoLoad = false;
      fake.behave["Page.navigate"] = (_params, cdp) => land(cdp, course, "<p>Bitte warten …</p>");
    });
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    expect(await adapter.loadAndScan(course, fixtureAdmission)).toEqual({ ok: true, value: { kind: "BUSY" } });
    // Gegenstück: derselbe zugelassene Loader bleibt belegfähig.
    expect(await adapter.scan()).toEqual({ ok: true, value: { kind: "BUSY" } });
    selfNav(tabs.entries[0]!.fake);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await adapter.scan()).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass } });
  });

  test.each(selfNavigations)("Ablauf (A geschützt, B Warteseite → Selbstnavigation: %s): Gate liefert keinen Beleg, kein Login, Epoche gleich", async (_name, selfNav) => {
    const clock = new SelfNavClock(1000);
    const tabs = electronFakeTabs((fake) => {
      fake.autoLoad = false;
      fake.behave["Page.navigate"] = (_params, cdp) => {
        // Erst nach dem zugelassenen Load: Beim nächsten Wartetakt des Gates navigiert die Warteseite selbst.
        clock.onSleep = () => selfNav(cdp);
        return land(cdp, course, "<p>Bitte warten …</p>");
      };
    });
    const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
    const gate = boundGate(adapter, clock, { fireAt: 1100 }).gate;
    let logins = 0;
    const port: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      silentLogin: async (): Promise<Result<SessionStatus>> => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${lpis}/kdcs/i/s${++logins}/`, since: logins } }),
    };
    const manager = new SessionManager(port);
    // Eigene Uhr für die Session (deren Wecker darf die Gate-Uhr nicht vorstellen).
    const sessionClock = new JumpClock(1000);
    await manager.ensure("job-b", deadlineAt(2000, "caller"), sessionClock, { reason: "initial" });
    manager.enterProtection("job-a", sessionClock.now() + 60);
    const epoch = manager.epoch;
    const result = await gate.load(gateCourse(course, epoch), "prep", deadlineAt(1050, "caller"));
    expect(result).toMatchObject({ ok: true, value: { kind: "UNEXPECTED_PAGE" } });
    const evidence = logoutEvidence(result.ok ? result.value : null, epoch);
    expect(evidence).toBeNull();
    expect({ epoch: manager.epoch, logins }).toEqual({ epoch, logins: 1 });
  });
});

describe("GP45 R1/R2 im Playwright-Adapter (gleiche CdpTab-Logik)", () => {
  test("Selbstnavigation nach Warteseite → UNEXPECTED_PAGE; Filterabbruch mit errorText nach LPIS 302 → bach-id → login-document", async () => {
    const tabs = fakeTabs((fake) => {
      fake.autoLoad = false;
      fake.behave["Page.navigate"] = (_params, cdp) => land(cdp, course, "<p>Bitte warten …</p>");
    });
    const adapter = new PlaywrightPageAdapter(tabs.first, undefined, "fake", tabs.options);
    expect(await adapter.loadAndScan(course, fixtureAdmission)).toEqual({ ok: true, value: { kind: "BUSY" } });
    land(tabs.tabs[0]!.fake, errorPage, "<p>x</p>", [{ from: course, status: 302, to: bach }], null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await adapter.scan()).toEqual({ ok: true, value: { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" } });
    tabs.tabs[0]!.fake.behave["Page.navigate"] = (_params, cdp) => blocked(cdp, [{ from: course, status: 302, to: bach }]);
    expect(await adapter.loadAndScan(course, fixtureAdmission)).toEqual({ ok: true, value: { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" } });
  });
});

describe("OR-SESSION-E E6/E7: Beleg nur mit bestätigter Zuordnung", () => {
  test("E6 (statisch): keine Zuordnung über Adressvergleich in CdpTab.navigate; Beleg nur aus dem loaderId der Antwort", () => {
    const srcRoot = fileURLToPath(new URL("../../src", import.meta.url));
    const source = readFileSync(join(srcRoot, "adapters", "cdp-operation.ts"), "utf8");
    const navigate = source.slice(source.indexOf("async navigate("), source.indexOf("async evaluate<"));
    expect(navigate).not.toMatch(/event\.url|requested\.size|URL\.parse\(url\)/);
    expect(navigate).toMatch(/response\?\.loaderId && frameId \? \{ frameId, loaderId: response\.loaderId \} : null/);
    for (const adapter of ["electron-page-adapter.ts", "playwright-page-adapter.ts"]) {
      const text = readFileSync(join(srcRoot, "adapters", adapter), "utf8");
      // Beleg im Fehlerausgang nur über den bestätigten Loader; beobachtete Loader nur für den Verdacht.
      expect(text).toMatch(/outcome\.own\.document !== null\) \{\s*const evidence = evidenceFromRedirects\(stationsOf\(outcome\.own\.document\.loaderId\), true\)/);
      expect(text).not.toMatch(/evidenceFromRedirects\([^)]*observed/);
    }
  });

  test("E7 (Eigenschaft): zufällige Abbrüche mit/ohne loaderId und Selbstnavigationen – LOGGED_OUT nur mit loaderId des abweisenden Loaders", async () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const failures: string[] = [];
    for (let run = 0; run < 60; run++) {
      const ownRejects = random() < 0.5;
      const loaderInAnswer = random() < 0.5;
      const selfNav = random() < 0.5;
      const selfRejects = random() < 0.5;
      const { loaded } = await electronLoad((cdp) => {
        if (selfNav) blocked(cdp, [{ from: course, status: 302, to: selfRejects ? bach : `https://example.org/x` }], { loaderId: "lself" });
        blocked(cdp, ownRejects ? [{ from: course, status: 302, to: bach }] : [], { loaderId: "lnav" });
        return { frameId: "f", ...(loaderInAnswer ? { loaderId: "lnav" } : {}), errorText: "net::ERR_BLOCKED_BY_CLIENT" };
      });
      const evidence = loaded.ok && loaded.value.kind === "LOGGED_OUT";
      if (evidence !== (loaderInAnswer && ownRejects)) failures.push(`Lauf ${run}: Beleg=${evidence} loaderId=${loaderInAnswer} eigene Abweisung=${ownRejects} Selbstnavigation=${selfNav}/${selfRejects}`);
    }
    expect(failures).toEqual([]);
  });
});
