import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import type { createElectronSession as CreateElectronSession, LoginTexts } from "../../src/main/session-electron.cjs";
import { deadlineAt, type Result } from "../../src/core/ports.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import type { SubmitPermitter } from "../../src/shared/submit-permit.js";
import * as exploration from "../../src/main/exploration-policy.js";
import * as policy from "../../src/main/login-policy.js";
import { ANY_TIME, OPEN } from "../gemeinsam/frist.js";

/**
 * UI-3-H2 (OR-SHELL §2): Session der App mit Fake-Electron (Electron nur in CI, P-008). Das Modul wird wie die Erkundung
 * gebündelt (`electron` extern) und mit einem Fake-`require` geladen.
 */
type Handler = (details: Details, respond: (result: { cancel: boolean }) => void) => void;
interface Details { id?: number; url: string; method: string; resourceType: string; webContentsId?: number }
type RedirectHandler = (details: { id: number; url: string; redirectURL: string; resourceType: string; webContentsId?: number }) => void;
type HeadersHandler = (
  details: { url: string; method: string; resourceType: string; webContentsId?: number; statusCode: number; responseHeaders?: Record<string, string[]> },
  decide: (result: { cancel?: boolean }) => void,
) => void;

const lpis = "https://lpis.wu.ac.at";
const root = `${lpis}/kdcs/bach-s12/A1B2C3/`;
const marker = "GEHEIM9z";
const texts: LoginTexts = {
  title: "Login", halted: "angehalten", blocked: "blockiert", idle: "ruhig", oidcError: "oidc-fehler", ok: "OK", failed: "fehlgeschlagen",
};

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
  redirectHandlers: [] as RedirectHandler[],
  headersHandlers: [] as HeadersHandler[],
  showMessageBox: vi.fn(async () => ({ response: 0 })),
};
const fakeSession = {
  webRequest: {
    onBeforeRequest: (handler: Handler) => { electron.handler = handler; },
    // LB-ERK3-INT: Electron kennt je Session nur einen Listener je Ereignis (PR-39 H2); der Test zählt die Anmeldungen.
    onBeforeRedirect: (handler: RedirectHandler) => { electron.redirectHandlers.push(handler); },
    // LB-ERK5-INT (D-236 G1): Rohform des Location-Headers; ebenfalls nur ein Listener je Session.
    onHeadersReceived: (handler: HeadersHandler) => { electron.headersHandlers.push(handler); },
  },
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
/** Request-IDs wie in Chromium: je Hauptschritt neu, eine Weiterleitung behält die ID (LB-ERK3-INT). */
let nextRequestId = 1000;
const lastMain = new Map<number, { id: number; url: string }>();
/** Hauptschritt eines Fensters: Filter, bei Erfolg `did-navigate` mit Status. */
function step(contents: FakeContents, url: string, status = 302, id = nextRequestId++): boolean {
  const allowed = request({ id, url, method: "GET", resourceType: "mainFrame", webContentsId: contents.id });
  lastMain.set(contents.id, { id, url });
  if (allowed) contents.emit("did-navigate", {}, url, status);
  return allowed;
}
/** Antwort-Header einer Hauptanfrage (`onHeadersReceived`); `true` = nicht abgebrochen. */
function headers(contents: FakeContents, from: { url: string }, locations: string[], statusCode = 302): boolean {
  let cancel = false;
  for (const handler of electron.headersHandlers.slice(-1)) {
    handler({ url: from.url, method: "GET", resourceType: "mainFrame", webContentsId: contents.id, statusCode, responseHeaders: { Location: locations } },
      (result) => { cancel = result.cancel === true; });
  }
  return !cancel;
}
/**
 * 302 der letzten Hauptanfrage (`from`) auf `url`: Antwort-Header mit Location (`location`, Standard `url`), Guard
 * (`will-redirect`), dann der Netzfilter mit derselben ID und bei Erfolg `did-navigate`. Liefert [Guard, Filter].
 */
function redirect(contents: FakeContents, url: string, status = 200, from = lastMain.get(contents.id), location = url): [boolean, boolean] {
  if (!from) throw new Error("keine Hauptanfrage");
  if (!headers(contents, from, [location])) return [false, false];
  let stopped = false;
  contents.emit("will-redirect", { url, isMainFrame: true, preventDefault: () => { stopped = true; } });
  if (stopped) return [false, false];
  return [true, step(contents, url, status, from.id)];
}
const lastWindow = () => {
  const window = FakeWindow.all.at(-1);
  if (!window) throw new Error("kein Fenster");
  return window;
};

let logs: { event: string; fields: unknown }[] = [];
let clockMs = 0;
let submitEvents: { webContentsId: number; reason: string }[] = [];
async function setup() {
  const create = await load();
  logs = [];
  submitEvents = [];
  clockMs = 1_000_000;
  return create({
    texts, now: () => clockMs / 1000, logger: { log: (event, fields) => void logs.push({ event, fields }) },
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
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
    const contents = lastWindow().webContents;
    for (const url of [
      `${lpis}/lpis`,
      "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?client_id=lpis",
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1",
      "https://bach-id.wu.ac.at/realms/wu/broker/wu/endpoint",
    ]) expect(step(contents, url)).toBe(true);
    // LB-ERK3-INT (OR-ERK3 §2, D-211): die Rückleitung ist die belegte 302 der bach-id-Anfrage.
    expect(redirect(contents, `${root}?code=${marker}&state=${marker}&session_state=${marker}`)).toEqual([true, true]);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root, since: 1_000 } });
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(JSON.stringify(logs)).not.toContain("kdcs");
  });

  test("silentLogin: Login-Seite wartet auf Eingabe → nach der Ruhefrist INTERACTIVE_REQUIRED; ein neuer Schritt setzt die Frist zurück", async () => {
    const session = await setup();
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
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
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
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
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
    const contents = lastWindow().webContents;
    const event = { url: "https://evil.example/", isMainFrame: true, preventDefault: vi.fn() };
    contents.emit("will-redirect", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
    expect(contents.openHandler?.({ url: "https://bach-id.wu.ac.at/" })).toEqual({ action: "deny" });
  });

  test("höchstens 12 Hauptschritte, dann laut abgebrochen", async () => {
    const session = await setup();
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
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
    await expect(session.port.silentLogin(OPEN, ANY_TIME)).resolves.toEqual({ ok: false, error: { code: "busy", details: "session-busy" } });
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
    // LB-ERK3-INT: Rückleitung als belegte 302 der bach-id-Anfrage.
    expect(redirect(contents, `${root}?code=${marker}&state=${marker}`)).toEqual([true, true]);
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

describe("Gemeinsame Permitter-Schnittstelle, GET widerruft (D-198, PR-33-ERG M1)", () => {
  const tab = 601;
  const submit = `${root}DLVO?SPP=123`;
  const post = (webContentsId = tab) => request({ url: submit, method: "POST", resourceType: "mainFrame", webContentsId });
  const get = (resourceType = "mainFrame", webContentsId = tab) => request({ url: submit, method: "GET", resourceType, webContentsId });

  test("Typ: die Session ist ein SubmitPermitter; eine Ablehnung ist ein Result, kein Wahrheitswert", async () => {
    const session = await setup();
    const permitter: SubmitPermitter = session;
    expectTypeOf(permitter.permitSubmit).returns.toEqualTypeOf<Result<void>>();
    expectTypeOf(permitter.permitSubmit).returns.not.toEqualTypeOf<boolean>();
    // @ts-expect-error Result<void> darf nicht als boolean gelesen werden (PR-33-ERG M1).
    const misuse: boolean = permitter.permitSubmit(tab, clockMs + 60_000);
    void misuse;
    const refused = permitter.permitSubmit(tab, clockMs + 60_000);
    expect(refused).toEqual({ ok: false, error: { code: "busy", details: "permit-open" } });
    expect(refused.ok).toBe(false);
  });

  test("ein neuer Hauptrahmen-GET widerruft die offene Erlaubnis; Unterressourcen und XHR nicht", async () => {
    const session = await setup();
    session.permitSubmit(tab, clockMs + 60_000);
    expect(get("script")).toBe(true);
    expect(get("xhr")).toBe(true);
    expect(get("subFrame")).toBe(true);
    expect(get("mainFrame")).toBe(true);
    expect(logs).toContainEqual({ event: "session.permit-revoked", fields: undefined });
    expect(post()).toBe(false);
    expect(submitEvents).toEqual([{ webContentsId: tab, reason: "no-permit" }]);
    // Sofort eine neue Erlaubnis für den frischen Versuch (kein Warten bis zum Ablauf, PR-33-ERG Beleg 2).
    expect(session.permitSubmit(tab, clockMs + 60_000).ok).toBe(true);
    expect(post()).toBe(true);
  });

  test("PR-32 C-G2: Unterressourcen-, Unterrahmen- und XHR-GET widerrufen nicht; der Formular-POST bleibt erlaubt", async () => {
    const session = await setup();
    session.permitSubmit(tab, clockMs + 60_000);
    for (const resourceType of ["script", "stylesheet", "image", "font", "xhr", "subFrame"]) expect(get(resourceType)).toBe(true);
    expect(logs.filter((entry) => entry.event === "session.permit-revoked")).toEqual([]);
    expect(post()).toBe(true);
    expect(submitEvents).toEqual([]);
  });

  test("ein Hauptrahmen-GET eines anderen Tabs widerruft nicht", async () => {
    const session = await setup();
    session.permitSubmit(tab, clockMs + 60_000);
    expect(get("mainFrame", tab + 1)).toBe(true);
    expect(post()).toBe(true);
  });

  test("revokeSubmit: danach neue Erlaubnis sofort möglich; idempotent, auch ohne offene Erlaubnis", async () => {
    const session = await setup();
    session.permitSubmit(tab, clockMs + 60_000);
    session.revokeSubmit(tab);
    session.revokeSubmit(tab);
    session.revokeSubmit(999);
    expect(post()).toBe(false);
    expect(session.permitSubmit(tab, clockMs + 60_000)).toEqual({ ok: true, value: undefined });
    expect(post()).toBe(true);
    expect(logs.filter((entry) => entry.event === "session.permit-revoked")).toHaveLength(1);
  });

  test("Zeitbasis: monotone Engine-Uhr in ms; Kappe auf die Feuerfrist und auf das Fenster", async () => {
    const session = await setup();
    // Feuerfrist 500 ms nach jetzt (Engine-Uhr): bei +501 ms abgelaufen, obwohl das Fenster 3 s wäre.
    session.permitSubmit(tab, clockMs + 500);
    clockMs += 501;
    expect(post()).toBe(false);
    expect(submitEvents.at(-1)?.reason).toBe("expired");
    // Feuerfrist weit weg (z. B. falsche Zeitbasis wie Date.now): die Session kappt selbst auf das Fenster.
    session.permitSubmit(tab, Date.now() + 10 ** 9);
    clockMs += policy.appSession.submitPermitWindowMs + 1;
    expect(post()).toBe(false);
    expect(submitEvents.at(-1)?.reason).toBe("expired");
    // Eine Frist auf einer anderen, kleineren Zeitbasis (performance.now) liegt in der Vergangenheit → abgelehnt.
    expect(session.permitSubmit(tab, 5_000)).toEqual({ ok: false, error: { code: "unavailable", details: "permit-invalid" } });
  });
});

describe("PR-33 G2/G3, PR-33-ERG G1", () => {
  test("G2: 503 auf der Landung → nicht angemeldet (check und interaktiv)", async () => {
    const session = await setup();
    const pending = session.port.check();
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    expect(step(contents, root, 503)).toBe(true);
    contents.emit("did-stop-loading");
    vi.advanceTimersByTime(policy.appSession.hiddenSettleMs);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_OUT" } });

    const login = session.openLogin();
    const window = lastWindow();
    const view = window.views[0]?.webContents;
    if (!view) throw new Error("keine Ansicht");
    step(view, root, 503);
    expect(window.destroyed).toBe(false);
    window.close();
    await expect(login).resolves.toEqual({ kind: "closed-by-user" });
  });

  test("G3: wirft die Entscheidung (unlesbare Anfrage), wird gesperrt, ohne dass der Filter ausfällt", async () => {
    await setup();
    const hostile = Object.defineProperty({ method: "GET", resourceType: "mainFrame", webContentsId: 5 }, "url", {
      get: () => { throw new Error("unlesbar"); }, enumerable: true,
    }) as Details;
    expect(request(hostile)).toBe(false);
    expect(request({ url: `${root}DLVO?SPP=1`, method: "GET", resourceType: "mainFrame", webContentsId: 5 })).toBe(true);
  });

  test("G3: Berechtigungen der Partition abgelehnt (Prüfung und Anfrage)", async () => {
    await setup();
    const check = fakeSession.setPermissionCheckHandler.mock.calls.at(-1)?.[0] as () => boolean;
    expect(check()).toBe(false);
    const respond = vi.fn();
    (fakeSession.setPermissionRequestHandler.mock.calls.at(-1)?.[0] as (c: unknown, p: unknown, r: (a: boolean) => void) => void)({}, "notifications", respond);
    expect(respond).toHaveBeenCalledWith(false);
  });

  test("G3: Seitentitel wird unterdrückt (Host im Titel bleibt der Echtheitshinweis)", async () => {
    const session = await setup();
    void session.openLogin();
    const window = lastWindow();
    const event = { preventDefault: vi.fn() };
    window.emit("page-title-updated", event, "Gefälschter Titel");
    expect(event.preventDefault).toHaveBeenCalledOnce();
    window.close();
  });

  test("G3: Zählgrenze 999 je Klasse", async () => {
    const session = await setup();
    for (let index = 0; index < 1_005; index++) request({ url: "https://evil.example/x", method: "GET", resourceType: "image", webContentsId: 3 });
    expect(session.blocked()).toEqual([{ target: "other", method: "GET", resourceType: "image", count: 999 }]);
  });

  test("ERG G1: Verbotsmuster in jeder Schreibweise, in URL und Formular", async () => {
    const session = await setup();
    for (const url of [`${root}ABMELDEN`, `${root}DLVO?x=Austragen`, `${root}wlDel?SPP=1`, `${root}DLVO?LvDeL_1=1`]) {
      session.permitSubmit(7, clockMs + 60_000);
      expect(request({ url, method: "POST", resourceType: "mainFrame", webContentsId: 7 })).toBe(false);
      session.revokeSubmit(7);
      expect(request({ url, method: "GET", resourceType: "mainFrame", webContentsId: 7 })).toBe(false);
    }
    session.permitSubmit(7, clockMs + 60_000);
    expect(request({ url: `${root}DLVO`, method: "POST", resourceType: "mainFrame", webContentsId: 7, uploadData: [{ bytes: new TextEncoder().encode("WlDeL_9=1") }] } as Details)).toBe(false);
    expect(policy.hasForbiddenAction("ABMELD")).toBe(true);
    expect(policy.hasForbiddenAction("anmelden")).toBe(false);
  });

  test("ERG G1: Dekodierfehler gilt als verdächtig (URL und Formular)", async () => {
    const session = await setup();
    expect(policy.hasForbiddenAction("x=%E0%A4%A")).toBe(true);
    expect(policy.hasForbiddenAction("x=%41")).toBe(false);
    session.permitSubmit(7, clockMs + 60_000);
    expect(request({ url: `${root}DLVO?x=%E0%A4%A`, method: "POST", resourceType: "mainFrame", webContentsId: 7 })).toBe(false);
    expect(submitEvents.at(-1)?.reason).toBe("forbidden");
    expect(request({ url: `${root}DLVO`, method: "POST", resourceType: "mainFrame", webContentsId: 7, uploadData: [{ bytes: new TextEncoder().encode("x=%E0%A4%A") }] } as Details)).toBe(false);
    expect(submitEvents.at(-1)?.reason).toBe("body");
    expect(request({ url: `${root}DLVO?x=%E0%A4%A`, method: "GET", resourceType: "mainFrame", webContentsId: 7 })).toBe(false);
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
    expect(imports.sort()).toEqual(["../core/ports.js", "../shared/submit-permit.js", "./login-policy.js", "electron"]);
    expect(source).toMatch(/import type \{ SubmitPermitter \} from "\.\.\/shared\/submit-permit\.js"/);
    expect(source).toMatch(/import type \{[^}]*\} from "\.\.\/core\/ports\.js"/);
    const policySource = readFileSync(fileURLToPath(new URL("../../src/main/login-policy.ts", import.meta.url)), "utf8");
    expect([...policySource.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((match) => match[1]).sort())
      .toEqual(["../shared/exploration.js", "../shared/navigation-allowlist.js"]);
  });
});

describe("LB-ERK5-INT: Login-Kette isLpisLoginChain (OR-ERK5, D-234/D-239) in der App-Session, ersetzt ERK3/ERK4", () => {
  const bach = "https://bach-id.wu.ac.at/realms/wu/broker/wu/endpoint";
  const oidc = `state=${marker}&session_state=${marker}&code=${marker}`;
  const node = `${lpis}/kdcs/bach-s12/`;
  const step1 = `${node}2346?${oidc}`;
  const step2 = `${root}LP?R=${marker}`;
  const step3 = `${root}DSP?ABCD_12=${marker};R=${marker}`;
  const contentsOf = (window: FakeWindow) => window.views[0]!.webContents;
  async function hidden() {
    const session = await setup();
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    step(contents, bach);
    return { session, pending, contents };
  }
  async function visible() {
    const session = await setup();
    const pending = session.openLogin();
    const window = lastWindow();
    const contents = contentsOf(window);
    step(contents, bach);
    return { session, pending, window, contents };
  }
  const surfaces = (window?: FakeWindow) => JSON.stringify([logs, window?.titles ?? [], electron.showMessageBox.mock.calls]);

  test("genau ein onHeadersReceived-Listener je Session; kein onBeforeRedirect mehr (Request-ID-Mechanismus ersetzt)", async () => {
    const before = { headers: electron.headersHandlers.length, redirects: electron.redirectHandlers.length };
    await setup();
    expect(electron.headersHandlers.length).toBe(before.headers + 1);
    expect(electron.redirectHandlers.length).toBe(before.redirects);
  });

  test("K1 versteckt: echte Kette 2346?code → <sid>/LP → <sid>/DSP (200) → LOGGED_IN mit Wurzel /kdcs/<node>/<sid>/, keine Marker", async () => {
    const { pending, contents } = await hidden();
    expect([redirect(contents, step1, 302), redirect(contents, step2, 302), redirect(contents, step3, 200)])
      .toEqual([[true, true], [true, true], [true, true]]);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root, since: expect.any(Number) } });
    expect(surfaces()).not.toContain(marker);
  });

  test("K1 sichtbar: dieselbe Kette → Fenster schließt, LOGGED_IN mit Wurzel, Titel ohne Marker", async () => {
    const { pending, window, contents } = await visible();
    expect([redirect(contents, step1, 302), redirect(contents, step2, 302), redirect(contents, step3, 200)])
      .toEqual([[true, true], [true, true], [true, true]]);
    await expect(pending).resolves.toEqual({ kind: "LOGGED_IN", baseUrl: root, since: expect.any(Number) });
    expect(window.isDestroyed()).toBe(true);
    expect(surfaces(window)).not.toContain(marker);
  });

  test("Präfix in beliebiger Schreibweise: /KDCS/…/DSP (200) → Landung mit Wurzel in der Schreibweise der Adresse", async () => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, `${lpis}/KDCS/bach-s12/A1B2C3/DSP?R=1`, 200)).toEqual([true, true]);
    const result = await pending;
    expect(result.ok && result.value.kind === "LOGGED_IN" && result.value.baseUrl).toBe(`${lpis}/KDCS/bach-s12/A1B2C3/`);
  });

  test.each([
    ["WLDEL im Pfad", `${root}WLDEL?R=1`],
    ["LVDEL im Pfad", `${root}LVDEL`],
    ["abmelden im Pfad", `${root}abmelden/`],
    ["Logout im Session-Segment", `${node}logout/DSP`],
    ["austragen in der Query", `${root}DSP?x=austragen`],
    ["kodiertes WLDEL in der Query", `${root}DSP?x=%57LDEL`],
    ["kodiertes Punkt-Segment", `${node}x/%2e%2e/A1B2C3/DSP`],
    ["kodierter Schrägstrich", `${root}a%2fb`],
    ["leeres Segment", `${node}/A1B2C3/DSP`],
    ["Node länger als 64 Zeichen", `${lpis}/kdcs/${"x".repeat(65)}/A1B2C3/DSP`],
    ["Fragment", `${root}DSP#x`],
    ["Port", `${lpis}:8443/kdcs/bach-s12/A1B2C3/DSP`],
  ] as const)("gesperrt: %s → Guard sperrt, laut blocked-redirect, keine Marker", async (_name, target) => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, target)[0]).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
    expect(surfaces()).not.toContain(marker);
  });

  test.each([
    ["Standardport in der Rohform", `${lpis}:443/kdcs/bach-s12/A1B2C3/DSP`],
    ["Tabulator in der Rohform", `${lpis}/kdcs/bach-s12/A1B2C3/D\tSP`],
  ] as const)("D-236 G1: Location mit %s → Antwort abgebrochen, laut blocked-redirect, gezählt", async (_name, location) => {
    const { session, pending, contents } = await hidden();
    expect(redirect(contents, `${root}DSP`, 200, undefined, location)).toEqual([false, false]);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
    expect(session.blocked()).toContainEqual(expect.objectContaining({ target: "lpis" }));
  });

  test("D-236 G1: zwei Location-Header auf /kdcs/ → abgebrochen", async () => {
    const { pending, contents } = await hidden();
    expect(headers(contents, lastMain.get(contents.id)!, [step2, step3])).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
  });

  test("Kettenschritt als POST → Guard lässt durch, Netzfilter sperrt (Klasse lpis, POST)", async () => {
    const { session, contents } = await hidden();
    const from = lastMain.get(contents.id)!;
    expect(request({ id: from.id, url: step2, method: "POST", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
    expect(session.blocked()).toContainEqual(expect.objectContaining({ target: "lpis", method: "POST" }));
  });

  test("Unterrahmen des Login-Fensters und Kurs-Tab bekommen keinen Kettenschritt (Kurs-Zweig streng)", async () => {
    const { contents } = await hidden();
    let prevented = false;
    contents.emit("will-frame-navigate", { url: step2, isMainFrame: false, preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(request({ url: step2, method: "GET", resourceType: "subFrame", webContentsId: contents.id })).toBe(false);
    expect(request({ url: step1, method: "GET", resourceType: "mainFrame", webContentsId: 9999 })).toBe(false);
  });

  test("nach gestopptem Login (gesperrter Schritt) kein weiterer Kettenschritt im sichtbaren Fenster", async () => {
    const { pending, window, contents } = await visible();
    expect(redirect(contents, `${root}WLDEL`)[0]).toBe(false);
    let prevented = false;
    contents.emit("will-redirect", { url: step2, isMainFrame: true, preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(request({ url: step2, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
    window.close();
    await expect(pending).resolves.toEqual({ kind: "blocked-redirect" });
  });

  test("200 am festen Endpunkt 2346 (auch tiefer) ist keine Landung; erst …/<sid>/DSP landet", async () => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, step1, 200)).toEqual([true, true]);
    expect(redirect(contents, `${node}2346/DSP`, 200)).toEqual([true, true]);
    expect(redirect(contents, step3, 200)).toEqual([true, true]);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root, since: expect.any(Number) } });
  });

  test("OIDC-Fehlerantwort auf einem Kettenschritt → lauter Hinweis, Ergebnis oidc-error, keine Marker", async () => {
    const { pending, window, contents } = await visible();
    expect(redirect(contents, `${node}2346?error=login_required&state=${marker}`)).toEqual([true, true]);
    expect(electron.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({ message: "oidc-fehler" }));
    window.close();
    await expect(pending).resolves.toEqual({ kind: "oidc-error" });
    expect(surfaces(window)).not.toContain(marker);
  });

  test("Landung mit Wurzel außerhalb des strengen Musters → laut session-root-failed (versteckt und sichtbar)", async () => {
    const landing = `${lpis}/kdcs/bach-s12/${"a".repeat(129)}/DSP`;
    const first = await hidden();
    expect(redirect(first.contents, landing)).toEqual([true, true]);
    await expect(first.pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "session-root-failed" } });
    const second = await visible();
    expect(redirect(second.contents, landing)).toEqual([true, true]);
    await expect(second.pending).resolves.toEqual({ kind: "session-root-failed" });
  });
});

