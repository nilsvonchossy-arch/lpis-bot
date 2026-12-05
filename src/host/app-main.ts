/**
 * UI-3-ANSCHLUSS (D-191, D-244): Verdrahtung des Engine-Hosts im Hauptprozess. Einziger Weg vom Electron-Einstieg zur
 * Engine (Riegel R1–R2): `src/main/main.cts` importiert nur dieses Modul, nichts anderes aus `src/host`.
 *
 * Baut aus den Teilen von UI-3 (OR-SHELL §1–§5): Session (H2, `persist:wu`, Netzfilter, Klick-Erlaubnis), Uhr (H3,
 * HEAD-Stichprobe über dieselbe Session), Tab je Auftrag (H1, verstecktes Fenster, `ElectronPageAdapter`), Store, IPC
 * (jede Nutzlast geprüft), Standby (AC-14), Alarm und Strom/Netz (UI-5b). Electron kommt als Schnittstelle herein; die
 * Logik ist mit Fakes getestet (P-008), echt läuft sie nur in CI bzw. bei Nils.
 *
 * Unter dem Testschalter (`PLATZHIRSCH_TESTNETZ=sperren`, ungepackt) stellt `installTestHooks` zusätzlich die Haken für
 * die Electron-Specs bereit (`test-hooks.ts`); in der gepackten App nie.
 */
import { join } from "node:path";
import type { BrowserWindow as BrowserWindowType, Session as ElectronSessionType } from "electron";
import { ElectronPageAdapter, hiddenJobWindows, type ElectronTab, type ElectronTabs, type JobWindowFactory } from "../adapters/electron-page-adapter.js";
import { createElectronTimeTransport, type ElectronClockHttp } from "../adapters/time-electron.js";
import { clockProbeFor } from "../core/clock/clock-probe.js";
import { ClockService } from "../core/clock/clock-service.js";
import { EngineClock } from "../core/clock/engine-clock.js";
import { appHostConfig } from "../core/config.js";
import type { Logger, PageAdapter } from "../core/ports.js";
import { installIpc, mainWindowSender, type IpcMainLike } from "../main/ipc.js";
import { appSession, lpisOrigin } from "../main/login-policy.js";
import { createPowerControl, type PowerMonitorLike, type PowerSaveBlockerLike } from "../main/power.js";
import { createElectronSession, type ElectronSession } from "../main/session-electron.cjs";
import { createAppStore } from "../main/store-app.js";
import { texts } from "../renderer/texte.js";
import type { AppEvent } from "../shared/app-bridge.js";
import { AlarmDriver, observingEmit, type NotificationLike, type NotificationOptions } from "./alarm-electron.js";
import { resolveClickMode } from "./click-mode.js";
import { errorKind } from "./details.js";
import { EngineHost } from "./engine-host.js";
import { PowerWatch, type PowerSourceLike } from "./power-watch.js";
import { installTestHooks, type TestHookElectron } from "./test-hooks-electron.js";

/** Die Teile von Electron, die der Host braucht (Fakes in Tests). */
export interface HostElectron {
  readonly BrowserWindow: new (options: object) => BrowserWindowType;
  readonly ipcMain: IpcMainLike;
  readonly powerSaveBlocker: PowerSaveBlockerLike;
  readonly powerMonitor: PowerMonitorLike & PowerSourceLike;
  readonly net: Pick<ElectronClockHttp<ElectronSessionType>, "request"> & { isOnline(): boolean };
  readonly session: { fromPartition(partition: string): ElectronSessionType };
  readonly Notification: (new (options: NotificationOptions) => NotificationLike) & { isSupported(): boolean };
  readonly dialog: {
    showMessageBox(window: BrowserWindowType, options: {
      readonly type: "question"; readonly buttons: string[]; readonly defaultId: number; readonly cancelId: number;
      readonly title: string; readonly message: string; readonly noLink: true;
    }): Promise<{ readonly response: number }>;
  };
}

export interface HostOptions {
  readonly electron: HostElectron;
  /** Hauptfenster (Oberfläche); `null`, solange keins offen ist. */
  readonly window: () => BrowserWindowType | null;
  readonly userData: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger?: Logger;
}

