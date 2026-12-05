import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, net, Notification, powerMonitor, powerSaveBlocker, session } from "electron";
// UI-3-ANSCHLUSS (D-191, D-244): einziger Import aus src/host (Riegel R2); die Erkundung erreicht ihn nie (R1).
import { consoleLogger, wireApp } from "../host/app-main.js";
import { attachExploration } from "./exploration-electron.cjs";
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

const exploration = process.argv.includes("--erkundung");

// Unter dem Testschalter ein frisches Profil je Lauf: kein Store, keine Cookies aus früheren Läufen (Specs, P-003).
if (underTest) {
  app.setPath("userData", mkdtempSync(join(tmpdir(), "platzhirsch-test-")));
}

let mainWindow: BrowserWindow | null = null;

function openWindow(): void {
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

  void window.loadFile(join(__dirname, "../renderer/index.html")).catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
}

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
      openWindow();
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
    openWindow();
    // Engine-Host (UI-3): nicht im Erkundungsmodus. Der Host liest beim Start nur den Store, kein Netz.
    if (!exploration) {
      const { wiring } = wireApp({
        electron: { BrowserWindow, ipcMain, powerSaveBlocker, powerMonitor, net, session, Notification, dialog },
        testElectron: { BrowserWindow, session, net },
        window: () => mainWindow,
        userData: app.getPath("userData"),
        env: process.env,
        logger: consoleLogger,
        argv: process.argv,
        underTest,
      });
      console.log(JSON.stringify({ event: "app.wiring", wiring }));
    }
  });
} else {
  app.quit();
}
