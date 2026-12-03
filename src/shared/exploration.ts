export type ExplorationPage = "plan" | "course" | "exam" | "number-entry";
export type Probe = "restart" | "silent" | "idle";
export type ProbeResult = "direct" | "silent" | "manual-required" | "expired" | "unavailable";
export type PageResult = "captured" | "not-found" | "blocked" | "unavailable";

export interface Snapshot {
  readonly page: ExplorationPage;
  readonly html: string;
}

export interface ExplorationReport {
  readonly schemaVersion: 1;
  readonly snapshots: readonly Snapshot[];
  readonly pages: readonly { readonly page: ExplorationPage; readonly result: PageResult }[];
  readonly probes: Readonly<Partial<Record<Probe, ProbeResult>>>;
  readonly hosts: readonly { readonly host: string; readonly allowed: boolean }[];
}

export interface ExplorationState {
  readonly pages: ExplorationReport["pages"];
  readonly probes: ExplorationReport["probes"];
  readonly hasReport: boolean;
  readonly canProbeRestart: boolean;
  readonly idleSince: number | null;
  readonly idleWaitMs: number;
  readonly result?: "error" | "login-closed" | "saved" | "not-ready";
}

export type ExplorationCommand =
  | { readonly action: "state" | "export" | Probe }
  | { readonly action: "login"; readonly names: readonly string[] };

export interface ExplorationBridge {
  run(command: ExplorationCommand): Promise<ExplorationState>;
}
