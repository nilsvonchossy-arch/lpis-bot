export type ExplorationPage = "plan" | "course" | "exam" | "number-entry";
export type Probe = "restart" | "silent" | "idle";
export type ProbeResult = "direct" | "silent" | "manual-required" | "expired" | "unavailable";
export type PageResult = "captured" | "not-found" | "blocked" | "unavailable";

export interface ProbeObservation {
  readonly result: ProbeResult;
  readonly minutesSinceLogin: number;
  /** Ganze Sekunden (K1, D-105). */
  readonly durationS: number;
  readonly sessionPathChanged: boolean;
}

export type AlertObservation =
  | { readonly category: "WAITLISTED"; readonly ruleId: "alert-waitlist" }
  | { readonly category: "UNCLEAR"; readonly ruleId: "alert-insufficient-evidence" };

export interface ActionCellToken {
  readonly token: "abmeld" | "austrag" | "wldel";
  readonly element: "text" | "span";
}

export interface PageObservations {
  readonly snapshotIndex: number;
  readonly alerts: readonly AlertObservation[];
  readonly actionCells: readonly (readonly ActionCellToken[])[];
}

export interface Snapshot {
  readonly page: ExplorationPage;
  readonly html: string;
}

export interface ExplorationReport {
  readonly schemaVersion: 2;
  readonly snapshots: readonly Snapshot[];
  readonly pages: readonly { readonly page: ExplorationPage; readonly result: PageResult }[];
  readonly probes: Readonly<Partial<Record<Probe, ProbeObservation>>>;
  readonly hosts: readonly { readonly host: string; readonly allowed: boolean }[];
  readonly loginUrls: readonly string[];
  readonly observations: readonly PageObservations[];
}

export interface ExplorationState {
  readonly pages: ExplorationReport["pages"];
  readonly probes: ExplorationReport["probes"];
  readonly hasReport: boolean;
  readonly canProbeRestart: boolean;
  readonly canProbeSilent: boolean;
  readonly idleRemainingMs: number | null;
  readonly result?: "error" | "login-closed" | "saved" | "not-ready";
  /** F6: Ein alter Zwischenstand (v1/v2 oder ungültig) wurde beim Start verworfen und gelöscht. */
  readonly notice?: "checkpoint-discarded";
}

export type ExplorationCommand =
  | { readonly action: "state" | "export" | Probe }
  | { readonly action: "login" };

export interface ExplorationBridge {
  run(command: ExplorationCommand): Promise<ExplorationState>;
}
