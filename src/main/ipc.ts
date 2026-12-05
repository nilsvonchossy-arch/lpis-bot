/**
 * IPC zwischen Oberfläche und Engine-Host (OR-SHELL §5, D-179, UI-3-H4).
 * - Ein Kanal für Befehle (`platzhirsch:invoke`), einer für Ereignisse (`platzhirsch:event`).
 * - Jede Nutzlast wird mit `validateCommand` geprüft; Unbekanntes wird abgelehnt (`invalid-payload`) und protokolliert,
 *   ohne den Inhalt ins Protokoll zu schreiben.
 * - Nur das eigene Hauptfenster darf Befehle schicken (Absender-Prüfung); fremde Frames werden abgewiesen.
 * - Auch der Rückweg trägt nur Vertragsdaten: Antworten und Ereignisse werden vor dem Senden geprüft; eine
 *   Abweichung wird nicht gesendet, sondern laut protokolliert (verhindert z. B. das Durchreichen eines Session-Pfads).
 */
import type { Logger } from "../core/ports.js";
import type { AppCommandType, AppEvent, AppReply } from "../shared/app-bridge.js";
import { validateCommand, validateEvent, validateReply } from "../shared/ipc-contract.js";

export const ipcChannels = { invoke: "platzhirsch:invoke", event: "platzhirsch:event" } as const;

export interface IpcSenderEvent {
  readonly sender: { readonly id: number };
  readonly senderFrame?: { readonly url: string; readonly parent?: unknown } | null;
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcSenderEvent, message: unknown) => Promise<unknown>): void;
  removeHandler(channel: string): void;
}

export interface EventTarget {
  isDestroyed(): boolean;
  send(channel: string, event: AppEvent): void;
}

export interface CommandHandler {
  invoke<C extends AppCommandType>(type: C, payload: never): Promise<AppReply<C>>;
}

export interface IpcBridge {
  /** Ereignis an das Fenster (geprüft). */
  send(event: AppEvent): void;
  dispose(): void;
}

const invalid = { ok: false, error: { code: "invalid-payload" } } as const;

export function installIpc(ipcMain: IpcMainLike, options: {
  readonly host: CommandHandler;
  /** Darf dieser Absender Befehle schicken? (Hauptfenster, Hauptframe, eigene `file:`-Seite) */
  readonly trusted: (event: IpcSenderEvent) => boolean;
  readonly target: () => EventTarget | null;
  readonly logger?: Logger;
}): IpcBridge {
  const { host, trusted, target, logger } = options;
  ipcMain.handle(ipcChannels.invoke, async (event, message) => {
    if (!trusted(event)) {
      logger?.log("ipc.untrusted-sender", { sender: event.sender.id });
      return invalid;
    }
    const command = validateCommand(message);
    if (!command.ok) {
      logger?.log("ipc.rejected", { reason: command.error });
      return invalid;
    }
    const reply = await host.invoke(command.value.type, command.value.payload as never);
    if (reply.ok && !validateReply(command.value.type, reply.value)) {
      logger?.log("ipc.reply-invalid", { type: command.value.type });
      return { ok: false, error: { code: "unavailable" } };
    }
    return reply;
  });
  return {
    send(event) {
      const checked = validateEvent(event);
      if (!checked.ok) {
        logger?.log("ipc.event-invalid", { type: typeof event === "object" && event !== null ? String(event.type) : "?", reason: checked.error });
        return;
      }
      const window = target();
      if (window && !window.isDestroyed()) window.send(ipcChannels.event, event);
    },
    dispose() {
      ipcMain.removeHandler(ipcChannels.invoke);
    },
  };
}

/** Absender-Prüfung für das Hauptfenster: dieselbe WebContents-ID, Hauptframe, eigene `file:`-Seite. */
export function mainWindowSender(windowId: () => number | null): (event: IpcSenderEvent) => boolean {
  return (event) => {
    const id = windowId();
    const frame = event.senderFrame;
    return id !== null && event.sender.id === id && frame != null && !frame.parent && frame.url.startsWith("file:");
  };
}
