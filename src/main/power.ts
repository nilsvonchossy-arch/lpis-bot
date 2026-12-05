/**
 * Standby (AC-14, OR-SHELL §5, UI-3-H4): Solange ein Auftrag scharf ist oder läuft, verhindert der Host das Einschlafen
 * der App (`powerSaveBlocker.start("prevent-app-suspension")`). Nach `resume` ruft er `EngineHost.resume()`: noch nicht
 * gestartete Läufe mit verstrichener Öffnung werden MISSED mit Alarm, laufende entscheidet der Kern (Feuerfrist derselben
 * Bindung, D-177). Electron kommt als Schnittstelle herein (Tests mit Fakes, P-008).
 */
import type { Logger } from "../core/ports.js";

export interface PowerSaveBlockerLike {
  start(type: "prevent-app-suspension"): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface PowerMonitorLike {
  on(event: "suspend" | "resume", listener: () => void): unknown;
}

export interface PowerHost {
  resume(): void;
}

export interface PowerControl {
  /** Vom Host bei jedem Wechsel gerufen (`onActiveChange`). */
  setActive(active: boolean): void;
  readonly blocking: boolean;
}

export function createPowerControl(blocker: PowerSaveBlockerLike, monitor: PowerMonitorLike, host: () => PowerHost | null,
  logger?: Logger): PowerControl {
  let blockId: number | null = null;
  monitor.on("suspend", () => logger?.log("power.suspend", { blocking: blockId !== null }));
  monitor.on("resume", () => {
    logger?.log("power.resume", { blocking: blockId !== null });
    host()?.resume();
  });
  return {
    setActive(active) {
      if (active && blockId === null) {
        blockId = blocker.start("prevent-app-suspension");
        logger?.log("power.block", { started: blocker.isStarted(blockId) });
      } else if (!active && blockId !== null) {
        blocker.stop(blockId);
        blockId = null;
        logger?.log("power.unblock", {});
      }
    },
    get blocking() {
      return blockId !== null;
    },
  };
}
