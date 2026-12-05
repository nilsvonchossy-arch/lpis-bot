/**
 * T5-Anbindung von Strom und Netz an Electron (AC-14, UI-5b). Die Entscheidungen trifft `updatePower` (UI-5a); dieser
 * Teil sammelt die Beobachtungen und führt die Befehle aus:
 * - Quelle: `powerMonitor` (`on-battery`, `on-ac`, `isOnBatteryPower()`), Akkustand soweit verfügbar (Electron selbst
 *   liefert im Hauptprozess keinen; ohne Wert gilt im Akkubetrieb `battery-unknown`), Online-Status (`net.isOnline()`,
 *   ohne Ereignis, darum regelmäßig abgefragt).
 * - Befehle → Ereignis `power.changed` an die Oberfläche.
 * - Standby-Sperre (`powerSaveBlocker`, über `PowerControl` aus `power.ts`) nur, solange ein Auftrag scharf ist oder
 *   läuft (`onActiveChange` des Hosts).
 * Electron kommt als Schnittstelle herein (Tests mit Fakes, P-008).
 */
import type { Logger } from "../core/ports.js";
import type { PowerCode } from "../shared/app-bridge.js";
import type { AppEvent } from "../shared/app-bridge.js";
import type { PowerControl } from "../main/power.js";
import { initialPowerState, updatePower, type PowerCommand, type PowerState } from "../main/t5/power-policy.js";
import { errorKind } from "./details.js";

// Typprüfung: Die Hinweise des Vertrags und der Politik sind dieselben (sonst bricht `tsc`).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const powerCodesMatch: Same<PowerCommand["code"], PowerCode> = true;

export interface PowerSourceLike {
  on(event: "on-battery" | "on-ac", listener: () => void): unknown;
  isOnBatteryPower(): boolean;
}

export interface IntervalLike {
  every(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface PowerWatchDeps {
  readonly source: PowerSourceLike;
  /** Akkustand in Prozent, wenn das System ihn liefert; sonst `null` (→ `battery-unknown` im Akkubetrieb). */
  readonly batteryPercent: () => number | null;
  readonly online: () => boolean;
  /** Monotone Uhr in Millisekunden (P-009). */
  readonly monoMs: () => number;
  /** Zahl der Aufträge, die scharf sind oder laufen (aus dem Host). */
  readonly armedCount: () => number;
  /** Standby-Sperre (`createPowerControl`, power.ts). */
  readonly control: PowerControl;
  readonly emit: (event: AppEvent) => void;
  readonly interval: IntervalLike;
  /** Abfragetakt für den Online-Status; der Wert gehört in die zentrale Konfiguration (P-004) und kommt vom Aufrufer. */
  readonly pollMs: number;
  readonly logger?: Logger;
}

export class PowerWatch {
  private state: PowerState = initialPowerState;
  private handle: unknown = null;

  constructor(private readonly deps: PowerWatchDeps) {}

  start(): void {
    if (this.handle !== null) return;
    this.deps.source.on("on-battery", () => this.update());
    this.deps.source.on("on-ac", () => this.update());
    this.handle = this.deps.interval.every(() => this.update(), this.deps.pollMs);
    this.update();
  }

  /** Vom Host bei jedem Wechsel gerufen (`EngineHostDeps.onActiveChange`): Standby-Sperre nur, solange scharf. */
  onActiveChange(active: boolean): void {
    try {
      this.deps.control.setActive(active);
    } catch (error) {
      this.deps.logger?.log("power.block-failed", { error: errorKind(error) });
    }
    this.update();
  }

  /** Aktive Hinweise (z. B. für eine Oberfläche, die erst später startet). */
  current(): readonly PowerCode[] {
    const codes: PowerCode[] = [];
    if (this.state.batteryWarning) codes.push(this.state.batteryWarning);
    if (this.state.networkLost) codes.push("network-lost");
    return codes;
  }

  /** Beobachtet einmal und meldet nur Änderungen. Wirft nie. */
  update(): void {
    try {
      const { deps } = this;
      let batteryPercent: number | null = null;
      try {
        const value = deps.batteryPercent();
        batteryPercent = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
      } catch {
        batteryPercent = null;
      }
      const next = updatePower(this.state, {
        armedCount: deps.armedCount(),
        onBattery: deps.source.isOnBatteryPower(),
        batteryPercent,
        online: deps.online(),
        atMs: deps.monoMs(),
      });
      this.state = next.state;
      for (const command of next.commands) {
        deps.emit({ type: "power.changed", kind: command.kind, code: command.code });
      }
    } catch (error) {
      this.deps.logger?.log("power.update-failed", { error: errorKind(error) });
    }
  }

  dispose(): void {
    if (this.handle !== null) {
      this.deps.interval.clear(this.handle);
      this.handle = null;
    }
    this.deps.control.setActive(false);
  }
}
