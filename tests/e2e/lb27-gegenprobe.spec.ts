import { chromium, expect, test, type Page } from "./riegel.js";
import { busyPage } from "../../fakelpis/pages.js";
import { loadScenario, type MatrixScenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import type { JobPhase } from "../../src/core/engine/job-machine.js";
import { courseUrl, runJob, type JobTimeline } from "../../src/core/engine/job-runner.js";
import { OpeningRegister } from "../../src/core/engine/opening-binding.js";
import { openingKey, SessionBrake } from "../../src/core/engine/session-brake.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { EngineNotice, NavigationAdmission, PageAdapter, SessionPort, TimeTransport } from "../../src/core/ports.js";
import { boundGate } from "../gemeinsam/gate.js";
import { OPEN } from "../gemeinsam/frist.js";

/**
 * LB-INT3 · Browser-Gegenprobe LB-27 (Regel 19; Claude prüft Claude-Code von worker-3, nach D-094 kein Codex-Prüfer).
 * Plan aus rueckgaben/LB-27.md 1–5 im echten Chromium gegen den Fake-LPIS. Störungen nur testseitig (page.route,
 * chrome://crash, fake.close), fakelpis/ bleibt unverändert. Nur mit ENGINE_PROBE=1 (Fälle warten auf die Serverminute).
 */
test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
test.setTimeout(4 * 60 * 1000);

const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const engineClock = () => new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
const dlvo = (url: string) => url.includes("DLVO");

type Fake = Awaited<ReturnType<typeof startFakeLpis>>;
interface Ctx { readonly fake: Fake; readonly page: Page; readonly phase: () => JobPhase | null; readonly crash: () => void }

/** Adapter, der den neuen Tab erst beim ersten Aufruf öffnet (recreatePage ist synchron). */
class LazyAdapter implements PageAdapter {
  private readonly inner: Promise<PlaywrightPageAdapter>;
  constructor(open: () => Promise<Page>) {
    this.inner = open().then((page) => new PlaywrightPageAdapter(page, undefined, "fake"));
    // Wird der Tab nie gebraucht, schließt der Test den Browser vorher; das ist kein Fehler des Falls.
    this.inner.catch(() => undefined);
  }
  async loadAndScan(url: string, admit: NavigationAdmission) { return (await this.inner).loadAndScan(url, admit); }
  async scan() { return (await this.inner).scan(); }
  async clickAndWait(target: Parameters<PlaywrightPageAdapter["clickAndWait"]>[0], admit: NavigationAdmission) {
    return (await this.inner).clickAndWait(target, admit);
  }
}

async function runCase(options: {
  readonly scenario: MatrixScenario;
  readonly timeline?: JobTimeline;
  readonly recreate?: boolean;
  readonly arrange: (ctx: Ctx) => Promise<void>;
}) {
  const fake = await startFakeLpis({ scenario: { ...options.scenario, latency } });
  const browser = await chromium.launch();
  const browserRequests: { method: string; url: string; phase: JobPhase | null }[] = [];
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-1", "x-fake-tab": "tab-1" } });
    const page = await context.newPage();
    const clock = engineClock();
    let phase: JobPhase | null = null;
    context.on("request", (request) => {
      if (dlvo(request.url())) browserRequests.push({ method: request.method(), url: request.url(), phase });
    });
    await options.arrange({ fake, page, phase: () => phase, crash: () => void page.goto("chrome://crash").catch(() => undefined) });
    const notices: EngineNotice[] = [];
    const sink = { report: (notice: EngineNotice) => notices.push(notice) };
    const sessionPort: SessionPort = {
      check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
      async silentLogin() {
        const response = await fetch(`${fake.baseUrl}/lpis`, { redirect: "follow" });
        const base = sessionBaseOf(response.url);
        return base ? { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: clock.now() } } : { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
      },
    };
    const transport: TimeTransport = {
      async measureHttpDate(target, limit) {
        const t0 = clock.now();
        const response = await fetch(probeUrl(target), { method: target.method });
        const t1 = clock.now();
        const date = response.headers.get("date");
        return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
      },
      measureNtp: async () => ({ ok: false, error: { code: "unavailable" } }),
    };
    const events: string[] = [];
    const report = await runJob(
      { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "none", arrivalOffset: 0.02 /* D-348 Punkt 6: ausdrücklich +20 ms */ },
      {
        clock, page: new PlaywrightPageAdapter(page, undefined, "fake"), session: new SessionManager(sessionPort, sink),
        clockService: new ClockService(clock, transport, clockProbeFor(`${fake.baseUrl}/`), [], undefined, sink), sink,
        onPhase: (next) => { phase = next; },
        logger: { log: (event, fields) => { if (/^(fire\.click|gate\.click-outcome-unknown|job\.)/.test(event)) events.push(`${event} ${JSON.stringify(fields ?? {})}`); } },
        ...(options.timeline ? { timeline: options.timeline } : {}),
        ...(options.recreate ? { recreatePage: () => new LazyAdapter(() => context.newPage()) } : {}),
      },
    );
    const server = fake.getRequests().filter((entry) => dlvo(entry.path));
    const codes = notices.map((notice) => ("code" in notice ? notice.code : notice.kind));
    console.log(JSON.stringify({
      phases: report.phases, state: report.state.phase, attention: report.state.attention, codes,
      server: server.map((entry) => `${entry.method}${entry.rejection ? `(${entry.rejection})` : ""}`),
      browser: browserRequests.map((entry) => `${entry.method}@${entry.phase}`), events,
    }));
    return { report, notices, codes, server, browserRequests };
  } finally {
    await browser.close();
    await fake.close();
  }
}

