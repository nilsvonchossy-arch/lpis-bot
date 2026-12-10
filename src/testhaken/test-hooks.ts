/**
 * Testhaken der Electron-Specs (UI-3-H6-V, OR-SHELL §7, D-204), nur unter dem Testschalter in der ungepackten App
 * (`PLATZHIRSCH_TESTNETZ=sperren`, Netzriegel nur Loopback, P-001). Die gepackte App ruft das nie auf (`main.cts`).
 *
 * Der Läufer hier ist von Electron unabhängig: Er bekommt eine Tab-Fabrik (`createTab`). In Electron baut sie den
 * `ElectronPageAdapter` in einem versteckten Fenster (`installTestHooks`), lokal belegt `tests/e2e/h6-haken.spec.ts`
 * denselben Läufer mit dem Playwright-Adapter in echtem Chromium. Engine-Pfad unverändert (Scheduler, Gate, Bindung
 * aus dem Kern, OR-SHELL §7.2).
 */
import { clockProbeFor } from "../core/clock/clock-probe.js";
import { ClockService } from "../core/clock/clock-service.js";
import { EngineClock } from "../core/clock/engine-clock.js";
import type { JobClock } from "../core/engine/job-runner.js";
import { Scheduler } from "../core/engine/scheduler.js";
import { SessionManager } from "../core/engine/session-manager.js";
import { clockConfig, engineConfig } from "../core/config.js";
import type { Clock, Logger, NavigationAdmission, PageAdapter, SessionPort, TimeTransport } from "../core/ports.js";

/**
 * LB-ESPEC1 (CI 47557893353, S18: „Resulting promise was garbage collected“): Spur der letzten Engine-Ereignisse des
 * Läufers (nur Ereignisname, Zeit und Phase/Auftrag aus dem Fake, keine Seiteninhalte, P-003). Die Spec liest sie, wenn
 * ein Lauf seine Frist überschreitet, damit sichtbar wird, worauf die Engine wartete.
 */
export interface TraceEntry {
  readonly atMs: number;
  readonly event: string;
  readonly phase?: string;
  readonly job?: string;
}
declare global {
  var __platzhirschH6Trace: TraceEntry[] | undefined;
}
const traceLimit = 200;
function trace(event: string, fields?: Readonly<Record<string, unknown>>): void {
  const list = (globalThis.__platzhirschH6Trace ??= []);
  list.push({
    atMs: Math.round(performance.now()), event,
    ...(typeof fields?.phase === "string" ? { phase: fields.phase } : {}),
    ...(typeof fields?.job === "string" ? { job: fields.job } : {}),
  });
  if (list.length > traceLimit) list.splice(0, list.length - traceLimit);
}

/** Zählfenster nach dem Anker (AC-08), aus der zentralen Konfiguration. */
const windowSec = engineConfig.openingWindow;

/** Ein Auftrag des Testlaufs (Planpunkt und Gruppe aus dem Fake-Szenario). */
export interface HookJob {
  readonly id: string;
  readonly sppId: string;
  readonly lv: string;
  /**
   * Ankunftsversatz des Auftrags (s). Fehlt = +0,02 s (`arrivalOffsetMax`): AC-06-Serie S01–S04. LB-AC06 (D-350): Die
   * −2-s-Stichprobe von AC-06 (zielvertrag-v002) setzt ihn ausdrücklich auf den Standard.
   */
  readonly arrivalOffset?: number;
}

export interface RunOptions {
  /** Basis des Fake-LPIS auf 127.0.0.1 (P-001). */
  readonly base: string;
  /**
   * Session-Basis des Fakes (`…/kdcs/fake/<id>/`), von der Spec ermittelt: Der Läufer baut selbst keinen Request (L1);
   * die Session-Erneuerung ist hier nicht Gegenstand (eigene Tests der App-Session, H2).
   */
  readonly sessionBase: string;
  /** Uhr-Transport (HEAD-Stichprobe auf `base/`): in Electron `createElectronTimeTransport` wie in der App (H3). */
  readonly transport: (clock: EngineClock) => TimeTransport;
  readonly jobs: readonly HookJob[];
  /** Tab je Auftrag; die Fabrik setzt die Kennung `x-fake-job` des Auftrags. */
  readonly createTab: (jobId: string) => PageAdapter;
  /** Vor dem n-ten Load eines Auftrags warten (Z1: später Anker). */
  readonly beforeLoad?: (jobId: string, index: number) => Promise<void>;
  /** Uhrmessung umhüllen (Z1). */
  readonly wrapClock?: (clock: JobClock) => JobClock;
}