export interface StartedHost {
  readonly host: EngineHost;
  readonly session: ElectronSession;
  dispose(): void;
}

/** Konsolen-Logger ohne Werte aus LPIS (Felder sind geschlossene Codes, P-003). */
export const consoleLogger: Logger = {
  log: (event, fields) => console.log(JSON.stringify({ event, ...(fields ?? {}) })),
};

/**
 * Tab-Fabrik je Auftrag (H1): verstecktes Fenster in `persist:wu`, `ElectronPageAdapter` mit der Klick-Erlaubnis der
 * Session (D-198). Merkt sich, welcher Tab zu welchem Auftrag gehört (gesperrter POST → Meldung am Auftrag).
 */
export function jobPages(options: {
  readonly create: JobWindowFactory;
  readonly session: ElectronSession;
  readonly mode: () => "live" | "fake";
  readonly logger?: Logger;
}): { readonly createPage: (jobId: string) => PageAdapter; readonly jobOfTab: (webContentsId: number) => string | null } {
  const tabOwner = new Map<number, string>();
  const createPage = (jobId: string): PageAdapter => {
    const { first, tabs } = hiddenJobWindows(options.create);
    tabOwner.set(first.id, jobId);
    const tracked: ElectronTabs = {
      replace: async (old: ElectronTab) => {
        const next = await tabs.replace(old);
        tabOwner.set(next.id, jobId);
        return next;
      },
      close: (tab: ElectronTab) => {
        tabOwner.delete(tab.id);
        return tabs.close(tab);
      },
    };
    // Feuerfrist: Die Session kappt jede Erlaubnis auf jetzt + submitPermitWindowMs (3 s); mit Klick-Zeitvertrag des
    // Gates (Feuerphase) verkürzt der Adapter zusätzlich auf dessen `startBy` (D-198). Länger wird es nie.
    return new ElectronPageAdapter(first, tracked, { permitter: options.session, untilMonoMs: () => Number.POSITIVE_INFINITY },
      options.logger, options.mode());
  };
  return { createPage, jobOfTab: (id) => tabOwner.get(id) ?? null };
}

