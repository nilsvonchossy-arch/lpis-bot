import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { createElectronSession as CreateElectronSession, LoginTexts } from "../../src/main/session-electron.cjs";
import * as exploration from "../../src/main/exploration-policy.js";
import * as policy from "../../src/main/login-policy.js";

/**
 * UI-3-H2 (OR-SHELL §2): Session der App mit Fake-Electron (Electron nur in CI, P-008). Das Modul wird wie die Erkundung
 * gebündelt (`electron` extern) und mit einem Fake-`require` geladen.
 */
type Handler = (details: Details, respond: (result: { cancel: boolean }) => void) => void;
interface Details { url: string; method: string; resourceType: string; webContentsId?: number }

const lpis = "https://lpis.wu.ac.at";
const root = `${lpis}/kdcs/bach-s12/A1B2C3/`;
const marker = "GEHEIM9z";
const texts: LoginTexts = { title: "Login", halted: "angehalten", blocked: "blockiert", idle: "ruhig", ok: "OK", failed: "fehlgeschlagen" };

let nextId = 1;
class FakeContents extends EventEmitter {
  readonly id = nextId++;
  readonly loaded: string[] = [];
  readonly executeJavaScript = vi.fn();
  readonly executeJavaScriptInIsolatedWorld = vi.fn();
  destroyed = false;
  openHandler: ((details: { url: string }) => { action: string }) | undefined;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) { this.openHandler = handler; }
  async loadURL(url: string) { this.loaded.push(url); }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; }
}
class FakeWindow extends EventEmitter {
  static all: FakeWindow[] = [];
  readonly webContents = new FakeContents();
  readonly titles: string[] = [];
  readonly views: FakeView[] = [];
  destroyed = false;
  constructor(readonly options: Record<string, unknown>) {
    super();
    FakeWindow.all.push(this);
  }
  removeMenu() {}
  setTitle(title: string) { this.titles.push(title); }
  getContentSize() { return [900, 720]; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
  focus() {}
  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
  }
  readonly contentView = { addChildView: (view: FakeView) => void this.views.push(view) };
}
class FakeView {
  readonly webContents = new FakeContents();
  constructor(readonly options: Record<string, unknown>) {}
  setBounds() {}
}

const electron = {
  handler: undefined as Handler | undefined,
  showMessageBox: vi.fn(async () => ({ response: 0 })),
};
const fakeSession = {
  webRequest: { onBeforeRequest: (handler: Handler) => { electron.handler = handler; } },
  getUserAgent: () => "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Platzhirsch/0.1 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36",
  setUserAgent: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
  setPermissionRequestHandler: vi.fn(),
  on: vi.fn(),
};
const electronModule = {
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  dialog: { showMessageBox: electron.showMessageBox },
  session: { fromPartition: vi.fn(() => fakeSession) },
};

let loaded: typeof CreateElectronSession | undefined;
async function load(): Promise<typeof CreateElectronSession> {
  if (loaded) return loaded;
  const entry = fileURLToPath(new URL("../../src/main/session-electron.cts", import.meta.url));
  const bundled = await build({
    configFile: false, logLevel: "silent",
    build: { write: false, minify: false, lib: { entry, formats: ["cjs"] }, rolldownOptions: { external: ["electron", /^node:/] } },
  });
  const result = Array.isArray(bundled) ? bundled[0] : bundled;
  const chunk = "output" in result ? result.output.find((item) => item.type === "chunk") : undefined;
  if (!chunk) throw new Error("Bündel fehlt");
  const exports: { createElectronSession?: typeof CreateElectronSession } = {};
  const require = createRequire(import.meta.url);
  new Script(chunk.code).runInNewContext({
    URL, Error, Promise, exports,
    // Zeitgeber über den aktuellen globalen Stand (Fake-Timer greifen).
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    require: (name: string) => name === "electron" ? electronModule : require(name),
  });
  if (!exports.createElectronSession) throw new Error("createElectronSession fehlt");
  loaded = exports.createElectronSession;
  return loaded;
}

