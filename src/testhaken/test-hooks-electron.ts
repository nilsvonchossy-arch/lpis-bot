/**
 * Electron-Seite der Testhaken (UI-3-ANSCHLUSS, D-204): nur unter dem Testschalter der ungepackten App, aufgerufen aus
 * `app-main.ts` (`main.cts` ruft es nie in der gepackten App). Stellt bereit:
 *
 * - `__platzhirschH6` (`--h6`): Z1, S18 und ENGINE_PROBE über `runScheduledJobs` mit dem `ElectronPageAdapter` in
 *   versteckten Fenstern (`hiddenJobWindows`, `backgroundThrottling: false`).
 * - `__platzhirschAdapterVertrag` (`--adapter-vertrag`): Fälle des PageAdapter-Vertrags gegen einen Loopback-Server.
 *
 * Partition `platzhirsch-test` statt `persist:wu`: nicht dauerhaft, kein Login-Profil berührt, und der Netzfilter der
 * App-Session (nur LPIS über https, `session-electron.cts`) bliebe für das Fake-LPIS auf 127.0.0.1 zu. Der Netzriegel
 * des Testschalters (`test-netz.ts`) umhüllt auch diese Partition (nur Loopback). Der Klick läuft im Modus `fake`; die
 * Klick-Erlaubnis gibt hier ein Test-Permitter (die echte Erlaubnis prüfen `session-electron.test.ts` und H6 nicht).
 */
import type { BrowserWindow as BrowserWindowType, Session as ElectronSessionType } from "electron";
import { createElectronTimeTransport, type ElectronClockHttp } from "../adapters/time-electron.js";
import { attachedTransport, ElectronPageAdapter, hiddenJobWindows, type ElectronTab, type ElectronTabs, type JobWindowFactory } from "../adapters/electron-page-adapter.js";
import type { CdpTransport } from "../adapters/cdp-operation.js";
import type { EngineClock } from "../core/clock/engine-clock.js";
import type { Logger, PageAdapter, Result } from "../core/ports.js";
import type { SubmitPermitter } from "../shared/submit-permit.js";
import { navigateSendSyncMs, runScheduledJobs, runZ1, s18Jobs, type HookJob, type RunMarks, type SendSample, type SpinSample, type Z1Outcome } from "./test-hooks.js";
import { runAdapterContract, type ContractCase } from "./test-hooks-vertrag.js";

export const testPartition = "platzhirsch-test";

interface HeaderDetails {
  readonly webContentsId?: number;
  readonly requestHeaders: Record<string, string>;
}

export interface TestHookElectron {
  readonly BrowserWindow: new (options: object) => BrowserWindowType;
  /** Für die Uhr-Stichprobe wie in der App (H3, `net.request` HEAD über die Partition). */
  readonly net?: Pick<ElectronClockHttp<ElectronSessionType>, "request">;
  readonly session: {
    fromPartition(partition: string): {
      readonly webRequest: {
        onBeforeSendHeaders(listener: (details: HeaderDetails, callback: (response: { requestHeaders: Record<string, string> }) => void) => void): void;
      };
    };
  };
}

/** `base`: Fake-LPIS auf 127.0.0.1; `sessionBase`: dessen Session-Basis (von der Spec ermittelt, siehe RunOptions). */
interface HookTarget {
  readonly base: string;
  readonly sessionBase: string;
}

export interface TestHooks {
  z1(options: HookTarget & { readonly opensAtMs: number; readonly serverClockOffsetMs: number }): Promise<Z1Outcome>;
  s18(options: HookTarget & { readonly jobs: number }): Promise<{
    readonly navigateStartMs: readonly number[];
    readonly phases: readonly string[];
    /** LB-ESPEC5 (D1): synchroner Teil von `Page.navigate` je Auftrag (ms). */
    readonly sendSyncMs: readonly number[];
    /** LB-ESPEC5 (D2): Abschnittsgrenzen des Laufs. */
    readonly marks: RunMarks;
    /** LB-SPIN30: Präzisionswarten des Laufs (echte Spin-Dauer, Verspätung; nur Zahlen). */
    readonly spins: readonly SpinSample[];
  }>;
  engineProbe(options: HookTarget & { readonly scenario: string; readonly jobs: readonly HookJob[] }): Promise<{ readonly scenario: string; readonly phases: readonly string[] }>;
}

declare global {
  var __platzhirschH6: TestHooks | undefined;
  var __platzhirschAdapterVertrag: ((base?: string) => Promise<readonly ContractCase[]>) | undefined;
}

/** Test-Permitter: erlaubt jede Erlaubnis (nur Testpartition, Klickmodus `fake`). */
const permitAll: SubmitPermitter = {
  permitSubmit: (): Result<void> => ({ ok: true, value: undefined }),
  revokeSubmit: () => undefined,
};

/**
 * LB-ESPEC5 (D1): Messhülle um den Standardtransport des Adapters. Jeder Sendeaufruf meldet Beginn und Dauer bis zur
 * synchronen Rückkehr (in Electron führt `sendCommand` den Befehl im Hauptprozess an). Inhalt und Antwort bleiben
 * unverändert; die Hülle sendet nichts selbst.
 */
export function timedTransport(inner: CdpTransport, record: (startedMs: number, syncMs: number) => void): CdpTransport {
  return {
    send: (method, params) => {
      const startedMs = performance.now();
      const pending = inner.send(method, params);
      record(startedMs, performance.now() - startedMs);
      return pending;
    },
    on: (event, handler) => inner.on(event, handler),
    close: () => inner.close(),
  };
}

