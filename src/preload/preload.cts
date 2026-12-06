import type { AppBridge, AppCommandType, AppEvent } from "../shared/app-bridge.js";
import type { ExplorationBridge } from "../shared/exploration.js";

/**
 * Preload (OR-SHELL §5, UI-3-H4). Läuft im Sandbox-Preload: nur `require("electron")`, keine eigenen Module. Darum
 * stehen Kanäle und Befehlsliste hier wörtlich; ein Test hält sie deckungsgleich mit `ipc.cts` und `app-bridge.ts`.
 * Die Oberfläche bekommt nur `window.platzhirsch` (`invoke`, `subscribe`), nie `ipcRenderer` selbst. Der Hauptprozess
 * prüft jede Nutzlast trotzdem vollständig (`ipc-contract.ts`).
 */
const { contextBridge, ipcRenderer }: {
  contextBridge: { exposeInMainWorld(key: string, value: unknown): void };
  ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(channel: string, listener: (event: unknown, payload: AppEvent) => void): void;
    removeListener(channel: string, listener: (event: unknown, payload: AppEvent) => void): void;
  };
} = require("electron");

if (process.argv.includes("--platzhirsch-erkundung")) {
  const exploration: ExplorationBridge = {
    run: (command) => ipcRenderer.invoke("exploration:run", command) as ReturnType<ExplorationBridge["run"]>,
  };
  contextBridge.exposeInMainWorld("exploration", exploration);
} else {
  const commandTypes: readonly AppCommandType[] = [
    "app.snapshot", "job.create", "job.update", "job.delete", "job.arm", "job.disarm", "job.stop", "job.runNow",
    "session.openLogin", "plan.load", "alarm.acknowledge", "alarm.test", "app.openLogFolder",
  ];
  const platzhirsch: AppBridge = {
    // GP24 G2: Der Hauptprozess fragt vor dem Löschen selbst nach (nativer Dialog).
    hostConfirmsDelete: true,
    invoke: (type, payload) => {
      if (!commandTypes.includes(type)) {
        return Promise.resolve({ ok: false, error: { code: "invalid-payload" } });
      }
      return ipcRenderer.invoke("platzhirsch:invoke", { type, payload }) as never;
    },
    subscribe: (listener) => {
      const forward = (_event: unknown, payload: AppEvent) => listener(payload);
      ipcRenderer.on("platzhirsch:event", forward);
      return () => ipcRenderer.removeListener("platzhirsch:event", forward);
    },
  };
  contextBridge.exposeInMainWorld("platzhirsch", platzhirsch);
}
