/**
 * UI-3-H2 (OR-SHELL §2, AC-02, AC-03, AC-11, AC-17): Session der App in der Partition `persist:wu`.
 *
 * - `port.check()` / `port.silentLogin()` (SessionPort für den SessionManager) laufen in einem versteckten Fenster
 *   derselben Partition. Es folgt nur den Weiterleitungen, die die Login-Policy zulässt, höchstens 12 Hauptschritte und
 *   mit Zeitgrenze. Es wird nichts in Login-Seiten injiziert (kein Skript, kein Preload); gelesen werden nur Ziel-URL
 *   und Status.
 * - `openLogin()` zeigt ein sichtbares Fenster mit dem Host im Titel, lauter Hinweis bei gesperrter Weiterleitung und
 *   nach dem Ruhe-Zeitlimit (OR-ERK1 §3).
 * - Ein Netzfilter für die ganze Partition: Login-Fenster nach `canLoadLoginRequest`, die Uhr-Stichprobe genau `HEAD /`
 *   ohne Fenster (PR-26 I2), alle anderen Fenster (Kurs-Tabs) nach `canLoadCourseRequest`. Alles andere wird gesperrt
 *   und gezählt, nur als Klasse (nie eine Adresse; `code`/`state` gelangen nie in Logs).
 *
 * Riegel D-191 R1: Importiert nur die Login-Policy, Typen aus `ports.ts` und Electron. Texte kommen vom Aufrufer
 * (P-004: sie stehen in `texte.ts`).
 */
import { BrowserWindow, session as electronSession, WebContentsView, dialog, type Session, type WebContents } from "electron";
import type { Logger, Result, SessionPort, SessionStatus } from "../core/ports.js";
import {
  appSession, canLoadCourseRequest, canLoadLoginRequest, canNavigateLogin, chromeUserAgent, isClockProbeRequest,
  loginLandingRoot, lpisEntry, lpisOrigin, requestClass,
} from "./login-policy.js";

/** Texte des sichtbaren Login-Fensters; der Aufrufer liefert sie aus `texte.ts`. */
export interface LoginTexts {
  readonly title: string;
  readonly halted: string;
  readonly blocked: string;
  readonly idle: string;
  readonly ok: string;
  readonly failed: string;
}

export type InteractiveLoginResult =
  | { readonly kind: "LOGGED_IN"; readonly baseUrl: string; readonly since: number }
  | { readonly kind: "blocked-redirect" | "idle-timeout" | "closed-by-user" | "busy" };

export interface BlockedCount {
  readonly target: ReturnType<typeof requestClass>;
  readonly method: string;
  readonly resourceType: string;
  readonly count: number;
}

export interface ElectronSessionOptions {
  readonly texts: LoginTexts;
  /** Engine-Uhr in Unix-Sekunden für `since`. */
  readonly now: () => number;
  readonly logger?: Logger;
  readonly parent?: BrowserWindow;
  /**
   * Formular-POST aus Kurs-Tabs (Anmeldung nach echtem Klick) zulassen. Standard `false` wie OR-SHELL §2 („nur GET“);
   * die Entscheidung liegt beim Orchestrator (siehe Rückgabe UI-3-H2).
   */
  readonly allowFormSubmit?: boolean;
  /** Nur Tests: Partition statt `persist:wu`. */
  readonly session?: Session;
}

export interface ElectronSession {
  readonly port: SessionPort;
  openLogin(): Promise<InteractiveLoginResult>;
  blocked(): readonly BlockedCount[];
}

interface RequestDetails {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly webContentsId?: number;
}

interface GuardEvent {
  readonly url: string;
  readonly isMainFrame?: boolean;
  preventDefault(): void;
}

type Mode = "check" | "silent";
/** `stop`: Ergebnis steht fest, Anfrage abbrechen, ohne sie als gesperrt zu zählen (z. B. `check` vor dem Login-Host). */
type MainStep = (allowed: boolean, url: string) => "continue" | "cancel" | "stop";

const knownMethods = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]);
const knownTypes = new Set([
  "mainFrame", "subFrame", "stylesheet", "script", "image", "font", "object", "xhr", "ping", "cspReport", "media", "webSocket", "other",
]);
const ok = <T,>(value: T): Result<T> => ({ ok: true, value });
const err = (code: "timeout" | "unavailable" | "busy", details: string): Result<never> => ({ ok: false, error: { code, details } });