/** Startet den Host mit allen Teilen. Wirft nie nach außen; ein Fehler beim Lesen des Stores bleibt laut im Protokoll. */
export function startHost(options: HostOptions): StartedHost {
  const { electron, logger } = options;
  const clock = new EngineClock();
  let alarm: AlarmDriver | null = null;
  let host: EngineHost | null = null;
  let sendToWindow: (event: AppEvent) => void = () => undefined;
  const emit = observingEmit((event) => sendToWindow(event), () => alarm);

  const parent = options.window();
  const session = createElectronSession({
    texts: { ...texts.login },
    now: () => clock.now(),
    ...(logger ? { logger } : {}),
    ...(parent ? { parent } : {}),
    onSubmitBlocked: ({ webContentsId }) => {
      // Laut an den Auftrag (L5); nie Adresse oder Formularfelder.
      emit({ type: "notify", notice: { source: "session", jobId: pages.jobOfTab(webContentsId), level: "alarm", code: "session.submit-blocked" } });
    },
  });
  const transport = createElectronTimeTransport(clock, { fromPartition: (name) => electron.session.fromPartition(name), request: (request) => electron.net.request(request) });
  const clockService = new ClockService(clock, transport, clockProbeFor(`${lpisOrigin}/`), [], logger);
  const create: JobWindowFactory = (windowOptions) => new electron.BrowserWindow(windowOptions) as unknown as ReturnType<JobWindowFactory>;
  const pages = jobPages({
    create, session, ...(logger ? { logger } : {}),
    mode: () => resolveClickMode(options.env, lpisOrigin),
  });

  const store = createAppStore(join(options.userData, "daten"), logger);
  const control = createPowerControl(electron.powerSaveBlocker, electron.powerMonitor, () => host, logger);
  const power = new PowerWatch({
    source: electron.powerMonitor,
    // Electron liefert den Akkustand im Hauptprozess nicht (UI-5b): im Akkubetrieb „Akkustand unbekannt“.
    batteryPercent: () => null,
    online: () => electron.net.isOnline(),
    monoMs: () => clock.now() * 1000,
    armedCount: () => host?.activeCount() ?? 0,
    control,
    emit,
    interval: { every: (callback, ms) => setInterval(callback, ms), clear: (handle) => clearInterval(handle as ReturnType<typeof setInterval>) },
    pollMs: appHostConfig.onlinePollMs,
    ...(logger ? { logger } : {}),
  });

  host = new EngineHost({
    clock,
    wallNow: () => Date.now() / 1000,
    sessionPort: session.port,
    clockService,
    createPage: pages.createPage,
    store,
    emit,
    ...(logger ? { logger } : {}),
    env: options.env,
    lpisBaseUrl: lpisOrigin,
    openLogin: async () => {
      await session.openLogin();
    },
    // GP24 G2: Löschen bestätigt der Hauptprozess selbst (nativer Dialog, „Behalten“ ist Standard).
    confirmDelete: async (title) => {
      const window = options.window();
      if (!window || window.isDestroyed()) return false;
      const confirm = texts.app.jobs.removeConfirm;
      const answer = await electron.dialog.showMessageBox(window, {
        type: "question", buttons: [confirm.no, confirm.yes], defaultId: 0, cancelId: 0, title: confirm.label,
        message: `${confirm.question}\n${title}`, noLink: true,
      });
      return answer.response === 1;
    },
    onActiveChange: (active) => power.onActiveChange(active),
    alarms: { acknowledge: (jobId) => alarm?.acknowledge(jobId), test: () => alarm?.test() },
  });

  alarm = new AlarmDriver({
    clock: { nowMs: () => clock.now() * 1000 },
    createNotification: electron.Notification.isSupported() ? (notification) => new electron.Notification(notification) : null,
    window: () => options.window(),
    emit: (event) => sendToWindow(event),
    timer: { set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    texts: {
      title: texts.app.osNotification.title,
      fallback: texts.app.osNotification.fallback,
      body: (key) => (texts.app.osNotification.bodies as Readonly<Record<string, string>>)[key] ?? null,
    },
    ...(logger ? { logger } : {}),
  });

  const engine = host;
  const bridge = installIpc(electron.ipcMain, {
    host: engine,
    trusted: mainWindowSender(() => options.window()?.webContents.id ?? null),
    target: () => {
      const window = options.window();
      return window ? window.webContents : null;
    },
    ...(logger ? { logger } : {}),
  });
  sendToWindow = (event) => bridge.send(event);
  power.start();
  void engine.start().catch((error: unknown) => logger?.log("host.start-failed", { error: errorKind(error) }));
  logger?.log("host.wired", { partition: appSession.partition });
  return {
    host: engine,
    session,
    dispose: () => bridge.dispose(),
  };
}

/** Was `wireApp` gestartet hat (Protokoll und Tests). */
export type Wiring = "test-hooks" | "host";

/**
 * Einstieg aus `main.cts` (nicht im Erkundungsmodus, D-191 R1): Unter dem Testschalter mit `--h6` oder
 * `--adapter-vertrag` nur die Testhaken (Testpartition, Fake-LPIS auf 127.0.0.1), kein voller Host, damit die Specs
 * keinen Store und kein Login-Profil berühren. Sonst der volle Host. Ohne Testschalter gibt es die Haken nie, auch wenn
 * jemand die Schalter übergibt.
 */
export function wireApp(options: HostOptions & {
  readonly argv: readonly string[];
  readonly underTest: boolean;
  readonly testElectron: TestHookElectron;
}): { readonly wiring: Wiring; readonly started: StartedHost | null } {
  if (options.underTest && (options.argv.includes("--h6") || options.argv.includes("--adapter-vertrag"))) {
    installTestHooks(options.testElectron, options.argv, options.logger);
    return { wiring: "test-hooks", started: null };
  }
  return { wiring: "host", started: startHost(options) };
}