interface GateStart {
  readonly job: string;
  readonly before: number;
  readonly after: number;
}

export interface RunResult {
  readonly phases: readonly string[];
  /** Je Auftrag: Beginn der ersten Navigation nach `admit` nach der Freigabe des Wartepunkts (ms, `performance.now()`). */
  readonly navigateStartMs: readonly number[];
  /** Je Auftrag gebuchte Navigationen (Load und Klick) und höchster Fensterzähler des Gates (`gate.navigate`). */
  readonly gate: readonly {
    readonly id: string; readonly navigations: number; readonly inWindowMax: number;
    /** Zulassungszeitpunkte der Starts (Engine-Uhr, ms) in Reihenfolge. */
    readonly startsEngineMs: readonly number[];
  }[];
  /** Anker A auf der Engine-Uhr (s) und letzter gemessener Offset Server − Engine (s). */
  readonly anchor: number | null;
  readonly offset: number;
  /** LB-ESPEC5 (D2): Abschnittsgrenzen des Laufs in `performance.now()` (ms) des Hauptprozesses. */
  readonly marks: RunMarks;
  /** LB-SPIN30: jedes Präzisionswarten des Laufs (Wartepunkt: genau eins je Öffnung). */
  readonly spins: readonly SpinSample[];
}

/**
 * LB-ESPEC5 (D2, D-326/OR-ESPEC Frage 2): Zeitmarken eines Laufs (ms, `performance.now()` des Hauptprozesses), NaN, wenn
 * es die Marke im Lauf nicht gab.
 * - `windowsEndMs`: alle Auftragsfenster angelegt (Ende Fensteraufbau)
 * - `prepEndMs`: Ende des letzten Loads vor der Freigabe (Ende Vorbereitung)
 * - `spinStartMs`: frühester Beginn des Präzisionswartens (`waitPrecisely`-Spin) aller Aufträge
 * - `openingMs`: Anker A (Feuerzeitpunkt der Öffnung) auf derselben Zeitachse, Ersatz für den Spin-Beginn
 * - `releasedMs`: Freigabe des Wartepunkts (`fire.gate-released`)
 */
export interface RunMarks {
  readonly runStartMs: number;
  readonly windowsEndMs: number;
  readonly prepEndMs: number;
  readonly spinStartMs: number;
  readonly openingMs: number;
  readonly releasedMs: number;
  readonly runEndMs: number;
}

/** Engine-Uhr (s, `EngineClock`: timeOrigin + performance.now()) → `performance.now()` (ms). */
const toPerfMs = (engineSec: number): number => engineSec * 1000 - performance.timeOrigin;

/** LB-SPIN30: ein Präzisionswarten (`waitPrecisely`), nur Zahlen in ms (P-003). */
export interface SpinSample {
  /** Beginn des Spins: echte Weckzeit aus dem groben Schlaf, sonst rechnerisch (Frist − spinLead, frühestens Aufruf). */
  readonly startMs: number;
  /**
   * Spin-Dauer Weckzeit bis Frist (ms); rechnerisch, wenn `measured` false. Negativ (PR-69 B-4), wenn der grobe Schlaf
   * erst nach der Frist endet (Timer- oder Prozessverzug größer als spinLead): dann gab es keinen Spin, und der Betrag
   * ist ungefähr die Verspätung (`latenessMs`).
   */
  readonly spinMs: number;
  /** Rückgabe von `waitPrecisely`: Verspätung nach der Frist (ms). */
  readonly latenessMs: number;
  /** true = Weckzeit gemessen (`spinWakeClock`), false = rechnerischer Ersatz. */
  readonly measured: boolean;
}