describe("LB-ERK3-INT-N1 (GP23 G1/G2)", () => {
  const bach = "https://bach-id.wu.ac.at/realms/wu/broker/wu/endpoint";
  const oidc = `code=${marker}&state=${marker}`;

  test("G1: OIDC-Fehler, danach Ruhefrist abgelaufen, spätes Schließen → Host erhält oidc-error", async () => {
    const session = await setup();
    const pending = session.openLogin();
    const window = lastWindow();
    const contents = window.views[0]!.webContents;
    step(contents, bach);
    expect(redirect(contents, `${root}start?error=login_required&state=${marker}`)).toEqual([true, true]);
    vi.advanceTimersByTime(policy.appSession.loginIdleMs + 1);
    window.close();
    await expect(pending).resolves.toEqual({ kind: "oidc-error" });
  });

  test("G2: vorzeitiges Schließen des versteckten Fensters → sofort beendet, Bestätigung und Fensterzustand leer", async () => {
    const session = await setup();
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
    const window = lastWindow();
    const contents = window.webContents;
    step(contents, bach);
    const back = `${lpis}/kdcs/bach-s12/2346?${oidc}`;
    window.close();
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "window-closed" } });
    // Kein Login-Fenster mehr: kein laufender Login, die Anfrage fällt in den Kurs-Zweig (OIDC-Query gesperrt).
    expect(request({ url: back, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
    // `hiddenBusy` ist sofort frei: ein neuer Aufruf ist nicht `busy`.
    const next = session.port.check();
    expect(FakeWindow.all.length).toBe(2);
    lastWindow().close();
    await expect(next).resolves.toMatchObject({ ok: false, error: { details: "window-closed" } });
  });
});


