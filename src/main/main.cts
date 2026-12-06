import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, net, Notification, powerMonitor, powerSaveBlocker, session, shell } from "electron";
import { attachExploration } from "./exploration-electron.cjs";
import { checkoutMarker, createBoot, startMode, testHooksEntry } from "./start-modus.js";
import { installTestNetwork, testNetworkVariable } from "./test-netz.js";

// Netzriegel nur für Tests (LB-CI2, D-077): wirkt nur mit PLATZHIRSCH_TESTNETZ=sperren und nicht gepackter App.
installTestNetwork(app, session, process.env);

/**
 * Härtung (AC-18, OR-SHELL §6): kein Remote-Debugging- und kein Inspect-Zugang. Playwright startet Electron in Tests mit
 * `--remote-debugging-port=0` und `--inspect=0`; erlaubt ist das nur in der ungepackten App unter dem Testschalter.
 * Sonst bricht die App laut ab (L5). Im Installer sperrt die Fuse `EnableNodeCliInspectArguments` zusätzlich `--inspect`.
 */
const debugSwitches = ["remote-debugging-port", "remote-debugging-pipe", "inspect", "inspect-brk", "inspect-port"] as const;
const underTest = !app.isPackaged && process.env[testNetworkVariable] === "sperren";
const debugRequested = debugSwitches.some((name) => app.commandLine.hasSwitch(name)) ||
  process.argv.some((argument) => /^--(?:remote-debugging-|inspect)/.test(argument));

// GP32 F1: Moduswahl vor jedem Laden von Host oder Testhaken (beides nur per dynamischem Import, siehe unten).
// GP33 F1: Testhaken nur im Projekt-Checkout (Marker im App-Ordner), nie aus einem Bündel oder Installer.
const mode = startMode(process.argv, underTest, underTest && existsSync(join(app.getAppPath(), checkoutMarker)));
const exploration = mode === "exploration";

/** Was der Test-Build der Haken bereitstellt (`src/testhaken/test-hooks-electron.ts`); bewusst ohne Typ-Import (R1c). */
interface TestHooksModule {
  installTestHooks(electron: unknown, argv: readonly string[], logger?: { log(event: string, fields?: Readonly<Record<string, string | number | boolean | null>>): void }): string[];
}

const logLine = (event: string, fields?: Readonly<Record<string, string | number | boolean | null>>) =>
  console.log(JSON.stringify({ event, ...(fields ?? {}) }));

/**
 * UI-3-ANSCHLUSS (D-191, D-244) und GP32 F1: einziger Import aus src/host (Riegel R2), dynamisch und nur im Modus
 * `host`. Der Erkundungsstart lädt ihn nie (R1); die Testhaken laden ihn nie.
 */
async function wire(): Promise<void> {
  if (mode === "host") {
    const { appLogger, startHost } = await import("../host/app-main.js");
    // LB-OBS1 (D-284): Konsole und Log-Datei unter userData/logs/, hinter einer P-003-Bereinigung.
    const logging = appLogger(app.getPath("userData"));
    startHost({
      electron: { BrowserWindow, ipcMain, powerSaveBlocker, powerMonitor, net, session, Notification, dialog, shell },
      window: () => mainWindow,
      userData: app.getPath("userData"),
      env: process.env,
      logger: logging.logger,
      logDir: logging.dir,
    });
    logLine("app.wiring", { wiring: "host" });
    return;
  }
  if (mode === "test-hooks") {
    // Getrennter Test-Build (`dist-test`), nur unter dem Testschalter; berechneter Pfad, damit `tsconfig.electron.json`
    // ihn nie ins Produkt-`dist` übersetzt (einzige erlaubte Stelle, Importtest R5).
    const hooks = (await import(pathToFileURL(join(__dirname, ...testHooksEntry)).href)) as TestHooksModule;
    const installed = hooks.installTestHooks({ BrowserWindow, session, net }, process.argv, { log: logLine });
    logLine("app.wiring", { wiring: "test-hooks", hooks: installed.join(",") });
  }
}

// Unter dem Testschalter ein frisches Profil je Lauf: kein Store, keine Cookies aus früheren Läufen (Specs, P-003).
if (underTest) {
  app.setPath("userData", mkdtempSync(join(tmpdir(), "platzhirsch-test-")));
}

let mainWindow: BrowserWindow | null = null;

function openWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 900,
    height: 640,
    webPreferences: {
      preload: join(__dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      additionalArguments: exploration ? ["--platzhirsch-erkundung"] : [],
    },
  });
  mainWindow = window;
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  // Navigations-Allowlist des Hauptfensters: leer. Es zeigt nur die lokale Oberfläche (loadFile), jede weitere Navigation
  // wird verworfen. Das Login-Fenster der Erkundung hat seine eigene Allowlist (exploration-policy.ts).
  window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  if (exploration) {
    attachExploration(window);
  }
  return window;
}

/** Oberfläche laden (GP33/GP36 N1: erst nach dem Verdrahten, nur über `boot`). */
function loadRenderer(window: BrowserWindow): Promise<void> {
  return window.loadFile(join(__dirname, "../renderer/index.html"));
}

// GP36 N1: eine Bereitschaftsschranke für Start und Wiederöffnen; geschlossene Fenster werden nicht mehr geladen.
const boot = createBoot(mode, { openWindow, wire, load: loadRenderer, alive: (window: BrowserWindow) => !window.isDestroyed() });

const fail = (event: string) => (error: unknown) => {
  logLine(event, { mode, error: error instanceof Error ? error.name : "unknown" });
  app.exit(1);
};

if (debugRequested && !underTest) {
  console.error("Platzhirsch startet nicht mit Debug-Zugang (Remote-Debugging oder Inspect).");
  app.exit(1);
} else if (app.requestSingleInstanceLock()) {
  app.on("second-instance", () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) {
      if (window.isMinimized()) {
        window.restore();
      }
      window.focus();
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      // GP36 N1: dieselbe Schranke wie der Start; lädt erst, wenn Host und IPC bereit sind (auch während des Imports).
      boot.reopen().catch(fail("app.load-failed"));
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  // Für jeden WebContents, auch künftige Fenster: keine Webviews, keine neuen Fenster, solange kein eigener Handler gilt.
  // Ein später gesetzter Handler (z. B. im Login-Fenster der Erkundung) ersetzt diesen Standard bewusst.
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });

  void app.whenReady().then(() => {
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => {
      respond(false);
    });
    session.defaultSession.on("will-download", (event) => event.preventDefault());
    // GP33 N1: Fenster → Host/Haken samt IPC-Handlern → Oberfläche laden. Nie im Erkundungsmodus verdrahtet. Ein
    // Fehler beim Verdrahten oder Laden scheitert laut (L5) und beendet die App.
    boot.start().catch(fail("app.boot-failed"));
  });
} else {
  app.quit();
}