const posts = (list: readonly { method: string }[]) => list.filter((entry) => entry.method === "POST").length;
const after = <T extends { method: string }>(list: readonly T[], index: number) => list.slice(index + 1);
const lastPostIndex = (list: readonly { method: string }[]) => list.map((entry) => entry.method).lastIndexOf("POST");
/** Offen ohne „ab …“: „Jetzt anmelden“ (fireNow), der Klick folgt sofort. */
const openScenario = (id: string): MatrixScenario => ({ ...loadScenario(id), opensInSec: -120 });

// Plan 1 · B10: dritter POST mit Absturz bzw. hängender Antwort (Navigation-Timeout).
for (const fault of ["crash", "hang"] as const) {
  test(`1 B10 dritter POST mit ${fault === "crash" ? "Tab-Absturz" : "hängender Antwort"} → genau 3 POST, UNCLEAR, Alarm, danach kein DLVO`, async () => {
    test.setTimeout(fault === "hang" ? 5 * 60 * 1000 : 3 * 60 * 1000);
    const { report, codes, server, browserRequests } = await runCase({
      scenario: openScenario("S10"),
      arrange: async ({ page, crash }) => {
        let count = 0;
        await page.route("**/DLVO*", async (route) => {
          if (route.request().method() !== "POST" || ++count < 3) return route.continue();
          await route.fetch();
          if (fault === "crash") crash();
          else await new Promise(() => undefined);
        });
      },
    });
    expect(posts(server)).toBe(3);
    expect(report.state.phase).toBe("UNCLEAR");
    expect(codes).toContain("job.click-outcome-unknown");
    expect(after(browserRequests, lastPostIndex(browserRequests))).toEqual([]);
  });
}

// Plan 2 · B10: Warteseite als Klickantwort, Absturz während des Wartens (ohne und mit neuem Tab).
for (const recreate of [false, true]) {
  test(`2 B10 Warteseite + Absturz${recreate ? " mit recreatePage" : ""} → 1 POST, 0 eigene GETs danach, UNCLEAR`, async () => {
    const { report, codes, server, browserRequests } = await runCase({
      scenario: openScenario("S23"),
      recreate,
      arrange: async ({ page, crash }) => {
        await page.route("**/DLVO*", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          await route.fetch();
          await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: busyPage() });
          setTimeout(crash, 1000);
        });
      },
    });
    expect(posts(server)).toBe(1);
    expect(report.state.phase).toBe("UNCLEAR");
    expect(codes).toContain("job.click-outcome-unknown");
    expect(after(browserRequests, lastPostIndex(browserRequests))).toEqual([]);
    expect(after(server, lastPostIndex(server))).toEqual([]);
  });
}