describe("LB-INT10 (OR-GP18 §2): silentLogin mit Frist", () => {
  test("Frist schon abgelaufen → kein Fenster, keine Anfrage, timeout/too-late", async () => {
    const session = await setup();
    const before = FakeWindow.all.length;
    const result = await session.port.silentLogin({ at: 10, reason: "fire-deadline" }, { now: () => 10 });
    expect(result).toEqual({ ok: false, error: { code: "timeout", details: "too-late:fire-deadline" } });
    expect(FakeWindow.all.length).toBe(before);
  });
});

test("LB-TTL1: nach dem Erneuerungslimit fährt die versteckte Login-Kette nicht fort", async () => {
  const session = await setup();
  const clock = { now: () => clockMs / 1000 };
  const pending = session.port.silentLogin({ at: 1001, reason: "session-renewal" }, clock);
  const window = lastWindow();
  clockMs += 1_000;
  expect(step(window.webContents, "https://lpis.wu.ac.at/lpis")).toBe(false);
  await expect(pending).resolves.toMatchObject({ ok: false, error: { details: "early-renewal-deadline" } });
  expect(window.isDestroyed()).toBe(true);
});

describe("LB-34-AUDIT-N3 S9 (OR-SESSION §3.2): Abbruch der Lease im versteckten Fenster", () => {
  const renewal = (at = 1030) => ({ at, reason: "session-renewal" as const });
  const settled = async <T>(pending: Promise<T>) => Promise.race([pending, Promise.resolve("offen" as const)]);

  test("Abbruch schließt das Fenster sofort; späte did-navigate-Ereignisse ändern nichts; der Login-Platz ist frei", async () => {
    const session = await setup();
    const clock = { now: () => clockMs / 1000 };
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const pending = session.port.silentLogin(renewal(), clock, controller.signal);
    const window = lastWindow();
    expect(step(window.webContents, `${lpis}/lpis`)).toBe(true);
    controller.abort("protection-entered");
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "timeout", details: "login-aborted" } });
    expect(window.destroyed).toBe(true);
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    // Späte Ereignisse des abgebrochenen Fensters: keine Landung, kein zweites Ergebnis, kein Protokoll einer Landung.
    window.webContents.emit("did-navigate", {}, root, 200);
    window.webContents.emit("did-stop-loading");
    vi.advanceTimersByTime(policy.appSession.hiddenSettleMs + policy.appSession.hiddenTimeoutMs);
    const results = logs.filter((entry) => entry.event === "session.hidden-result");
    expect(results.map((entry) => (entry.fields as { reason: string }).reason)).toEqual(["aborted"]);
    // Der Platz ist frei: ein neuer Login öffnet ein neues Fenster statt „session-busy“.
    const next = session.port.silentLogin(OPEN, ANY_TIME);
    expect(lastWindow()).not.toBe(window);
    lastWindow().close();
    await expect(next).resolves.toMatchObject({ ok: false, error: { details: "window-closed" } });
  });

  test("GP41 G1: späte Ladeereignisse nach dem Abbruch legen keinen Timer an", async () => {
    const session = await setup();
    const controller = new AbortController();
    const pending = session.port.silentLogin(renewal(), { now: () => clockMs / 1000 }, controller.signal);
    const window = lastWindow();
    step(window.webContents, `${lpis}/lpis`);
    controller.abort("protection-entered");
    await settled(pending);
    const timers = vi.getTimerCount();
    window.webContents.emit("did-stop-loading");
    window.webContents.emit("did-navigate", {}, root, 200);
    expect(vi.getTimerCount()).toBe(timers);
  });

  test("schon abgebrochene Lease → kein Fenster, keine Anfrage", async () => {
    const session = await setup();
    const before = FakeWindow.all.length;
    const controller = new AbortController();
    controller.abort("protection-entered");
    const result = await session.port.silentLogin(renewal(), { now: () => clockMs / 1000 }, controller.signal);
    expect(result).toEqual({ ok: false, error: { code: "timeout", details: "login-aborted" } });
    expect(FakeWindow.all.length).toBe(before);
  });

  test("regulärer Abschluss räumt den Abbruch-Listener; ein späterer Abbruch ändert nichts", async () => {
    const session = await setup();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const pending = session.port.silentLogin(renewal(), { now: () => clockMs / 1000 }, controller.signal);
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    step(contents, root, 200);
    await expect(pending).resolves.toEqual({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root, since: 1_000 } });
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    controller.abort("protection-entered");
    expect(logs.filter((entry) => entry.event === "session.hidden-result")).toHaveLength(1);
  });
});