export function createElectronSession(options: ElectronSessionOptions): ElectronSession {
  const browser = options.session ?? electronSession.fromPartition(appSession.partition);
  const log = (event: string, fields?: Readonly<Record<string, string | number | boolean | null>>) => {
    try {
      options.logger?.log(event, fields);
    } catch {
      // Ein werfender Logger darf die Session nicht stören.
    }
  };
  browser.setUserAgent(chromeUserAgent(browser.getUserAgent()));
  browser.setPermissionCheckHandler(() => false);
  browser.setPermissionRequestHandler((_contents: unknown, _permission: unknown, respond: (allow: boolean) => void) => respond(false));
  browser.on("will-download", (event: { preventDefault(): void }) => event.preventDefault());

  /** Login-Fenster (versteckt oder sichtbar): je WebContents-ID der Rückruf für Hauptschritte. */
  const loginSteps = new Map<number, MainStep>();
  const stopped = new Set<number>();
  const counts = new Map<string, BlockedCount>();

  function count(details: RequestDetails): void {
    const method = knownMethods.has(details.method) ? details.method : "other";
    const resourceType = knownTypes.has(details.resourceType) ? details.resourceType : "other";
    const target = requestClass(details.url);
    const key = `${target}|${method}|${resourceType}`;
    const previous = counts.get(key);
    counts.set(key, { target, method, resourceType, count: Math.min((previous?.count ?? 0) + 1, 999) });
    log("session.request-blocked", { target, method, resourceType });
  }

  function decide(details: RequestDetails): "allow" | "block" | "stop" {
    const verdict = (allowed: boolean) => allowed ? "allow" as const : "block" as const;
    const id = details.webContentsId;
    const step = id === undefined ? undefined : loginSteps.get(id);
    if (step && id !== undefined) {
      const mainFrame = details.resourceType === "mainFrame";
      const allowed = !(mainFrame && stopped.has(id)) && canLoadLoginRequest(details.url, details.method, details.resourceType);
      if (!mainFrame) return verdict(allowed);
      const next = step(allowed, details.url);
      return next === "stop" ? "stop" : verdict(allowed && next === "continue");
    }
    if (id === undefined) return verdict(isClockProbeRequest(details.url, details.method));
    return verdict(canLoadCourseRequest(details.url, details.method, details.resourceType, options.allowFormSubmit === true));
  }

  browser.webRequest.onBeforeRequest((details: RequestDetails, respond: (result: { cancel: boolean }) => void) => {
    let verdict: "allow" | "block" | "stop" = "block";
    try {
      verdict = decide(details);
    } catch {
      verdict = "block";
    }
    if (verdict === "block") count(details);
    respond({ cancel: verdict !== "allow" });
  });

  function guardNavigation(contents: WebContents, onBlocked: () => void): void {
    const guard = (event: GuardEvent) => {
      const mainFrame = event.isMainFrame === true;
      if (!canNavigateLogin(event.url, mainFrame) || (mainFrame && stopped.has(contents.id))) {
        event.preventDefault();
        if (mainFrame) onBlocked();
      }
    };
    contents.on("will-frame-navigate", guard);
    contents.on("will-redirect", guard);
    contents.setWindowOpenHandler(() => {
      onBlocked();
      return { action: "deny" };
    });
  }

  let hiddenBusy = false;

  function navigateHidden(mode: Mode): Promise<Result<SessionStatus>> {
    if (hiddenBusy) return Promise.resolve(err("busy", "session-busy"));
    hiddenBusy = true;
    return new Promise<Result<SessionStatus>>((resolve) => {
      const window = new BrowserWindow({
        show: false, width: 900, height: 720,
        webPreferences: { session: browser, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const contents = window.webContents;
      const id = contents.id;
      const notLoggedIn: SessionStatus = { kind: mode === "check" ? "LOGGED_OUT" : "INTERACTIVE_REQUIRED" };
      let steps = 0;
      let done = false;
      let settle: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: Result<SessionStatus>, reason: string) => {
        if (done) return;
        done = true;
        clearTimeout(settle);
        clearTimeout(total);
        loginSteps.delete(id);
        stopped.delete(id);
        hiddenBusy = false;
        log("session.hidden-result", { mode, reason, steps, status: result.ok ? result.value.kind : result.error.code });
        if (!window.isDestroyed()) window.destroy();
        resolve(result);
      };
      const total = setTimeout(() => finish(err("timeout", "hidden-timeout"), "timeout"), appSession.hiddenTimeoutMs);
      loginSteps.set(id, (allowed, url) => {
        clearTimeout(settle);
        if (done) return "stop";
        if (!allowed) {
          // L5: gesperrte Weiterleitung im versteckten Fenster → laut, kein weiterer Schritt.
          stopped.add(id);
          finish(err("unavailable", "blocked-redirect"), "blocked-redirect");
          return "cancel";
        }
        if (mode === "check" && URL.parse(url)?.origin !== lpisOrigin) {
          // `check` fragt nur LPIS: eine Weiterleitung zum Login heißt „abgemeldet“, ohne den Login-Host zu laden.
          finish(ok(notLoggedIn), "login-redirect");
          return "stop";
        }
        steps += 1;
        if (steps > appSession.maxSteps) {
          finish(err("unavailable", "step-limit"), "step-limit");
          return "stop";
        }
        return "continue";
      });
      guardNavigation(contents, () => {
        stopped.add(id);
        finish(err("unavailable", "blocked-redirect"), "blocked-redirect");
      });
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        const root = status === 200 ? loginLandingRoot(url) : undefined;
        if (root) finish(ok({ kind: "LOGGED_IN", baseUrl: root, since: options.now() }), "landing");
      });
      contents.on("did-stop-loading", () => {
        clearTimeout(settle);
        // Keine Weiterleitung mehr: Die Seite wartet auf eine Eingabe (Login) → nicht angemeldet.
        settle = setTimeout(() => finish(ok(notLoggedIn), "settled"), appSession.hiddenSettleMs);
      });
      contents.on("did-fail-load", (_event: unknown, code: number, _description: string, _url: string, mainFrame: boolean) => {
        // -3 = ERR_ABORTED: eigene Sperre oder Abbruch; das Ergebnis steht dann schon fest.
        if (mainFrame && code !== -3) finish(err("unavailable", "load-failed"), "load-failed");
      });
      contents.on("render-process-gone", () => finish(err("unavailable", "crashed"), "crashed"));
      void contents.loadURL(lpisEntry).catch(() => undefined);
    });
  }

  let interactive: Promise<InteractiveLoginResult> | undefined;
  let interactiveWindow: BrowserWindow | undefined;

  function openLogin(): Promise<InteractiveLoginResult> {
    if (interactive) {
      interactiveWindow?.focus();
      return interactive;
    }
    const { texts } = options;
    interactive = new Promise<InteractiveLoginResult>((resolve) => {
      const login = new BrowserWindow({
        ...(options.parent ? { parent: options.parent, modal: true } : {}),
        width: 900, height: 720, title: texts.title,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      interactiveWindow = login;
      login.removeMenu();
      login.on("page-title-updated", (event: { preventDefault(): void }) => event.preventDefault());
      const view = new WebContentsView({
        webPreferences: { session: browser, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const contents = view.webContents;
      const id = contents.id;
      login.contentView.addChildView(view);
      const resize = () => {
        const [width, height] = login.getContentSize();
        view.setBounds({ x: 0, y: 0, width: width ?? 0, height: height ?? 0 });
      };
      login.on("resize", resize);
      resize();

      let halt: "blocked-redirect" | "idle-timeout" | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let root: string | undefined;
      const warn = (kind: "blocked-redirect" | "idle-timeout") => {
        if (halt === "blocked-redirect" || halt === kind || login.isDestroyed()) return;
        halt = kind;
        if (kind === "blocked-redirect") stopped.add(id);
        log("session.login-halted", { reason: kind });
        login.setTitle(`${texts.title} · ${texts.halted}`);
        // Laut (L5), nie mit Adresse; kein automatisches Schließen.
        void dialog.showMessageBox(login, {
          type: "warning", title: texts.halted, message: kind === "blocked-redirect" ? texts.blocked : texts.idle, buttons: [texts.ok],
        }).catch(() => undefined);
      };
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => warn("idle-timeout"), appSession.loginIdleMs);
      };
      loginSteps.set(id, (allowed) => {
        if (!allowed) {
          warn("blocked-redirect");
          return "cancel";
        }
        if (halt === "idle-timeout") halt = undefined;
        armIdle();
        return "continue";
      });
      armIdle();
      guardNavigation(contents, () => warn("blocked-redirect"));
      contents.on("did-navigate", (_event: unknown, url: string, status: number) => {
        const host = URL.parse(url)?.hostname;
        if (host && canNavigateLogin(url, true) && !halt) login.setTitle(`${texts.title} · 🔒 ${host}`);
        root = status === 200 && !stopped.has(id) ? loginLandingRoot(url) : undefined;
        if (root) login.close();
      });
      login.on("closed", () => {
        clearTimeout(idleTimer);
        const blocked = stopped.has(id);
        loginSteps.delete(id);
        stopped.delete(id);
        interactive = undefined;
        interactiveWindow = undefined;
        if (!contents.isDestroyed()) contents.close();
        const result: InteractiveLoginResult = blocked
          ? { kind: "blocked-redirect" }
          : root ? { kind: "LOGGED_IN", baseUrl: root, since: options.now() } : { kind: halt ?? "closed-by-user" };
        log("session.login-result", { result: result.kind });
        resolve(result);
      });
      void contents.loadURL(lpisEntry).catch(() => {
        if (!login.isDestroyed()) login.setTitle(texts.failed);
      });
    });
    return interactive;
  }

  return {
    port: {
      check: () => navigateHidden("check"),
      silentLogin: () => navigateHidden("silent"),
    },
    openLogin,
    blocked: () => [...counts.values()],
  };
}