/** Entfernt die Zeile der LV aus der Kurstabelle. */
const withoutRow = (html: string, lv: string) => html.replace(new RegExp(`<tr>(?:(?!</tr>)[\\s\\S])*#LV${lv}(?:(?!</tr>)[\\s\\S])*</tr>`, "g"), "");

// Plan 3 · B11: Logout in FIRING vor dem Klick, nach dem Re-Login fehlt die Wunsch-LV.
test("3 B11 Logout in FIRING, Seite nach Re-Login ohne Wunsch-LV → NEEDS_ATTENTION lv-missing, 0 POST", async () => {
  const { report, server, browserRequests } = await runCase({
    scenario: { ...loadScenario("S01"), opensInSec: 20 },
    timeline: { preflightBefore: 8, keepaliveEvery: 100, finalSyncBefore: 3 },
    arrange: async ({ fake, page, phase }) => {
      let loggedOut = false;
      await page.route("**/DLVO*", async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        if (phase() === "FIRING" && !loggedOut) {
          loggedOut = true;
          return route.fulfill({ status: 302, headers: { location: `${fake.baseUrl}/lpis` } });
        }
        if (loggedOut) {
          const response = await route.fetch();
          return route.fulfill({ response, body: withoutRow(await response.text(), "9001") });
        }
        return route.continue();
      });
    },
  });
  expect(report.phases).toContain("RECOVERING");
  expect(report.state.phase).toBe("NEEDS_ATTENTION");
  expect(report.state.attention).toMatchObject({ reason: "lv-missing" });
  expect(posts(server)).toBe(0);
  expect(posts(browserRequests)).toBe(0);
});

