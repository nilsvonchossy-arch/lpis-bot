import type { ExplorationBridge } from "../shared/exploration.js";

if (process.argv.includes("--platzhirsch-erkundung")) {
  const { contextBridge, ipcRenderer }: {
    contextBridge: { exposeInMainWorld(key: string, value: ExplorationBridge): void };
    ipcRenderer: { invoke(channel: "exploration:run", ...args: Parameters<ExplorationBridge["run"]>): ReturnType<ExplorationBridge["run"]> };
  } = require("electron");
  contextBridge.exposeInMainWorld("exploration", {
    run: (command) => ipcRenderer.invoke("exploration:run", command),
  });
}
