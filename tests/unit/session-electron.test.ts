import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import type { createElectronSession as CreateElectronSession, LoginTexts } from "../../src/main/session-electron.cjs";
import type { Result } from "../../src/core/ports.js";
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
  showMessageBox: vi.fn(async () => ({ response: 0 })),
};
const fakeSession = {
  webRequest: {
    onBeforeRequest: (handler: Handler) => { electron.handler = handler; },
    // LB-ERK3-INT: Electron kennt je Session nur einen Listener je Ereignis (PR-39 H2); der Test zählt die Anmeldungen.
    onBeforeRedirect: (handler: RedirectHandler) => { electron.redirectHandlers.push(handler); },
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
/**
 * 302 der letzten Hauptanfrage (`from`) auf `url`: `onBeforeRedirect` mit deren ID, Guard (`will-redirect`), dann der
 * Netzfilter mit derselben ID und bei Erfolg `did-navigate`. Liefert [Guard, Filter].
 */
function redirect(contents: FakeContents, url: string, status = 200, from = lastMain.get(contents.id)): [boolean, boolean] {
  if (!from) throw new Error("keine Hauptanfrage");
  for (const handler of electron.redirectHandlers.slice(-1)) {
    handler({ id: from.id, url: from.url, redirectURL: url, resourceType: "mainFrame", webContentsId: contents.id });
  }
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

describe("LB-ERK3-INT: OIDC-Rückleitung auf /kdcs/ (OR-ERK3 §2, D-211, N1/N2/ERG) in der App-Session", () => {
  const bach = "https://bach-id.wu.ac.at/realms/wu/broker/wu/endpoint";
  const oidc = `code=${marker}&state=${marker}&session_state=${marker}`;
  const contentsOf = (window: FakeWindow) => window.views[0]!.webContents;
  /** Versteckter silentLogin bis zur bach-id-Anfrage; liefert Ergebnis und Fenster-Inhalt. */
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

  test("H2: genau ein onBeforeRedirect-Listener je Session", async () => {
    const before = electron.redirectHandlers.length;
    await setup();
    expect(electron.redirectHandlers.length).toBe(before + 1);
  });

  test.each([
    ["E1 ohne Schrägstrich", `${root.slice(0, -1)}?${oidc}`],
    ["E2 ein Segment mehr", `${root}start?${oidc}`],
    ["N1 exakter Session-Pfad", `${root}?${oidc}`],
    ["ERG /KDCS/", `${lpis}/KDCS/bach-s12/A1B2C3/?${oidc}`],
  ] as const)("%s: belegte bach-id-Weiterleitung → LOGGED_IN mit sauberer Wurzel, keine Marker", async (_name, back) => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, back)).toEqual([true, true]);
    const result = await pending;
    expect(result).toMatchObject({ ok: true, value: { kind: "LOGGED_IN" } });
    if (result.ok && result.value.kind === "LOGGED_IN") expect(result.value.baseUrl.toLowerCase()).toBe(root.toLowerCase());
    expect(surfaces()).not.toContain(marker);
  });

  test.each([
    ["E3 WLDEL", `${root}WLDEL?${oidc}`],
    ["E3 LVDEL", `${root}LVDEL?${oidc}`],
    ["E3 abmelden", `${root}abmelden?${oidc}`],
    ["E3 Logout", `${root}Logout?${oidc}`],
    ["ERG /Kdcs/…/logout/", `${lpis}/Kdcs/bach-s12/A1B2C3/logout/?${oidc}`],
    ["E4 tiefer", `${root}c/d?${oidc}`],
    ["E9 oidc-plus-other", `${root}start?${oidc}&SPP=1`],
    ["E9 keine Query", `${root}start`],
    ["E11 Zeichen außerhalb S", `${lpis}/kdcs/bach!s12/A1B2C3/?${oidc}`],
    ["E11 Länge 129", `${lpis}/kdcs/${"a".repeat(129)}/A1B2C3/?${oidc}`],
    ["E11 kodiertes Punkt-Segment", `${lpis}/kdcs/bach-s12/x/%2e%2e/A1B2C3/?${oidc}`],
    ["E11 Tabulator", `${lpis}/kdcs/bach-s12/A1B2C3/st\tart?${oidc}`],
  ] as const)("%s: auch als bach-id-Weiterleitung gesperrt → laut blocked-redirect, keine Marker", async (_name, back) => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, back)[0]).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
    expect(surfaces()).not.toContain(marker);
  });

  test("E5: dieselbe Anfrage als POST im Netzfilter → gesperrt", async () => {
    const { session, contents } = await hidden();
    const from = lastMain.get(contents.id)!;
    const back = `${root}start?${oidc}`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: back, resourceType: "mainFrame", webContentsId: contents.id });
    expect(request({ id: from.id, url: back, method: "POST", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
    expect(session.blocked()).toContainEqual(expect.objectContaining({ target: "lpis", method: "POST" }));
  });

  test("E6: Weiterleitung von einer lpis-Anfrage (nicht bach-id) → gesperrt", async () => {
    const session = await setup();
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`);
    expect(redirect(contents, `${root}start?${oidc}`)[0]).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
  });

  test("E7: dritte Rückleitung im selben Login-Fenster → gesperrt", async () => {
    const { pending, window, contents } = await visible();
    const back = `${root}start?${oidc}`;
    // 302 statt Landung, damit das Fenster offen bleibt
    expect(redirect(contents, back, 302)).toEqual([true, true]);
    step(contents, bach);
    expect(redirect(contents, back, 302)).toEqual([true, true]);
    step(contents, bach);
    expect(redirect(contents, back, 302)[0]).toBe(false);
    window.close();
    await expect(pending).resolves.toEqual({ kind: "blocked-redirect" });
  });

  test("E8: Unterrahmen und Kurs-Tab bekommen die Rückleitung nie", async () => {
    const { contents } = await hidden();
    const from = lastMain.get(contents.id)!;
    const back = `${root}start?${oidc}`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: back, resourceType: "mainFrame", webContentsId: contents.id });
    expect(request({ id: from.id, url: back, method: "GET", resourceType: "subFrame", webContentsId: contents.id })).toBe(false);
    expect(request({ id: from.id, url: back, method: "GET", resourceType: "mainFrame", webContentsId: 9999 })).toBe(false);
  });

  test("E10: OIDC-Fehlerantwort auf einem Rückleitungspfad → lauter Hinweis, Ergebnis oidc-error, keine Marker", async () => {
    const { pending, window, contents } = await visible();
    const error = `${root}start?error=login_required&state=${marker}`;
    expect(redirect(contents, error)).toEqual([true, true]);
    expect(electron.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({ message: "oidc-fehler" }));
    window.close();
    await expect(pending).resolves.toEqual({ kind: "oidc-error" });
    expect(surfaces(window)).not.toContain(marker);
  });

  test("F1 (N1): exakter Session-Pfad mit OIDC-Query ohne belegte Weiterleitung → gesperrt", async () => {
    const { pending, contents } = await hidden();
    expect(step(contents, `${root}?${oidc}`, 200)).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
  });

  test("F3 (N2): jüngere bach-id-Anfrage bestätigt nicht die Weiterleitung einer älteren lpis-Anfrage", async () => {
    const session = await setup();
    const pending = session.port.silentLogin(OPEN, ANY_TIME);
    const contents = lastWindow().webContents;
    step(contents, `${lpis}/lpis`, 302, 7001);
    step(contents, bach, 302, 7002);
    expect(redirect(contents, `${root}start?${oidc}`, 200, { id: 7001, url: `${lpis}/lpis` })[0]).toBe(false);
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "blocked-redirect" } });
  });

  test("F3 (N2): belegte Weiterleitung gilt nur für dieselbe Request-ID", async () => {
    const { contents } = await hidden();
    const from = lastMain.get(contents.id)!;
    const back = `${root}start?${oidc}`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: back, resourceType: "mainFrame", webContentsId: contents.id });
    expect(request({ id: from.id + 500, url: back, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
  });

  test("F3 (N2): belegte Weiterleitung wird einmal verbraucht", async () => {
    const { contents } = await visible();
    const from = lastMain.get(contents.id)!;
    const back = `${root}start?${oidc}`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: back, resourceType: "mainFrame", webContentsId: contents.id });
    expect(request({ id: from.id, url: back, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(true);
    expect(request({ id: from.id, url: back, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
  });

  test("Landung mit Wurzel außerhalb des strengen Musters → laut session-root-failed (versteckt und sichtbar)", async () => {
    const back = `${lpis}/kdcs/bach.s12/A1B2C3/start?${oidc}`;
    const first = await hidden();
    expect(redirect(first.contents, back)).toEqual([true, true]);
    await expect(first.pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "session-root-failed" } });
    const second = await visible();
    expect(redirect(second.contents, back)).toEqual([true, true]);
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
    const from = lastMain.get(contents.id)!;
    const back = `${root}start?${oidc}`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: back, resourceType: "mainFrame", webContentsId: contents.id });
    window.close();
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "unavailable", details: "window-closed" } });
    // Kein Login-Fenster mehr: die alte Bestätigung gilt nicht, die Anfrage fällt in den Kurs-Zweig (OIDC-Query gesperrt).
    expect(request({ id: from.id, url: back, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
    // `hiddenBusy` ist sofort frei: ein neuer Aufruf ist nicht `busy`.
    const next = session.port.check();
    expect(FakeWindow.all.length).toBe(2);
    lastWindow().close();
    await expect(next).resolves.toMatchObject({ ok: false, error: { details: "window-closed" } });
  });
});

describe("LB-ERK4-INT: LPIS-Weiterleitung nach der Rückleitung (OR-ERK4 §1) in der App-Session", () => {
  const bach = "https://bach-id.wu.ac.at/realms/wu/broker/wu/endpoint";
  const oidc = `code=${marker}&state=${marker}&session_state=${marker}`;
  const back = `${root.slice(0, -1)}?${oidc}`;
  const other = root.replace(/\/[^/]+\/$/, "/OTHER/");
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
    const contents = window.views[0]!.webContents;
    step(contents, bach);
    return { session, pending, window, contents };
  }
  const blocked = { ok: false, error: { code: "unavailable", details: "blocked-redirect" } };
  const surfaces = (window?: FakeWindow) => JSON.stringify([logs, window?.titles ?? [], electron.showMessageBox.mock.calls]);

  test("G1: Rückleitung (302) und Server-Weiterleitung derselben Anfrage auf /kdcs/S1/S2/start?x=1 → LOGGED_IN, Wurzel /kdcs/S1/S2/", async () => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, back, 302)).toEqual([true, true]);
    expect(redirect(contents, `${root}start?x=1`)).toEqual([true, true]);
    const result = await pending;
    expect(result).toMatchObject({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root } });
    expect(surfaces()).not.toContain(marker);
  });

  test("G1 sichtbar: Form mit Schrägstrich, 200-Landung → LOGGED_IN, Fenster schließt", async () => {
    const { pending, window, contents } = await visible();
    expect(redirect(contents, back, 302)).toEqual([true, true]);
    expect(redirect(contents, `${root}start/`)).toEqual([true, true]);
    await expect(pending).resolves.toMatchObject({ kind: "LOGGED_IN", baseUrl: root });
    expect(surfaces(window)).not.toContain(marker);
  });

  test("G1c: Weiterleitung auf das strenge Session-Muster → bisherige Landung", async () => {
    const { pending, contents } = await hidden();
    redirect(contents, back, 302);
    expect(redirect(contents, `${root}start`, 302)).toEqual([true, true]);
    expect(redirect(contents, root)).toEqual([true, true]);
    await expect(pending).resolves.toMatchObject({ ok: true, value: { kind: "LOGGED_IN", baseUrl: root } });
  });

  test.each([
    ["G2 andere Session", `${other}start`],
    ["G3 WLDEL in X", `${root}WLDEL`],
    ["G3 Verbot in der Query", `${root}start?aktion=abmelden`],
    ["G3 Verbot prozentkodiert", `${root}start?aktion=%61bmelden`],
    ["G4 zwei Segmente mehr", `${root}start/more`],
    ["G5 OIDC-Schlüssel", `${root}start?code=${marker}`],
    ["G5 Fehlerschlüssel", `${root}start?error=login_required`],
    ["Rohform kodiertes Punkt-Segment", `${root}%2e%2e`],
  ] as const)("%s → gesperrt, laut blocked-redirect, keine Marker", async (_name, target) => {
    const { pending, contents } = await hidden();
    expect(redirect(contents, back, 302)).toEqual([true, true]);
    expect(redirect(contents, target)[0]).toBe(false);
    await expect(pending).resolves.toEqual(blocked);
    expect(surfaces()).not.toContain(marker);
  });

  test("G6: dasselbe Ziel als neue Navigation der Seite (neue Request-ID) → gesperrt", async () => {
    const { pending, contents } = await hidden();
    redirect(contents, back, 302);
    let stopped = false;
    contents.emit("will-frame-navigate", { url: `${root}start?x=1`, isMainFrame: true, preventDefault: () => { stopped = true; } });
    expect(stopped).toBe(true);
    await expect(pending).resolves.toEqual(blocked);
  });

  test("G6b: Weiterleitung einer anderen Anfrage (nicht der gezählten Rückleitung) → Guard und Filter sperren", async () => {
    const { pending, contents } = await hidden();
    redirect(contents, back, 302);
    expect(redirect(contents, `${root}start?x=1`, 200, { id: 99_999, url: back })[0]).toBe(false);
    await expect(pending).resolves.toEqual(blocked);
  });

  test("G6c: Filter ohne Beleg (nur Guard-Ereignis fehlt) → gesperrt", async () => {
    const { contents } = await hidden();
    redirect(contents, back, 302);
    const from = lastMain.get(contents.id)!;
    expect(request({ id: from.id, url: `${root}start?x=1`, method: "GET", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
  });

  test("G7: zweite Weiterleitung im selben Login-Fenster → gesperrt", async () => {
    const { pending, contents } = await hidden();
    redirect(contents, back, 302);
    expect(redirect(contents, `${root}start`, 302)).toEqual([true, true]);
    step(contents, bach);
    expect(redirect(contents, `${root}?${oidc}`, 302)).toEqual([true, true]);
    expect(redirect(contents, `${root}again?y=2`)[0]).toBe(false);
    await expect(pending).resolves.toEqual(blocked);
  });

  test("G8: 307 mit POST → Guard lässt durch, Netzfilter sperrt (Klasse lpis, POST)", async () => {
    const { session, contents } = await hidden();
    redirect(contents, back, 302);
    const from = lastMain.get(contents.id)!;
    const target = `${root}start?x=1`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: target, resourceType: "mainFrame", webContentsId: contents.id });
    let stopped = false;
    contents.emit("will-redirect", { url: target, isMainFrame: true, preventDefault: () => { stopped = true; } });
    expect(stopped).toBe(false);
    expect(request({ id: from.id, url: target, method: "POST", resourceType: "mainFrame", webContentsId: contents.id })).toBe(false);
    expect(session.blocked()).toContainEqual(expect.objectContaining({ target: "lpis", method: "POST" }));
  });

  test("G8b: Unterrahmen des Login-Fensters erhält die Freigabe nicht", async () => {
    const { contents } = await hidden();
    redirect(contents, back, 302);
    const from = lastMain.get(contents.id)!;
    const target = `${root}start?x=1`;
    electron.redirectHandlers.at(-1)!({ id: from.id, url: from.url, redirectURL: target, resourceType: "subFrame", webContentsId: contents.id });
    expect(request({ id: from.id, url: target, method: "GET", resourceType: "subFrame", webContentsId: contents.id })).toBe(false);
  });

  test("G10: Marker in X, Query-Schlüssel und -Wert → weder in Protokoll, Titel noch Dialog (zugelassen und gesperrt)", async () => {
    const first = await visible();
    redirect(first.contents, back, 302);
    expect(redirect(first.contents, `${root}PRIVATEX?PRIVATEKEY=PRIVATEVALUE`)).toEqual([true, true]);
    await expect(first.pending).resolves.toMatchObject({ kind: "LOGGED_IN", baseUrl: root });
    const second = await visible();
    redirect(second.contents, back, 302);
    expect(redirect(second.contents, `${other}PRIVATEX?PRIVATEKEY=PRIVATEVALUE`)[0]).toBe(false);
    second.window.close();
    await expect(second.pending).resolves.toMatchObject({ kind: "blocked-redirect" });
    for (const text of [surfaces(first.window), surfaces(second.window)]) {
      expect(text).not.toMatch(/PRIVATE|kdcs|A1B2C3/);
      expect(text).not.toContain(marker);
    }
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