/**
 * LB-SPIN30: Hülle um die Uhr des ClockService. Merkt sich je Schlafziel die echte Weckzeit (`performance.now()` bei
 * der Rückkehr aus `sleepUntil`). `waitPrecisely` schläft bis Frist − spinLead (gleicher Ausdruck, gleicher Wert) und
 * spinnt danach synchron, also ist diese Weckzeit der echte Spin-Beginn. Sonst unverändert durchgereicht.
 *
 * PR-69 B-1: kein eigener Promise-Schritt. Die Hülle gibt das Promise der inneren Uhr selbst zurück; die Weckzeit hängt
 * als Reaktion daran und läuft vor dem Spin (der Spin gleicht sie bis zur Frist aus), nie zwischen Spin-Ende und Freigabe.
 */
export function spinWakeClock(inner: Clock): { readonly clock: Clock; readonly wokeAt: (sleepDeadline: number) => number | undefined } {
  const woke = new Map<number, number>();
  return {
    clock: {
      now: () => inner.now(),
      sleepUntil: (deadline, signal) => {
        const slept = inner.sleepUntil(deadline, signal);
        slept.then(() => { woke.set(deadline, performance.now()); }, () => undefined);
        return slept;
      },
    },
    wokeAt: (sleepDeadline) => {
      const at = woke.get(sleepDeadline);
      woke.delete(sleepDeadline);
      return at;
    },
  };
}

/**
 * LB-ESPEC5 (D2), LB-SPIN30: meldet nach jedem `waitPrecisely` Beginn, Dauer und Verspätung des Spins, sonst
 * unverändert durchgereicht. Mit `wokeAt` (aus `spinWakeClock`) ist der Beginn die echte Weckzeit; ohne ihn rechnerisch
 * Frist − spinLead, frühestens beim Aufruf.
 *
 * PR-69 B-1: Der heiße Pfad (Spin-Ende → Freigabe des Wartepunkts) bekommt weder einen zusätzlichen `await` noch eine
 * Reaktion. Zurück geht das Promise des inneren `waitPrecisely` selbst; die Hülle merkt sich nur Frist, Aufrufzeit und
 * Promise. Ausgewertet (und `onSpin` gerufen) wird erst mit `settle()` nach dem Lauf, in Aufrufreihenfolge.
 */
export function observeSpin(
  clock: JobClock, onSpin: (spin: SpinSample) => void, wokeAt?: (sleepDeadline: number) => number | undefined,
): JobClock & { readonly settle: () => Promise<void> } {
  const pending: { readonly deadline: number; readonly calledMs: number; readonly waited: Promise<number> }[] = [];
  return {
    settle: async () => {
      for (const { deadline, calledMs, waited } of pending.splice(0)) {
        let lateness: number;
        try {
          lateness = await waited;
        } catch {
          continue; // Fehler gehört dem Aufrufer (Wartepunkt), nicht der Messung.
        }
        const deadlineMs = toPerfMs(deadline);
        const woke = wokeAt?.(deadline - clockConfig.spinLead);
        const startMs = woke ?? Math.max(calledMs, deadlineMs - clockConfig.spinLead * 1000);
        onSpin({ startMs, spinMs: deadlineMs - startMs, latenessMs: lateness * 1000, measured: woke !== undefined });
      }
    },
    fireAt: (opening, sync, url, arrivalOffset) => clock.fireAt(opening, sync, url, arrivalOffset),
    current: (deadline, signal) => clock.current(deadline, signal),
    measure: (deadline, signal) => clock.measure(deadline, signal),
    waitPrecisely: (deadline) => {
      const calledMs = performance.now();
      const waited = clock.waitPrecisely(deadline);
      pending.push({ deadline, calledMs, waited });
      return waited;
    },
    get latest() {
      return clock.latest;
    },
  };
}

/** LB-ESPEC5 (D1): ein CDP-Sendeaufruf eines Auftrags, Beginn und Dauer bis zur synchronen Rückkehr (ms). */
export interface SendSample {
  readonly job: string;
  readonly startedMs: number;
  readonly syncMs: number;
}

/**
 * LB-ESPEC5 (D1): Dauer des synchronen Teils von `Page.navigate` je Auftrag. Der Adapter sendet `Page.navigate` im selben
 * Tick unmittelbar nach `start()` (Messpunkt `navigateStartMs`, `cdp-operation.ts` navigate). Deshalb ist der erste
 * Sendeaufruf des Auftrags ab seinem Messpunkt genau dieser Aufruf. NaN ohne Messpunkt oder ohne passenden Aufruf.
 */