/** Verschiebt die angezeigte Öffnung „ab TT.MM.JJJJ HH:MM“ um eine Minute. */
const shiftOpening = (html: string) => html.replace(/ab (\d{2}\.\d{2}\.\d{4}) (\d{2}):(\d{2})/g, (_match, day: string, hh: string, mm: string) => {
  const total = Number(hh) * 60 + Number(mm) + 1;
  return `ab ${day} ${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
});
const withoutTable = (html: string) => html.replace(/<table class="b3k-data">[\s\S]*?<\/table>/, "");

// Plan 5 · N-2: in HOLDING (Keepalive) und FINAL_SYNC (letzter Reload): Öffnung verschoben, Tabelle weg, Server gestoppt.
// D-113 (LB-51-N2, GP10 F6): Server gestoppt ist ein reiner Netzfehler – laut (Warnung, ab dem zweiten Alarm), kein Stopp.
for (const target of ["HOLDING", "FINAL_SYNC"] as const) {
  for (const variant of ["opening-changed", "layout", "network"] as const) {
    const expectation = variant === "network" ? "laut, kein Stopp (D-113)" : `NEEDS_ATTENTION ${variant}, danach kein GET`;
    test(`5 N-2 ${target}: ${variant} → ${expectation}`, async () => {
      let disturbedAt = -1;
      const { report, codes, server, browserRequests } = await runCase({
        // FINAL_SYNC misst die Uhr erneut (mehrere Sekunden); mit zu kurzem finalSyncBefore läge der letzte Reload erst
        // nach der Öffnung (Seite ohne „ab …“). Deshalb dort eine längere Zeitachse.
        scenario: { ...loadScenario("S01"), opensInSec: target === "HOLDING" ? 40 : 70 },
        timeline: target === "HOLDING"
          ? { preflightBefore: 30, keepaliveEvery: 8, finalSyncBefore: 5 }
          : { preflightBefore: 40, keepaliveEvery: 15, finalSyncBefore: 20 },
        arrange: async ({ fake, page, phase }) => {
          await page.route("**/DLVO*", async (route) => {
            if (route.request().method() !== "GET" || phase() !== target || disturbedAt >= 0) return route.continue();
            disturbedAt = Date.now();
            if (variant === "network") {
              void fake.close();
              return route.abort("connectionrefused");
            }
            const response = await route.fetch();
            const html = await response.text();
            const body = variant === "layout" ? withoutTable(html) : shiftOpening(html);
            console.log(JSON.stringify({ disturb: variant, phase: phase(), changed: body !== html }));
            return route.fulfill({ response, body });
          });
        },
      });
      expect(disturbedAt).toBeGreaterThan(0);
      expect(posts(server)).toBe(0);
      if (variant === "network") {
        // Kein Stopp wegen des Netzfehlers: Warnung, HOLDING weiter im Takt, FINAL_SYNC weiter ins Feuern.
        expect(codes).toContain("job.network-warning");
        expect(codes).not.toContain("job.attention.network");
        expect(report.state.attention?.reason).not.toBe("network");
        const after = browserRequests.filter((entry) => entry.phase === target && entry.method === "GET");
        if (target === "HOLDING") {
          expect(after.length).toBeGreaterThan(1);
        } else {
          expect(report.phases).toContain("FIRING");
        }
        return;
      }
      expect(report.state.phase).toBe("NEEDS_ATTENTION");
      expect(report.state.attention).toMatchObject({ reason: variant, from: target });
      const disturbed = browserRequests.findIndex((entry) => entry.phase === target && entry.method === "GET");
      expect(browserRequests.slice(disturbed + 1)).toEqual([]);
      expect(posts(server)).toBe(0);
    });
  }
}

// Plan 4 · B12: zwei Aufträge derselben Öffnung, Feuerzeitpunkte über eine Sekundengrenze (x,499 / x,508), dazu eine
// künstlich doppelte Schleife von Auftrag 1. Gemeinsames Limit 30, die Sperre trifft beide, Server ≤ 30 in 10 s.
test("4 B12 gemeinsame Bremse über eine Sekundengrenze und doppelte Schleife → ≤ 30 Navigationen, Sperre trifft beide Aufträge", async () => {
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S18"), opensInSec: -120, latency } });
  const browser = await chromium.launch();
  try {
    const clock = engineClock();
    const response = await fetch(`${fake.baseUrl}/lpis`, { redirect: "follow" });
    const base = sessionBaseOf(response.url);
    expect(base).not.toBeNull();
    const brake = new SessionBrake();
    const opensAt = Math.floor(fake.opensAtMs / 1000);
    // LB-51: ein gemeinsames Register (Zählfenster und Anker) für alle Tabs der Öffnung, wie im Scheduler.
    const register = new OpeningRegister(clock);
    const second = Math.floor(clock.now()) + 2;
    const tabs = [
      { job: "job-1", tab: "tab-1", fireAt: second + 0.499 },
      { job: "job-1", tab: "tab-1b", fireAt: second + 0.499 },
      { job: "job-2", tab: "tab-2", fireAt: second + 0.508 },
    ];
    const results = await Promise.all(tabs.map(async ({ job, tab, fireAt }) => {
      const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": job, "x-fake-tab": tab } });
      const page = await context.newPage();
      const gate = boundGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock, { fireAt, key: openingKey(opensAt, job), register, brake: { brake, jobId: job } }).gate;
      await clock.sleepUntil(fireAt);
      const outcomes: string[] = [];
      while (clock.now() < fireAt + 11) {
        const loaded = await gate.load({ url: courseUrl(base ?? "", job === "job-1" ? "900001" : "900002"), epoch: 0 }, "fire", OPEN);
        const outcome = loaded.ok ? loaded.value.kind : loaded.error.details ?? loaded.error.code;
        outcomes.push(outcome);
        if (outcome === "session-brake") break;
      }
      return { job, tab, loads: gate.stats.loads, last: outcomes.at(-1) };
    }));
    const start = Math.min(...tabs.map((t) => t.fireAt));
    const inWindow = fake.getRequests().filter((entry) => entry.method === "GET" && dlvo(entry.path)
      && entry.arrivedAtMs >= 0).length;
    const key = openingKey(opensAt, "job-1");
    const window = register.window(key) ?? { start: 0, end: 0 };
    console.log(JSON.stringify({ results, count: brake.count(key, window), limit: brake.limit(key), tripped: brake.isTripped(key), serverGets: inWindow, start }));
    expect(brake.limit(key)).toBe(30);
    expect(brake.count(key, window)).toBeLessThanOrEqual(30);
    expect(brake.isTripped(key)).toBe(true);
    expect(results.every((r) => r.last === "session-brake")).toBe(true);
    expect(results.reduce((sum, r) => sum + r.loads, 0)).toBeLessThanOrEqual(30);
    expect(inWindow).toBeLessThanOrEqual(30);
  } finally {
    await browser.close();
    await fake.close();
  }
});
