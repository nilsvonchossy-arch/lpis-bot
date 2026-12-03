import standard from "./scenarios/standard.json" with { type: "json" };

export interface Group {
  readonly lv: string;
  readonly capacity: number;
  readonly free: number;
  readonly fillCurve: readonly (readonly number[])[];
  readonly waitlist: boolean;
}

export interface PlanPoint {
  readonly sppId: string;
  readonly type: string;
  readonly name: string;
  readonly groups: readonly Group[];
}

export interface Scenario {
  readonly name: string;
  readonly serverClockOffsetMs: number;
  readonly opensInSec: number;
  readonly latency: {
    readonly normalMs: readonly number[];
    readonly atOpeningMs: readonly number[];
    readonly spikeSec: number;
  };
  readonly session: {
    readonly ttlSec: number;
    readonly mode: "silent" | "interactive";
  };
  readonly planPoints: readonly PlanPoint[];
  readonly faults: {
    readonly rejectFirstClicks: Readonly<Record<string, number>>;
    readonly dialogOnRegister: boolean;
    readonly busyPageSec: number;
  };
}

function sessionMode(mode: string): Scenario["session"]["mode"] {
  if (mode === "silent" || mode === "interactive") {
    return mode;
  }
  throw new Error("Invalid fake session mode");
}

export const standardScenario: Scenario = {
  ...standard,
  session: { ...standard.session, mode: sessionMode(standard.session.mode) },
};

const millisecondsPerMinute = 60_000;

export function nextOpeningMs(serverNowMs: number, opensInSec: number): number {
  return Math.ceil((serverNowMs + opensInSec * 1000) / millisecondsPerMinute) * millisecondsPerMinute;
}

export function requestDelayMs(
  latency: Scenario["latency"],
  relativeToOpeningMs: number,
  random: () => number,
): number {
  const duringOpening = relativeToOpeningMs >= 0 && relativeToOpeningMs < latency.spikeSec * 1000;
  const [min, max] = duringOpening ? latency.atOpeningMs : latency.normalMs;
  return Math.round(min + (max - min) * random());
}

export function remainingSeats(group: Group, relativeToOpeningMs: number, hasSeat: boolean): number {
  let occupied = 0;
  for (const [seconds, filled] of group.fillCurve) {
    if (seconds * 1000 <= relativeToOpeningMs) {
      occupied = Math.max(occupied, filled);
    }
  }
  return Math.max(0, group.free - occupied - Number(hasSeat));
}