/** Eine Anfrage durch den Netzfilter schicken; `true` = durchgelassen. */
function request(details: Details): boolean {
  let cancel: boolean | undefined;
  electron.handler?.(details, (result) => { cancel = result.cancel; });
  if (cancel === undefined) throw new Error("Filter hat nicht entschieden");
  return !cancel;
}
/** Hauptschritt eines Fensters: Filter, bei Erfolg `did-navigate` mit Status. */
function step(contents: FakeContents, url: string, status = 302): boolean {
  const allowed = request({ url, method: "GET", resourceType: "mainFrame", webContentsId: contents.id });
  if (allowed) contents.emit("did-navigate", {}, url, status);
  return allowed;
}
const lastWindow = () => {
  const window = FakeWindow.all.at(-1);
  if (!window) throw new Error("kein Fenster");
  return window;
};

let logs: { event: string; fields: unknown }[] = [];
let now = 1_000;
let clockMs = 0;
let submitEvents: { webContentsId: number; reason: string }[] = [];
async function setup() {
  const create = await load();
  logs = [];
  submitEvents = [];
  clockMs = 10_000;
  return create({
    texts, now: () => now, nowMs: () => clockMs, logger: { log: (event, fields) => void logs.push({ event, fields }) },
    onSubmitBlocked: (event) => void submitEvents.push(event),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWindow.all = [];
  electron.showMessageBox.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("SessionPort im versteckten Fenster", () => {
  test("check: LPIS leitet zur Session-Wurzel → LOGGED_IN mit sauberer Wurzel; Fenster versteckt, ohne Preload, nichts injiziert", async () => {
    const session = await setup();
    const pending = session.port.check();
    const window = lastWindow();
    const contents = window.webContents;
    expect(window.options.show).toBe(false);
    expect(window.options.webPreferences).toEqual({ session: fakeSession, sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(contents.loaded).toEqual([`${lpis}/lpis`]);
    expect(step(contents, `${lpis}/lpis`)).toBe(true);
    expect(step(contents, root, 200)).toBe(true);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root, since: 1_000 } });
    expect(window.destroyed).toBe(true);
    expect(contents.executeJavaScript).not.toHaveBeenCalled();
    expect(contents.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
    expect(session.blocked()).toEqual([]);
  });

  test("check: Weiterleitung zum Login → LOGGED_OUT, der Login-Host wird nicht geladen und nicht als gesperrt gezählt", async () => {
    const session = await setup();
    const pending = session.port.check();
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    expect(step(contents, "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?x=1")).toBe(false);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_OUT" } });
    expect(session.blocked()).toEqual([]);
  });

  test("silentLogin: SSO über Keycloak und Microsoft mit OIDC-Rückleitung → LOGGED_IN; code/state nie im Protokoll", async () => {
    const session = await setup();
    const pending = session.port.silentLogin();
    const contents = lastWindow().webContents;
    for (const url of [
      `${lpis}/lpis`,
      "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?client_id=lpis",
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1",
      `${root}?code=${marker}&state=${marker}&session_state=${marker}`,
    ]) expect(step(contents, url, url.startsWith(root) ? 200 : 302)).toBe(true);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root, since: 1_000 } });
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(JSON.stringify(logs)).not.toContain("kdcs");
  });

  test("silentLogin: Login-Seite wartet auf Eingabe → nach der Ruhefrist INTERACTIVE_REQUIRED; ein neuer Schritt setzt die Frist zurück", async () => {
    const session = await setup();
    const pending = session.port.silentLogin();
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    step(contents, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1", 200);
    contents.emit("did-stop-loading");
    vi.advanceTimersByTime(policy.appSession.hiddenSettleMs - 1);
    // Neuer Hauptschritt (z. B. automatisches Formular): Die Frist läuft erst nach dem nächsten Laden wieder.
    let settled = false;
    void pending.then(() => { settled = true; });
    expect(request({ url: "https://login.microsoftonline.com/common/login", method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(true);
    vi.advanceTimersByTime(policy.appSession.hiddenSettleMs);
    await Promise.resolve();
    expect(settled).toBe(false);
    contents.emit("did-stop-loading");
    vi.advanceTimersByTime(policy.appSession.hiddenSettleMs);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "INTERACTIVE_REQUIRED" } });
  });

  test("gesperrte Weiterleitung → laut (unavailable, blocked-redirect), gezählt nur als Klasse, ohne Adresse", async () => {
    const session = await setup();
    const pending = session.port.silentLogin();
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    expect(step(contents, `https://evil.example/steal?code=${marker}`)).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
    expect(session.blocked()).toEqual([{ target: "other", method: "GET", resourceType: "mainFrame", count: 1 }]);
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(JSON.stringify(logs)).not.toContain("evil");
  });

  test("Navigations-Guard (will-redirect) sperrt ebenfalls und beendet laut", async () => {
    const session = await setup();
    const pending = session.port.silentLogin();
    const contents = lastWindow().webContents;
    const event = { url: "https://evil.example/", isMainFrame: true, preventDefault: vi.fn() };
    contents.emit("will-redirect", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
    expect(contents.openHandler?.({ url: "https://bach-id.wu.ac.at/" })).toEqual({ action: "deny" });
  });

  test("höchstens 12 Hauptschritte, dann laut abgebrochen", async () => {
    const session = await setup();
    const pending = session.port.silentLogin();
    const contents = lastWindow().webContents;
    for (let index = 0; index < policy.appSession.maxSteps; index++) {
      expect(step(contents, `https://bach-id.wu.ac.at/realms/wu/step${index}`)).toBe(true);
    }
    expect(step(contents, "https://bach-id.wu.ac.at/realms/wu/one-more")).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "step-limit" } });
  });

  test("Zeitgrenze → timeout; ein zweiter Aufruf während eines laufenden → busy", async () => {
    const session = await setup();
    const pending = session.port.check();
    await expect(session.port.silentLogin()).resolves.toEqual({ ok: false, error: { code: "busy", details: "session-busy" } });
    vi.advanceTimersByTime(policy.appSession.hiddenTimeoutMs);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "timeout", details: "hidden-timeout" } });
    expect(lastWindow().destroyed).toBe(true);
  });

  test("Ladefehler des Hauptrahmens → unavailable; eigener Abbruch (-3) zählt nicht als Ladefehler", async () => {
    const session = await setup();
    const pending = session.port.check();
    const contents = lastWindow().webContents;
    contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", `${lpis}/lpis`, true);
    contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", `${lpis}/lpis`, true);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "load-failed" } });
  });
});

