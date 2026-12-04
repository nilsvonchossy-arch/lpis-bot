import { readFileSync } from "node:fs";
import standard from "./scenarios/standard.json" with { type: "json" };

export interface Group {
  readonly lv: string;
  readonly capacity: number;
  readonly free: number;
  readonly fillCurve: readonly (readonly number[])[];
  readonly waitlist: boolean;
  readonly waitlistAhead?: number;
  readonly registered?: boolean;
  readonly actionLink?: boolean;
  readonly buttonLabel?: string;
}

export interface PlanPoint {
  readonly sppId: string;
  readonly type: string;
  readonly name: string;
  readonly groups: readonly Group[];
}

export interface OpeningLoad {
  readonly fromMs: number;
  readonly toMs: number;
  readonly waitMs: readonly [number, number];
  readonly decideAt: "processing" | "arrival";
  readonly foreign?: {
    readonly count: number;
    readonly fromMs: number;
    readonly toMs: number;
    readonly sppId: string;
    readonly lv: string;
  };
}

export interface Scenario {
  readonly name: string;
  readonly serverClockOffsetMs: number;
  readonly opensInSec: number;
  readonly openingAlignment?: "minute" | "exact";
  readonly processingMsBeforeDate?: number | readonly [number, number];
  readonly openingLoad?: OpeningLoad;
  readonly latency: {
    readonly normalMs: readonly number[];
    readonly atOpeningMs: readonly number[];
    readonly spikeSec: number;
    readonly forwardShare?: number;
    readonly forwardExtraMsAfterOpening?: number;
  };
  readonly session: {
    readonly ttlSec: number;
    readonly mode: "silent" | "interactive";
    readonly expiry?: "absolute" | "idle";
    readonly reloginMode?: "silent" | "interactive";
  };
  readonly planPoints: readonly PlanPoint[];
  readonly faults: {
    readonly rejectFirstClicks: Readonly<Record<string, number>>;
    readonly dialogOnRegister: boolean;
    readonly busyPageSec: number;
    readonly busyPageRefreshSec?: number;
    readonly queueInResponse?: boolean;
    readonly noTable?: boolean;
    readonly disconnectFirstLoads?: number;
  };
  readonly advertisedOpeningShiftSec?: number;
  readonly closesAfterSec?: number;
}

export interface MatrixScenario extends Scenario {
  readonly id: string;
  readonly expectedApp: string;
  readonly app?: {
    readonly pcClockOffsetsMs?: readonly number[];
    readonly ntpOffsetMs?: number | null;
    readonly waitlist?: "firstChoice" | "inOrder" | "none";
    readonly preferSeatOverWaitlist?: boolean;
    readonly standbyMs?: number;
    readonly restartRelativeMs?: readonly number[];
    readonly jobPlanPoints?: readonly string[];
  };
}

type ScenarioFile = Omit<Partial<MatrixScenario>, "latency" | "session" | "faults"> &
  Pick<MatrixScenario, "id" | "name" | "expectedApp"> & {
    readonly latency?: Partial<Scenario["latency"]>;
    readonly session?: Partial<Scenario["session"]>;
    readonly faults?: Partial<Scenario["faults"]>;
  };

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

export function loadScenario(id: string): MatrixScenario {
  if (!/^S(?:0[1-9]|[12]\d|3[01])$/.test(id)) {
    throw new RangeError("Unknown Fake-LPIS scenario");
  }
  const file: ScenarioFile = JSON.parse(readFileSync(new URL(`./scenarios/${id}.json`, import.meta.url), "utf8"));
  if (file.id !== id || !file.name || !file.expectedApp) {
    throw new Error(`Invalid Fake-LPIS scenario ${id}`);
  }
  return {
    ...standardScenario,
    ...file,
    latency: { ...standardScenario.latency, ...file.latency },
    session: { ...standardScenario.session, ...file.session },
    faults: { ...standardScenario.faults, ...file.faults },
  };
}

const millisecondsPerMinute = 60_000;

export function nextOpeningMs(
  serverNowMs: number,
  opensInSec: number,
  alignment: Scenario["openingAlignment"] = "minute",
): number {
  const target = serverNowMs + opensInSec * 1000;
  return alignment === "exact" ? target : Math.ceil(target / millisecondsPerMinute) * millisecondsPerMinute;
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
  let latest = -Infinity;
  for (const [seconds, filled] of group.fillCurve) {
    if (seconds >= latest && seconds * 1000 <= relativeToOpeningMs) {
      latest = seconds;
      occupied = filled;
    }
  }
  return Math.max(0, group.free - occupied - Number(hasSeat));
}
