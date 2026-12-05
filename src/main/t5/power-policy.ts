export const LOW_BATTERY_PERCENT = 20;

type BatteryWarning = "battery-low" | "battery-unknown";
export type PowerWarning = BatteryWarning | "network-lost";

export type PowerCommand =
  | { readonly kind: "show"; readonly code: PowerWarning | "network-back" }
  | { readonly kind: "clear"; readonly code: PowerWarning };

export interface PowerSample {
  readonly armedCount: number;
  readonly onBattery: boolean;
  readonly batteryPercent: number | null;
  readonly online: boolean;
  /** Zeit der Beobachtung auf einer monotonen Uhr in Millisekunden. */
  readonly atMs: number;
}

export interface PowerState {
  readonly atMs: number;
  readonly batteryWarning: BatteryWarning | null;
  readonly networkLost: boolean;
}

export const initialPowerState: PowerState = {
  atMs: Number.NEGATIVE_INFINITY,
  batteryWarning: null,
  networkLost: false,
};

function batteryWarning(sample: PowerSample, armed: boolean): BatteryWarning | null {
  if (!armed || !sample.onBattery) {
    return null;
  }
  if (sample.batteryPercent === null) {
    return "battery-unknown";
  }
  return sample.batteryPercent < LOW_BATTERY_PERCENT ? "battery-low" : null;
}

/** Liefert nur Änderungen. `network-back` ist ein einmaliger Hinweis nach einem gemeldeten Ausfall. */
export function updatePower(previous: PowerState, sample: PowerSample): {
  readonly state: PowerState;
  readonly commands: readonly PowerCommand[];
} {
  if (sample.atMs < previous.atMs) {
    return { state: previous, commands: [] };
  }

  const armed = sample.armedCount > 0;
  const battery = batteryWarning(sample, armed);
  const networkLost = armed && !sample.online;
  const commands: PowerCommand[] = [];

  if (previous.batteryWarning !== battery) {
    if (previous.batteryWarning !== null) {
      commands.push({ kind: "clear", code: previous.batteryWarning });
    }
    if (battery !== null) {
      commands.push({ kind: "show", code: battery });
    }
  }
  if (previous.networkLost !== networkLost) {
    if (networkLost) {
      commands.push({ kind: "show", code: "network-lost" });
    } else {
      commands.push({ kind: "clear", code: "network-lost" });
      if (sample.online) {
        commands.push({ kind: "show", code: "network-back" });
      }
    }
  }

  return { state: { atMs: sample.atMs, batteryWarning: battery, networkLost }, commands };
}