describe("Interaktiver Login (sichtbares Fenster)", () => {
  const contentsOf = (window: FakeWindow) => {
    const view = window.views[0];
    if (!view) throw new Error("keine Ansicht");
    return view.webContents;
  };

  test("Host im Titel; Landung schließt das Fenster → LOGGED_IN; ein zweiter Aufruf öffnet kein zweites Fenster", async () => {
    const session = await setup();
    const pending = session.openLogin();
    const second = session.openLogin();
    expect(FakeWindow.all).toHaveLength(1);
    const window = lastWindow();
    expect(window.options.show).toBeUndefined();
    const contents = contentsOf(window);
    step(contents, "https://bach-id.wu.ac.at/realms/wu/login", 200);
    expect(window.titles.at(-1)).toBe("Login · 🔒 bach-id.wu.ac.at");
    step(contents, `${root}?code=${marker}&state=${marker}`, 200);
    await expect(pending).resolves.toEqual({ kind: "LOGGED_IN", baseUrl: root, since: 1_000 });
    await expect(second).resolves.toEqual({ kind: "LOGGED_IN", baseUrl: root, since: 1_000 });
    expect(JSON.stringify([logs, window.titles])).not.toContain(marker);
  });

  test("gesperrte Weiterleitung → lauter Hinweis, Titel angehalten, keine weitere Hauptnavigation; Ergebnis blocked-redirect", async () => {
    const session = await setup();
    const pending = session.openLogin();
    const window = lastWindow();
    const contents = contentsOf(window);
    expect(step(contents, "https://evil.example/")).toBe(false);
    expect(electron.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({ type: "warning", message: "blockiert" }));
    expect(window.titles.at(-1)).toBe("Login · angehalten");
    expect(step(contents, `${lpis}/lpis`)).toBe(false);
    window.close();
    await expect(pending).resolves.toEqual({ kind: "blocked-redirect" });
  });

  test("Ruhe-Zeitlimit → lauter Hinweis, kein Schließen; Schließen ergibt idle-timeout", async () => {
    const session = await setup();
    const pending = session.openLogin();
    const window = lastWindow();
    vi.advanceTimersByTime(policy.appSession.loginIdleMs);
    expect(electron.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({ message: "ruhig" }));
    expect(window.destroyed).toBe(false);
    window.close();
    await expect(pending).resolves.toEqual({ kind: "idle-timeout" });
  });
});