/**
 * LB-HOST1 (D-294/D-295/D-297): Host-Teil von N14 (5701f43) in der Kandidatenlinie, gleiche Testnamen. Unterschied: Ohne
 * Login-Strang gibt es kein `PortRunLimit`/`hardEnd` und kein `destroyLogin`; die harte Grenze ist die Port-Frist
 * (bei einer Lease höchstens deren Ende), eine wiederholte Zerstörung bestätigt das Ereignis `closed`.
 */
describe("LB-HOST1 (N14-Host-Teil): Grenzen synchron im Netzfilter, Freigabe nur nach Zerstörung", () => {
  const settled = async <T>(pending: Promise<T>) => Promise.race([pending, Promise.resolve("offen" as const)]);

  test("N14 (GP66 F1): an der harten Grenze sperrt der Netzfilter jede Anfrage des stillen Logins synchron (auch Unterressourcen), ohne auf einen Timer zu warten; das Fenster schließt", async () => {
    const session = await setup();
    const clock = { now: () => clockMs / 1000 };
    const start = clock.now();
    const pending = session.port.silentLogin(deadlineAt(start + 5, "fire-deadline"), clock, new AbortController().signal);
    const window = lastWindow();
    const contents = window.webContents;
    expect(step(contents, `${lpis}/lpis`)).toBe(true);
    const sub = { url: `${lpis}/favicon.ico`, method: "GET", resourceType: "image", webContentsId: contents.id };
    expect(request(sub)).toBe(true);
    // Uhr erreicht die Grenze, kein Timer ist gelaufen (Fake-Timer stehen).
    clockMs += 5_000;
    expect(request(sub)).toBe(false);
    expect(window.destroyed).toBe(true);
    expect(await pending).toEqual({ ok: false, error: { code: "timeout", details: "hard-end" } });
    // Späte Anfragen desselben Fensters bleiben gesperrt (auch Hauptrahmen, auch nach den Kurs-Regeln).
    expect(request({ url: `${root}DLVO?SPP=1`, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
  });

  test("N14 (GP66 F1): Port-Frist vom Typ fire-deadline wirkt im Login-Schritt (nicht nur session-renewal); Grenze schon vor dem ersten Laden → kein loadURL", async () => {
    const session = await setup();
    const clock = { now: () => clockMs / 1000 };
    const start = clock.now();
    const pending = session.port.silentLogin(deadlineAt(start + 2, "fire-deadline"), clock, undefined);
    const contents = lastWindow().webContents;
    clockMs += 2_000;
    expect(step(contents, `${lpis}/lpis`)).toBe(false);
    expect(await pending).toEqual({ ok: false, error: { code: "timeout", details: "hard-end" } });
    // Uhr, die die Grenze genau zwischen Fensteraufbau und erstem Laden überschreitet.
    let reads = 0;
    const late = { now: () => { reads += 1; return reads <= 2 ? clockMs / 1000 : clockMs / 1000 + 60; } };
    const second = session.port.silentLogin(deadlineAt(clockMs / 1000 + 30, "fire-deadline"), late, undefined);
    const window = lastWindow();
    expect(window.webContents.loaded).toEqual([]);
    expect(window.destroyed).toBe(true);
    expect(await second).toEqual({ ok: false, error: { code: "timeout", details: "hard-end" } });
  });

  test("N14 (GP66 F2): wirft window.destroy(), bleiben Sperre, Kennung und Port offen (kein zweites Fenster, keine Bestätigung); ein späterer erfolgreicher Versuch bestätigt und gibt frei", async () => {
    const session = await setup();
    const clock = { now: () => clockMs / 1000 };
    const controller = new AbortController();
    const pending = session.port.silentLogin(OPEN, clock, controller.signal);
    const window = lastWindow();
    const original = window.destroy.bind(window);
    let failures = 1;
    window.destroy = () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("destroy failed");
      }
      original();
    };
    controller.abort("protection-entered");
    expect(window.destroyed).toBe(false);
    expect(await settled(pending)).toBe("offen");
    expect(logs.map((entry) => entry.event)).toContain("session.hidden-destroy-failed");
    // Kein zweites verstecktes Fenster, solange das alte nicht nachweislich zerstört ist.
    const before = FakeWindow.all.length;
    expect(await session.port.silentLogin(OPEN, clock)).toEqual({ ok: false, error: { code: "busy", details: "session-busy" } });
    expect(FakeWindow.all.length).toBe(before);
    // Das beendete Fenster lädt nichts mehr.
    expect(request({ url: `${root}DLVO?SPP=1`, method: "GET", resourceType: "mainFrame", webContentsId: window.webContents.id })).toBe(false);
    expect(request({ url: `${lpis}/favicon.ico`, method: "GET", resourceType: "image", webContentsId: window.webContents.id })).toBe(false);
    // Ohne Login-Strang (kein destroyLogin) bestätigt das tatsächliche Schließen die Zerstörung.
    window.close();
    expect(window.destroyed).toBe(true);
    expect(await settled(pending)).toEqual({ ok: false, error: { code: "timeout", details: "login-aborted" } });
    const next = session.port.silentLogin(OPEN, clock);
    expect(lastWindow()).not.toBe(window);
    lastWindow().close();
    await next;
  });

  test("LB-HOST1: Host-Budget nie länger als die Port-Frist (auch fire-deadline)", async () => {
    const session = await setup();
    const pending = session.port.silentLogin(deadlineAt(1002, "fire-deadline"), { now: () => clockMs / 1000 });
    vi.advanceTimersByTime(1_999);
    expect(lastWindow().isDestroyed()).toBe(false);
    clockMs += 2_000;
    vi.advanceTimersByTime(1);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "timeout", details: "hard-end" } });
  });
});