/**
 * Tab-Fabrik der Testpartition; setzt `x-fake-job`/`x-fake-tab` je Auftrag über `onBeforeSendHeaders`. Mit `onSend`
 * (LB-ESPEC5 D1) läuft der Standardtransport `attachedTransport` durch `timedTransport`.
 */
export function testTabs(electron: TestHookElectron, logger?: Logger, budgetMs?: number, onSend?: (sample: SendSample) => void) {
  const owner = new Map<number, string>();
  const windows = new Map<number, BrowserWindowType>();
  electron.session.fromPartition(testPartition).webRequest.onBeforeSendHeaders((details, callback) => {
    const job = details.webContentsId === undefined ? undefined : owner.get(details.webContentsId);
    callback({ requestHeaders: job ? { ...details.requestHeaders, "x-fake-job": job, "x-fake-tab": `tab-${job}` } : details.requestHeaders });
  });
  const create: JobWindowFactory = (options) => {
    const window = new electron.BrowserWindow({ ...options, webPreferences: { ...options.webPreferences, partition: testPartition } });
    windows.set(window.webContents.id, window);
    return window as unknown as ReturnType<JobWindowFactory>;
  };
  const createTab = (jobId: string): ElectronPageAdapter => tabWithContents(jobId).adapter;
  const tabWithContents = (jobId: string) => {
    const { first, tabs } = hiddenJobWindows(create);
    owner.set(first.id, jobId);
    const tracked: ElectronTabs = {
      replace: async (old: ElectronTab) => {
        const next = await tabs.replace(old);
        owner.set(next.id, jobId);
        return next;
      },
      close: (tab: ElectronTab) => tabs.close(tab),
    };
    const transportFor = onSend === undefined ? undefined : async (tab: ElectronTab) =>
      timedTransport(await attachedTransport(tab), (startedMs, syncMs) => onSend({ job: jobId, startedMs, syncMs }));
    const adapter = new ElectronPageAdapter(first, tracked, { permitter: permitAll, untilMonoMs: () => Number.POSITIVE_INFINITY }, logger, "fake", {
      ...(budgetMs === undefined ? {} : { budgetMs }),
      ...(transportFor === undefined ? {} : { transportFor }),
    });
    return { adapter, contentsId: first.id };
  };
  return { createTab, tabWithContents, windowOf: (id: number) => windows.get(id) ?? null };
}

/** Haken je nach Startschalter setzen. Rückgabe: welche Haken gesetzt sind (für das Protokoll). */
export function installTestHooks(electron: TestHookElectron, argv: readonly string[], logger?: Logger): string[] {
  const installed: string[] = [];
  if (argv.includes("--h6")) {
    // LB-ESPEC5 (D1): Sendeaufrufe nur während eines S18-Laufs gesammelt (sonst null; Zahlen, keine Inhalte).
    let sends: SendSample[] | null = null;
    const tabs = testTabs(electron, logger, undefined, (sample) => { sends?.push(sample); });
    // GP33 G1: Tabs erst beim ersten Bedarf des Läufers, also nach dessen Loopback-Prüfung (`assertLoopbackTarget`).
    const pages = (jobs: readonly HookJob[]) => {
      const known = new Set(jobs.map((job) => job.id));
      const created = new Map<string, PageAdapter>();
      return (id: string) => {
        if (!known.has(id)) throw new Error(`kein Tab für ${id}`);
        const page = created.get(id) ?? tabs.createTab(id);
        created.set(id, page);
        return page;
      };
    };
    const net = electron.net;
    if (!net) throw new Error("Testhaken --h6 brauchen electron.net (Uhr-Stichprobe)");
    // Uhr wie in der App (H3): HEAD über net.request, hier in der Testpartition statt `persist:wu`, gegen das Fake.
    const transport = (clock: EngineClock) => createElectronTimeTransport(clock, {
      // Die echte Partition ist eine Electron-Session; der Typ hier beschreibt nur, was die Tab-Fabrik braucht.
      fromPartition: () => electron.session.fromPartition(testPartition) as unknown as ElectronSessionType,
      request: (request) => net.request(request),
    });
    globalThis.__platzhirschH6 = {
      z1: (options) => runZ1({ ...options, transport, createTab: (id) => tabs.createTab(id) }),
      s18: async ({ base, sessionBase, jobs }) => {
        const list = s18Jobs(jobs);
        const collected: SendSample[] = [];
        sends = collected;
        try {
          const run = await runScheduledJobs({ base, sessionBase, transport, jobs: list, createTab: pages(list) });
          const sendSyncMs = navigateSendSyncMs(list.map((job) => job.id), run.navigateStartMs, collected);
          return { navigateStartMs: run.navigateStartMs, phases: run.phases, sendSyncMs, marks: run.marks, spins: run.spins };
        } finally {
          sends = null;
        }
      },
      engineProbe: async ({ base, sessionBase, scenario, jobs }) => {
        const run = await runScheduledJobs({ base, sessionBase, transport, jobs, createTab: pages(jobs) });
        return { scenario, phases: run.phases };
      },
    };
    installed.push("h6");
  }
  if (argv.includes("--adapter-vertrag")) {
    globalThis.__platzhirschAdapterVertrag = () => {
      const tabs = testTabs(electron, logger, 5_000);
      return runAdapterContract({
        createTab: () => {
          const { adapter, contentsId } = tabs.tabWithContents("vertrag");
          return {
            adapter,
            title: async () => tabs.windowOf(contentsId)?.webContents.getTitle() ?? null,
            close: async () => {
              const window = tabs.windowOf(contentsId);
              if (window && !window.isDestroyed()) window.destroy();
            },
          };
        },
      });
    };
    installed.push("adapter-vertrag");
  }
  logger?.log("host.test-hooks", { hooks: installed.join(",") });
  return installed;
}
