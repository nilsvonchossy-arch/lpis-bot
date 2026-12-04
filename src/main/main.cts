import { join } from "node:path";
import { app, BrowserWindow, session } from "electron";
import { attachExploration } from "./exploration-electron.cjs";
import { installTestNetwork } from "./test-netz.js";

// Netzriegel nur für Tests (LB-CI2, D-077): wirkt nur mit PLATZHIRSCH_TESTNETZ=sperren und nicht gepackter App.
installTestNetwork(app, () => session, process.env);

const exploration = process.argv.includes("--erkundung");

function openWindow(): void {
  const window = new BrowserWindow({
    width: 900,
    height: 640,
    webPreferences: {
      preload: join(__dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: exploration ? ["--platzhirsch-erkundung"] : [],
    },
  });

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

if (app.requestSingleInstanceLock()) {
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

  void app.whenReady().then(() => {
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => {
      respond(false);
    });
    openWindow();
  });
} else {
  app.quit();
}