describe("LB-HOST1-N1 (GP68 H1, D-299): Port-Frist endet laut, auch wenn das Fenster unbestätigt bleibt", () => {
  test("destroy() wirft, closed kommt nie → planmäßige Erneuerung endet an ihrer Frist laut (timeout, Session bleibt), kein zweites Fenster, keine Anfrage", async () => {
    const session = await setup();
    const clock = { now: () => clockMs / 1000 };
    const manager = new SessionManager(session.port, undefined, { log: (event, fields) => void logs.push({ event, fields }) });
    // Angemeldet (Epoche 1) über den echten Host-Port.
    const first = manager.ensure("job-b", deadlineAt(2000, "caller"), clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    const initial = lastWindow().webContents;
    step(initial, `${lpis}/lpis`);
    step(initial, root, 200);
    expect(await first).toEqual({ ok: true, value: root });
    // Planmäßige Früh-Erneuerung (Lease bis +30 s); das Fenster lässt sich nicht zerstören, closed bleibt aus.
    const renewing = manager.renewEarly({ jobId: "job-b", opening: 7, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(1100, "session-renewal"), clock });
    await vi.advanceTimersByTimeAsync(0);
    const window = lastWindow();
    expect(window.webContents).not.toBe(initial);
    window.destroy = () => { throw new Error("destroy failed"); };
    step(window.webContents, `${lpis}/lpis`);
    expect(step(window.webContents, "https://evil.example/login")).toBe(false);
    expect(logs.map((entry) => entry.event)).toContain("session.hidden-destroy-failed");
    const windows = FakeWindow.all.length;
    // An der Port-Frist (Lease-Ende 1030) endet das Warten laut.
    clockMs = 1_030_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await Promise.race([renewing, Promise.resolve("offen" as const)])).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(logs.map((entry) => entry.event)).toContain("session.port-unconfirmed");
    expect(logs.map((entry) => entry.event)).toContain("session.renewal-kept");
    expect(manager.snapshot()).toEqual({ baseUrl: root, epoch: manager.epoch });
    // Der Fensterplatz bleibt gesperrt: kein zweites Fenster, das alte Fenster sendet nichts.
    expect(await session.port.silentLogin(OPEN, clock)).toEqual({ ok: false, error: { code: "busy", details: "session-busy" } });
    expect(FakeWindow.all.length).toBe(windows);
    expect(request({ url: `${lpis}/favicon.ico`, method: "GET", resourceType: "image", webContentsId: window.webContents.id })).toBe(false);
    expect(window.destroyed).toBe(false);
  });

  test("GP68 G1: destroy() kehrt ohne Wurf zurück, das Fenster lebt aber weiter → keine Freigabe, laut", async () => {
    const session = await setup();
    const controller = new AbortController();
    const pending = session.port.silentLogin(OPEN, { now: () => clockMs / 1000 }, controller.signal);
    const window = lastWindow();
    window.destroy = () => undefined;
    controller.abort("protection-entered");
    expect(await Promise.race([pending, Promise.resolve("offen" as const)])).toBe("offen");
    expect(logs.map((entry) => entry.event)).toContain("session.hidden-destroy-failed");
    expect(await session.port.silentLogin(OPEN, { now: () => clockMs / 1000 })).toEqual({ ok: false, error: { code: "busy", details: "session-busy" } });
  });

  test("LB-HOST1-F2V (GP75 F2-Rest): Erneuerung über das Lease-Ende offen (destroy wirft, closed fehlt) → session.openLogin sperrt bis zum bestätigten Port-Ende", async () => {
    const session = await setup();
    const clock = { now: () => clockMs / 1000 };
    const manager = new SessionManager(session.port, undefined, { log: (event, fields) => void logs.push({ event, fields }) });
    const first = manager.ensure("job-b", deadlineAt(2000, "caller"), clock, { reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    const initial = lastWindow().webContents;
    step(initial, `${lpis}/lpis`);
    step(initial, root, 200);
    expect(await first).toEqual({ ok: true, value: root });
    const renewing = manager.renewEarly({ jobId: "job-b", opening: 7, neededUntil: 1e9, ttl: 1800, margin: 60, deadline: deadlineAt(1100, "session-renewal"), clock });
    await vi.advanceTimersByTimeAsync(0);
    const hidden = lastWindow();
    hidden.destroy = () => { throw new Error("destroy failed"); };
    step(hidden.webContents, `${lpis}/lpis`);
    expect(step(hidden.webContents, "https://evil.example/login")).toBe(false);
    clockMs = 1_030_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await Promise.race([renewing, Promise.resolve("offen" as const)])).toMatchObject({ ok: false, error: { code: "timeout" } });
    // Manager: Lease frei, kein stiller Versuch mehr (die Host-Sperre aus N8 greift hier nicht).
    expect(manager.silentAttemptRunning).toBe(false);
    const windows = FakeWindow.all.length;
    // Das versteckte Fenster besteht weiter: kein sichtbares Fenster in derselben Partition, laut.
    expect(await session.openLogin()).toEqual({ kind: "busy" });
    expect(await session.openLogin()).toEqual({ kind: "busy" });
    expect(FakeWindow.all.length).toBe(windows);
    expect(logs).toContainEqual({ event: "session.open-login-refused", fields: { reason: "hidden-login-open" } });
    expect(hidden.destroyed).toBe(false);
    // Bestätigtes Ende des versteckten Fensters (`closed`) → der Fensterplatz ist frei, das sichtbare Fenster öffnet sich.
    hidden.destroyed = true;
    hidden.emit("closed");
    await vi.advanceTimersByTimeAsync(0);
    void session.openLogin();
    expect(FakeWindow.all.length).toBe(windows + 1);
  });
});