export function navigateSendSyncMs(jobs: readonly string[], navigateStartMs: readonly number[], sends: readonly SendSample[]): number[] {
  return jobs.map((job, index) => {
    const at = navigateStartMs[index];
    if (at === undefined || !Number.isFinite(at)) return Number.NaN;
    const first = sends
      .filter((send) => send.job === job && send.startedMs >= at)
      .reduce<SendSample | null>((best, send) => (best === null || send.startedMs < best.startedMs ? send : best), null);
    return first === null ? Number.NaN : Math.round(first.syncMs * 1000) / 1000;
  });
}

/** Ein Lauf aller Aufträge derselben Öffnung über den Kern-Scheduler (wie `tests/e2e/scheduler.spec.ts`). */
/**
 * GP32 G1: Die Haken laufen im Klickmodus `fake` mit Test-Permitter. Deshalb vor jedem Tab: `base` und `sessionBase`
 * müssen dieselbe Loopback-Gegenstelle sein (http, 127.0.0.1 / localhost / [::1], gleicher Port), die Session-Basis
 * unter `base`. Sonst laut abbrechen (L5); der Netzriegel der Testpartition bleibt die zweite Sperre (P-001).
 */
export function assertLoopbackTarget(base: string, sessionBase: string): void {
  const parse = (value: string) => {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  };
  const target = parse(base);
  const session = parse(sessionBase);
  const loopback = (url: URL | null) => url !== null && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    url.username === "" && url.password === "";
  if (!target || !session || !loopback(target) || !loopback(session) || target.origin !== session.origin || !sessionBase.startsWith(`${target.origin}/`)) {
    throw new Error("Testhaken nur gegen dieselbe Loopback-Gegenstelle (base und sessionBase, P-001)");
  }
}

