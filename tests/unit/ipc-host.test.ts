import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { appCommandTypes, type AppEvent } from "../../src/shared/app-bridge.js";
import { installIpc, ipcChannels, mainWindowSender, type IpcSenderEvent } from "../../src/main/ipc.js";
import { createPowerControl } from "../../src/main/power.js";

/** UI-3-H4: IPC (jede Nutzlast geprüft, nur das Hauptfenster), Standby und Preload. Electron als Fake (P-008). */
function fakeIpc() {
  const handlers = new Map<string, (event: IpcSenderEvent, message: unknown) => Promise<unknown>>();
  return {
    handlers,
    ipcMain: { handle: (channel: string, listener: never) => void handlers.set(channel, listener), removeHandler: (channel: string) => void handlers.delete(channel) },
  };
}
const fromWindow: IpcSenderEvent = { sender: { id: 7 }, senderFrame: { url: "file:///app/dist/renderer/index.html" } };

describe("IPC", () => {
  test("gültiger Befehl erreicht den Host; ungültige Nutzlast, unbekannter Typ und fremder Absender werden abgelehnt", async () => {
    const { handlers, ipcMain } = fakeIpc();
    const invoke = vi.fn(async () => ({ ok: true, value: { id: "job-1" } }));
    const logs: { event: string; fields: unknown }[] = [];
    installIpc(ipcMain, {
      host: { invoke } as never, trusted: mainWindowSender(() => 7), target: () => null,
      logger: { log: (event, fields) => void logs.push({ event, fields }) },
    });
    const handle = handlers.get(ipcChannels.invoke);
    if (!handle) throw new Error("kein Handler");
    expect(await handle(fromWindow, { type: "job.delete", payload: { id: "job-1" } })).toEqual({ ok: true, value: { id: "job-1" } });
    expect(invoke).toHaveBeenCalledWith("job.delete", { id: "job-1" });
    const invalid = { ok: false, error: { code: "invalid-payload" } };
    expect(await handle(fromWindow, { type: "job.delete", payload: { id: "job-1", secret: "Marker-4711" } })).toEqual(invalid);
    expect(await handle(fromWindow, { type: "data.deleteAll", payload: {} })).toEqual(invalid);
    for (const foreign of [
      { sender: { id: 8 }, senderFrame: fromWindow.senderFrame },
      { sender: { id: 7 }, senderFrame: { url: "https://lpis.example/", parent: null } },
      { sender: { id: 7 }, senderFrame: { url: "file:///x", parent: {} } },
      { sender: { id: 7 }, senderFrame: null },
    ]) {
      expect(await handle(foreign, { type: "job.delete", payload: { id: "job-1" } })).toEqual(invalid);
    }
    expect(invoke).toHaveBeenCalledTimes(1);
    // Protokoll ohne Inhalt der abgelehnten Nutzlast.
    expect(JSON.stringify(logs)).not.toContain("Marker-4711");
    expect(logs.map(({ event }) => event)).toEqual(["ipc.rejected", "ipc.rejected", ...Array(4).fill("ipc.untrusted-sender")]);
  });

  test("Rückweg: Antwort und Ereignis außerhalb des Vertrags werden nicht gesendet", async () => {
    const { handlers, ipcMain } = fakeIpc();
    const sent: unknown[] = [];
    const bridge = installIpc(ipcMain, {
      host: { invoke: async () => ({ ok: true, value: { id: "job-1", baseUrl: "https://x/kdcs/1/2/" } }) } as never,
      trusted: () => true, target: () => ({ isDestroyed: () => false, send: (_channel: string, event: AppEvent) => void sent.push(event) }),
    });
    expect(await handlers.get(ipcChannels.invoke)?.(fromWindow, { type: "job.delete", payload: { id: "job-1" } })).toEqual({
      ok: false, error: { code: "unavailable" },
    });
    bridge.send({ type: "job.removed", id: "job-1" });
    bridge.send({ type: "job.removed", id: "job-1", baseUrl: "x" } as never);
    bridge.send({ type: "geheim" } as never);
    expect(sent).toEqual([{ type: "job.removed", id: "job-1" }]);
    bridge.dispose();
    expect(handlers.size).toBe(0);
  });
});

describe("Standby (AC-14)", () => {
  test("Sperre nur, solange etwas scharf ist; nach dem Aufwachen ruft der Host resume", () => {
    const listeners = new Map<string, () => void>();
    const blocker = { start: vi.fn(() => 3), stop: vi.fn(), isStarted: vi.fn(() => true) };
    const resume = vi.fn();
    const power = createPowerControl(blocker, { on: (event, listener) => listeners.set(event, listener) }, () => ({ resume }));
    power.setActive(true);
    power.setActive(true);
    expect(blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
    expect(power.blocking).toBe(true);
    power.setActive(false);
    expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(3);
    expect(power.blocking).toBe(false);
    listeners.get("resume")?.();
    expect(resume).toHaveBeenCalledOnce();
  });
});

describe("Preload (Sandbox: nur require(\"electron\"))", () => {
  // Ohne Kommentare geprüft (die Doku im Kopf nennt require("electron") wörtlich).
  const preload = readFileSync(new URL("../../src/preload/preload.cts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

  test("Befehlsliste und Kanäle stimmen mit app-bridge.ts und ipc.ts überein", () => {
    const list = /const commandTypes: readonly AppCommandType\[\] = \[([\s\S]*?)\];/.exec(preload)?.[1] ?? "";
    expect([...list.matchAll(/"([^"]+)"/g)].map(([, type]) => type)).toEqual([...appCommandTypes]);
    expect(preload).toContain(`"${ipcChannels.invoke}"`);
    expect(preload).toContain(`"${ipcChannels.event}"`);
  });

  test("nur Typ-Importe (kein eigenes Modul im Sandbox-Preload), kein ipcRenderer-Durchgriff", () => {
    expect(preload.match(/^import (?!type ).*$/gm) ?? []).toEqual([]);
    expect([...preload.matchAll(/require\("([^"]+)"\)/g)].map(([, name]) => name)).toEqual(["electron"]);
    const exposed = [...preload.matchAll(/exposeInMainWorld\("(\w+)", (\w+)\)/g)].map(([, key, value]) => [key, value]);
    expect(exposed).toEqual([["exploration", "exploration"], ["platzhirsch", "platzhirsch"]]);
    expect(preload).not.toMatch(/exposeInMainWorld\([^)]*ipcRenderer/);
  });
});