describe("Netzfilter der Partition (Kurs-Tabs, Uhr-Stichprobe)", () => {
  test("Kurs-Tab: nur LPIS, GET, Rahmen und Ressourcen; alles andere gesperrt und gezählt (AC-17)", async () => {
    const session = await setup();
    const tab = 4242;
    const page = `${root}DLVO?SPP=123`;
    for (const resourceType of ["mainFrame", "subFrame", "stylesheet", "script", "image", "font"]) {
      expect(request({ url: page, method: "GET", resourceType, webContentsId: tab })).toBe(true);
    }
    for (const details of [
      { url: page, method: "GET", resourceType: "ping" },
      { url: `${lpis}/lpis`, method: "GET", resourceType: "xhr" },
      { url: "https://bach-id.wu.ac.at/realms/wu/", method: "GET", resourceType: "mainFrame" },
      { url: "https://evil.example/x.js", method: "GET", resourceType: "script" },
      { url: `${root}?code=${marker}&state=${marker}`, method: "GET", resourceType: "mainFrame" },
      { url: "http://lpis.wu.ac.at/lpis", method: "GET", resourceType: "mainFrame" },
      { url: `${root}DLVO?WLDEL_123=x`, method: "GET", resourceType: "mainFrame" },
    ]) expect(request({ ...details, webContentsId: tab })).toBe(false);
    expect(session.blocked().reduce((sum, entry) => sum + entry.count, 0)).toBe(7);
    expect(JSON.stringify([session.blocked(), logs])).not.toContain(marker);
  });

  test("PR-26 I2: HEAD genau auf den Probe-Ursprung `/` ohne Fenster, sonst nichts ohne Fenster", async () => {
    await setup();
    expect(request({ url: `${lpis}/`, method: "HEAD", resourceType: "other" })).toBe(true);
    for (const details of [
      { url: `${lpis}/lpis`, method: "HEAD", resourceType: "other" },
      { url: `${lpis}/?x=1`, method: "HEAD", resourceType: "other" },
      { url: `${lpis}/`, method: "GET", resourceType: "other" },
      { url: "https://evil.example/", method: "HEAD", resourceType: "other" },
    ]) expect(request(details)).toBe(false);
    expect(request({ url: `${lpis}/`, method: "HEAD", resourceType: "other", webContentsId: 9 })).toBe(false);
  });

  test("Partition `persist:wu`, Berechtigungen abgelehnt, Downloads gesperrt", async () => {
    await setup();
    expect(electronModule.session.fromPartition).toHaveBeenCalledWith("persist:wu");
    const respond = vi.fn();
    const handler = fakeSession.setPermissionRequestHandler.mock.calls.at(-1)?.[0] as (c: unknown, p: unknown, r: (a: boolean) => void) => void;
    handler({}, "media", respond);
    expect(respond).toHaveBeenCalledWith(false);
    const download = fakeSession.on.mock.calls.find(([name]) => name === "will-download")?.[1] as (event: { preventDefault(): void }) => void;
    const event = { preventDefault: vi.fn() };
    download(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});

describe("Einmalige Klick-Erlaubnis für Formular-POST (OR-POST §2–§4, D-197)", () => {
  const tabA = 501;
  const tabB = 502;
  const submit = `${root}DLVO?SPP=123`;
  const form = (text: string) => [{ bytes: new TextEncoder().encode(text) }];
  const post = (webContentsId: number, extra: Record<string, unknown> = {}) =>
    request({ url: submit, method: "POST", resourceType: "mainFrame", webContentsId, ...extra } as Details);
  const total = (session: Awaited<ReturnType<typeof setup>>) => session.blocked().reduce((sum, entry) => sum + entry.count, 0);

  test("P1: Erlaubnis ausgestellt → ein POST mainFrame im Session-Bereich zugelassen; Erlaubnis verbraucht", async () => {
    const session = await setup();
    expect(session.permitSubmit(tabA, clockMs + 60_000)).toEqual({ ok: true, value: undefined });
    expect(post(tabA, { uploadData: form("LVA_1234=1&seedq7=x") })).toBe(true);
    expect(submitEvents).toEqual([]);
    expect(total(session)).toBe(0);
    expect(post(tabA)).toBe(false);
  });

  test("P2: zweiter POST derselben Erlaubnis → gesperrt, gezählt, session.submit-blocked", async () => {
    const session = await setup();
    session.permitSubmit(tabA, clockMs + 60_000);
    expect(post(tabA)).toBe(true);
    expect(post(tabA)).toBe(false);
    expect(submitEvents).toEqual([{ webContentsId: tabA, reason: "consumed" }]);
    expect(session.blocked()).toEqual([{ target: "lpis", method: "POST", resourceType: "mainFrame", count: 1 }]);
    expect(logs).toContainEqual({ event: "session.submit-blocked", fields: { reason: "consumed" } });
  });

  test("P3: POST ohne Erlaubnis → gesperrt und laut (sicherer Ausgangszustand bis H1)", async () => {
    const session = await setup();
    expect(post(tabA)).toBe(false);
    expect(submitEvents).toEqual([{ webContentsId: tabA, reason: "no-permit" }]);
    expect(total(session)).toBe(1);
  });

  test("P4: Erlaubnis abgelaufen (3,1 s) → gesperrt; höchstens bis zur Feuerfrist; danach neue Erlaubnis möglich", async () => {
    const session = await setup();
    session.permitSubmit(tabA, clockMs + 60_000);
    clockMs += 3_100;
    expect(post(tabA)).toBe(false);
    expect(submitEvents.at(-1)).toEqual({ webContentsId: tabA, reason: "expired" });
    // Feuerfrist früher als das Fenster: sie begrenzt.
    session.permitSubmit(tabA, clockMs + 1_000);
    clockMs += 1_001;
    expect(post(tabA)).toBe(false);
    expect(submitEvents.at(-1)?.reason).toBe("expired");
    expect(session.permitSubmit(tabA, clockMs + 60_000).ok).toBe(true);
    clockMs += policy.appSession.submitPermitWindowMs;
    expect(post(tabA)).toBe(true);
  });

  test("je Tab höchstens eine offene Erlaubnis: eine zweite wird laut abgelehnt; ungültige Frist → abgelehnt", async () => {
    const session = await setup();
    expect(session.permitSubmit(tabA, clockMs + 60_000).ok).toBe(true);
    expect(session.permitSubmit(tabA, clockMs + 60_000)).toEqual({ ok: false, error: { code: "busy", details: "permit-open" } });
    expect(logs).toContainEqual({ event: "session.permit-refused", fields: { reason: "permit-open" } });
    expect(session.permitSubmit(tabB, clockMs)).toEqual({ ok: false, error: { code: "unavailable", details: "permit-invalid" } });
    expect(session.permitSubmit(tabB, Number.NaN).ok).toBe(false);
  });

  test("P5: Erlaubnis für Tab A, POST aus Tab B → gesperrt; die Erlaubnis von A bleibt offen", async () => {
    const session = await setup();
    session.permitSubmit(tabA, clockMs + 60_000);
    expect(post(tabB)).toBe(false);
    expect(submitEvents).toEqual([{ webContentsId: tabB, reason: "no-permit" }]);
    expect(post(tabA)).toBe(true);
    expect(total(session)).toBe(1);
  });

  test("P6: POST per XHR/Fetch oder andere Methode mit offener Erlaubnis → gesperrt; Erlaubnis bleibt", async () => {
    const session = await setup();
    session.permitSubmit(tabA, clockMs + 60_000);
    expect(post(tabA, { resourceType: "xhr" })).toBe(false);
    expect(request({ url: submit, method: "PUT", resourceType: "mainFrame", webContentsId: tabA })).toBe(false);
    expect(submitEvents.map((event) => event.reason)).toEqual(["resource-type", "method"]);
    expect(post(tabA)).toBe(true);
    expect(total(session)).toBe(2);
  });

  test("P7: Verbotsmuster (WLDEL, LVDEL, abmelden, austragen; auch kodiert oder im Formular) oder OIDC-Query → gesperrt", async () => {
    const session = await setup();
    session.permitSubmit(tabA, clockMs + 60_000);
    for (const url of [
      `${root}WLDEL?SPP=1`, `${root}DLVO?LVDEL_9001=1`, `${root}abmelden`, `${root}DLVO?x=austragen`, `${root}DLVO?x=%57LDEL`,
      `${root}?code=${marker}&state=${marker}`, `${lpis}/lpis`, "https://evil.example/kdcs/a/b/DLVO",
    ]) expect(post(tabA, { url })).toBe(false);
    expect(post(tabA, { uploadData: form(`WLDEL_9001=1&seed=${marker}`) })).toBe(false);
    expect(post(tabA, { uploadData: [{ file: "/tmp/x" }] })).toBe(false);
    expect(submitEvents.map((event) => event.reason)).toEqual([
      "forbidden", "forbidden", "forbidden", "forbidden", "forbidden", "target", "target", "target", "body", "body",
    ]);
    // Keine dieser Sperren hat die Erlaubnis verbraucht.
    expect(post(tabA)).toBe(true);
  });

  test("P8: XHR GET im Session-Bereich erlaubt; mit Verbotsmuster oder fremdem Host gesperrt", async () => {
    const session = await setup();
    expect(request({ url: `${root}DLVO?SPP=123&part=1`, method: "GET", resourceType: "xhr", webContentsId: tabA })).toBe(true);
    expect(request({ url: `${root}WLDEL?SPP=1`, method: "GET", resourceType: "xhr", webContentsId: tabA })).toBe(false);
    expect(request({ url: "https://evil.example/kdcs/a/b/x", method: "GET", resourceType: "xhr", webContentsId: tabA })).toBe(false);
    expect(total(session)).toBe(2);
  });

  test("P9: Protokoll, Meldung, Zählung und Dialog ohne Adresse, Formularfelder oder Session-Pfad", async () => {
    const session = await setup();
    const secretRoot = `${lpis}/kdcs/${marker}/${marker}/`;
    session.permitSubmit(tabA, clockMs + 60_000);
    post(tabA, { url: `${secretRoot}DLVO?SPP=1${marker}`, uploadData: form(`LVA_${marker}=1`) });
    post(tabA, { url: `${secretRoot}DLVO?SPP=1${marker}`, uploadData: form(`LVA_${marker}=1`) });
    post(tabB, { url: `${secretRoot}WLDEL?x=${marker}`, uploadData: form(`WLDEL_${marker}=1`) });
    request({ url: `https://evil.example/${marker}`, method: "GET", resourceType: "xhr", webContentsId: tabA });
    expect(submitEvents.length).toBe(2);
    const visible = JSON.stringify([logs, submitEvents, session.blocked(), electron.showMessageBox.mock.calls]);
    expect(visible).not.toContain(marker);
    expect(visible).not.toContain("kdcs");
    expect(visible).not.toContain("DLVO");
    expect(visible).not.toContain("LVA_");
  });

  test("P10: POST → 303 → GET auf dem Session-Bereich ist ein normaler GET und zugelassen", async () => {
    const session = await setup();
    session.permitSubmit(tabA, clockMs + 60_000);
    expect(post(tabA)).toBe(true);
    expect(request({ url: `${root}DLVO?SPP=123`, method: "GET", resourceType: "mainFrame", webContentsId: tabA })).toBe(true);
    expect(submitEvents).toEqual([]);
    expect(total(session)).toBe(0);
  });
});

describe("Policy (login-policy.ts)", () => {
  test("Re-Export: exploration-policy liefert dieselben Funktionen wie login-policy", () => {
    expect(Object.keys(exploration).sort()).toEqual(Object.keys(policy).sort());
    expect(exploration.canNavigateLogin).toBe(policy.canNavigateLogin);
  });

  test("requestClass gibt nur Klassen aus", () => {
    expect(policy.requestClass(root)).toBe("lpis");
    expect(policy.requestClass("https://login.microsoftonline.com/x")).toBe("login");
    expect(policy.requestClass("https://aadcdn.msftauth.net/x.js")).toBe("asset");
    expect(policy.requestClass("kaputt")).toBe("other");
  });

  test("Riegel D-191 R1: session-electron.cts importiert nur Electron, Typen aus ports.ts und die Login-Policy", () => {
    const source = readFileSync(fileURLToPath(new URL("../../src/main/session-electron.cts", import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    const imports = [...source.matchAll(/\bfrom\s*["']([^"']+)["']|\brequire\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s*\(\s*["']([^"']+)["']/g)]
      .map((match) => match[1] ?? match[2] ?? match[3]);
    expect(imports.sort()).toEqual(["../core/ports.js", "./login-policy.js", "electron"]);
    expect(source).toMatch(/import type \{[^}]*\} from "\.\.\/core\/ports\.js"/);
    const policySource = readFileSync(fileURLToPath(new URL("../../src/main/login-policy.ts", import.meta.url)), "utf8");
    expect([...policySource.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((match) => match[1]).sort())
      .toEqual(["../shared/exploration.js", "../shared/navigation-allowlist.js"]);
  });
});