export async function runScheduledJobs(options: RunOptions): Promise<RunResult> {
  assertLoopbackTarget(options.base, options.sessionBase);
  const runStartMs = performance.now();
  let prepEndMs = Number.NaN;
  let releasedMs = Number.NaN;
  let spinStartMs = Number.NaN;
  const clock = new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
  const sessionPort: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: async () => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: options.sessionBase, since: clock.now() } }),
  };
  const transport = options.transport(clock);
  let released = false;
  let anchor: number | null = null;
  const navigations: { at: number; inWindow: number }[] = [];
  const logger: Logger = {
    log: (event, fields) => {
      trace(event, fields);
      if (event === "fire.gate-released") {
        released = true;
        // Synchron vor den Fortsetzungen der Wartenden (Freigabe im selben Tick, fire-gate.ts), also vor jedem Messpunkt.
        if (Number.isNaN(releasedMs)) releasedMs = performance.now();
      }
      if (event === "fire.anchor" && anchor === null && typeof fields?.start === "number") anchor = fields.start;
      if (event === "gate.navigate" && typeof fields?.at === "number") {
        navigations.push({ at: fields.at, inWindow: typeof fields.inWindow === "number" ? fields.inWindow : 0 });
      }
    },
  };
  // LB-SPIN30: echte Weckzeit des Präzisionswartens (nur die Uhr des ClockService, Engine-Uhr sonst unverändert).
  const wake = spinWakeClock(clock);
  const spins: SpinSample[] = [];
  const service = new ClockService(wake.clock, transport, clockProbeFor(`${options.base}/`));
  const starts: GateStart[] = [];
  const dispatch = new Map<string, number>();
  const loads = new Map<string, number>();
  /**
   * Zählt jede gebuchte Navigation des Auftrags. Das Gate stempelt `entry.at` beim Zulassen (`admit`), deshalb liegt
   * `gate.navigate.at` im Zeitfenster [vor, nach] um den Aufruf von `admit`; so ordnet der Läufer die Gate-Meldungen
   * (ohne Auftragskennung) eindeutig dem Auftrag zu.
   */
  const counted = (job: string, admit: NavigationAdmission): NavigationAdmission => () => {
    const before = clock.now();
    const admitted = admit();
    const after = clock.now();
    if (!admitted.ok) return admitted;
    return { ok: true, value: { start: () => {
      admitted.value.start();
      starts.push({ job, before, after });
      // S18-Messpunkt (OR-SHELL §7.3): Beginn der Navigation nach `admit`. Der Adapter ruft `start()` unmittelbar vor
      // `Page.navigate`; gemessen wird der erste Start je Auftrag nach der Freigabe des Wartepunkts.
      if (released && !dispatch.has(job)) dispatch.set(job, performance.now());
    } } };
  };
  const tabs = new Map<string, PageAdapter>();
  let windowsEndMs = Number.NaN;
  for (const job of options.jobs) {
    const adapter = options.createTab(job.id);
    tabs.set(job.id, {
      loadAndScan: async (url, admit, limit) => {
        const index = loads.get(job.id) ?? 0;
        loads.set(job.id, index + 1);
        await options.beforeLoad?.(job.id, index);
        const loaded = await adapter.loadAndScan(url, counted(job.id, admit), limit);
        if (!released) prepEndMs = performance.now();
        return loaded;
      },
      scan: (limit) => adapter.scan(limit),
      clickAndWait: (target, admit, limit, timing) => adapter.clickAndWait(target, counted(job.id, admit), limit, timing),
      ...(adapter.takeSelfNavigations ? { takeSelfNavigations: () => adapter.takeSelfNavigations?.() ?? 0 } : {}),
    });
    windowsEndMs = performance.now();
  }
  const observed = observeSpin(options.wrapClock?.(service) ?? service, (spin) => {
    spins.push(spin);
    if (Number.isNaN(spinStartMs) || spin.startMs < spinStartMs) spinStartMs = spin.startMs;
  }, wake.wokeAt);
  const plan = new Scheduler({
    clock, session: new SessionManager(sessionPort), logger,
    clockService: observed,
    clickMode: "fake",
    createPage: (id) => {
      const tab = tabs.get(id);
      if (!tab) throw new Error(`kein Tab für ${id}`);
      return tab;
    },
  });
  for (const job of options.jobs) {
    // D-348 Punkt 6 / D-349: Die Haken messen AC-06 (Ankunft 0–60 ms nach dem Sollzeitpunkt) und Spin am Anker, darum
    // ohne Angabe ausdrücklich +20 ms statt des Standards −2 s; die −2-s-Stichprobe (D-350) setzt `job.arrivalOffset`.
    const added = plan.add({ id: job.id, sppId: job.sppId, groups: [job.lv], waitlist: "firstChoice", arrivalOffset: job.arrivalOffset ?? clockConfig.arrivalOffsetMax });
    if (!added.ok) throw new Error(`Auftrag ${job.id} abgelehnt`);
  }
  const results = await plan.run().all;
  // PR-69 B-1: Spins erst nach dem Lauf auswerten (nichts im Feuerpfad).
  await observed.settle();
  const settled: number | null = anchor;
  const gate = options.jobs.map((job) => {
    const own = starts.filter((start) => start.job === job.id);
    const matched = own.map((start) => navigations.find((entry) => entry.at >= start.before && entry.at <= start.after));
    const startsEngineMs = own.map((start, index) => (matched[index]?.at ?? start.before) * 1000);
    // Fensterzähler: höchster Wert aus `gate.navigate.inWindow` und den gebuchten Gate-Zulassungen dieses Auftrags in
    // [A, A + 10 s) (Engine-Uhr). Beobachtung (UI-3-ANSCHLUSS): Das Gate meldet `gate.navigate` erst beim Abrechnen;
    // beim Klick liegt das nach der Antwortseite, dann trägt `inWindow` nicht mehr alle Fensterstarts.
    const logged = matched.reduce((max, entry) => Math.max(max, entry?.inWindow ?? 0), 0);
    const admittedInWindow = settled === null ? 0
      : startsEngineMs.filter((at) => at >= settled * 1000 && at < (settled + windowSec) * 1000).length;
    const inWindowMax = Math.max(logged, admittedInWindow);
    return { id: job.id, navigations: own.length, inWindowMax, startsEngineMs };
  });
  return {
    phases: options.jobs.map((job) => results.get(job.id)?.state.phase ?? "MISSING"),
    navigateStartMs: options.jobs.map((job) => dispatch.get(job.id) ?? Number.NaN),
    gate,
    anchor: settled,
    offset: service.latest?.offset ?? 0,
    marks: {
      runStartMs, windowsEndMs, prepEndMs, spinStartMs, openingMs: settled === null ? Number.NaN : toPerfMs(settled), releasedMs,
      runEndMs: performance.now(),
    },
    spins,
  };
}

/** Synthetische Aufträge 1…n wie im S18-Szenario der Spec (Planpunkte 9000nn, Gruppen 90nn). */
export function s18Jobs(count: number): HookJob[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `job-${index + 1}`, sppId: `9000${String(index + 1).padStart(2, "0")}`, lv: `90${String(index + 1).padStart(2, "0")}`,
  }));
}

/** Z1-Aufträge (wie LB-51 Z1): job-a auf 9001, job-b auf 9002; B zuerst angelegt. */
export const z1Jobs: readonly HookJob[] = [
  { id: "job-b", sppId: "900002", lv: "9002" },
  { id: "job-a", sppId: "900001", lv: "9001" },
];

export interface Z1Outcome {
  readonly anchorRelativeToOpeningMs: number;
  readonly anchorEngineMs?: number;
  readonly jobs: readonly {
    readonly id: string; readonly phase: string; readonly gateNavigations: number; readonly gateInWindowMax: number;
    readonly gateStartsEngineMs: readonly number[];
  }[];
}

/**
 * Z1 (OR-SHELL §7.2, wie LB-51 Z1 in Echtzeit): As erster Load hängt, bis eine Uhrmessung begonnen hat und die Öffnung
 * vorbei ist (+0,5 s); jede Uhrmessung kehrt erst zurück, nachdem A navigiert hat. Der Anker entsteht so spät.
 * `opensAtMs` = Öffnung des Fakes auf dessen Serveruhr (ms), `serverClockOffsetMs` = Versatz der Serveruhr zur PC-Uhr.
 */
export async function runZ1(options: Pick<RunOptions, "base" | "sessionBase" | "transport" | "createTab"> & {
  readonly opensAtMs: number; readonly serverClockOffsetMs: number;
}): Promise<Z1Outcome> {
  assertLoopbackTarget(options.base, options.sessionBase);
  let measuring: () => void = () => undefined;
  const measureStarted = new Promise<void>((resolve) => { measuring = resolve; });
  let navigated: () => void = () => undefined;
  const aNavigated = new Promise<void>((resolve) => { navigated = resolve; });
  const result = await runScheduledJobs({
    base: options.base,
    sessionBase: options.sessionBase,
    transport: options.transport,
    jobs: z1Jobs,
    createTab: options.createTab,
    beforeLoad: async (jobId, index) => {
      if (jobId !== "job-a" || index !== 0) return;
      await measureStarted;
      const wait = options.opensAtMs - options.serverClockOffsetMs + 500 - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      setTimeout(navigated, 0);
    },
    wrapClock: (clock) => ({
      measure: async (deadline) => {
        measuring();
        await aNavigated;
        return clock.measure(deadline);
      },
      current: (deadline) => clock.current(deadline),
      fireAt: (opening, sync, url, arrivalOffset) => clock.fireAt(opening, sync, url, arrivalOffset),
      waitPrecisely: (deadline) => clock.waitPrecisely(deadline),
    }),
  });
  return {
    // Anker auf der Engine-Uhr + gemessener Offset (Server − Engine) = Serverzeit; relativ zur Öffnung des Fakes (ms).
    anchorRelativeToOpeningMs: result.anchor === null ? Number.NaN : Math.round((result.anchor + result.offset) * 1000 - options.opensAtMs),
    ...(result.anchor === null ? {} : { anchorEngineMs: result.anchor * 1000 }),
    jobs: z1Jobs.map((job, index) => ({
      id: job.id, phase: result.phases[index] ?? "MISSING",
      gateNavigations: result.gate[index]?.navigations ?? 0, gateInWindowMax: result.gate[index]?.inWindowMax ?? 0,
      gateStartsEngineMs: result.gate[index]?.startsEngineMs ?? [],
    })),
  };
}
