import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, expect, test, type Page } from "./riegel.js";
import { loadScenario, type Scenario } from "../../fakelpis/scenario.js";
import { startFakeLpis } from "../../fakelpis/server.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { clockProbeFor, probeUrl } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { EngineClock } from "../../src/core/clock/engine-clock.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { runJob } from "../../src/core/engine/job-runner.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import { clickSignatures, type ClickMode } from "../../src/core/lpis/click-signatures.js";
import { createCourseReader, snapshotFromScan, type CourseScan } from "../../src/core/lpis/course-page.js";
import { createElementJudge } from "../../src/core/lpis/element-facts.js";
import type { ClickAction, PageSnapshot } from "../../src/core/lpis/model.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { EngineNotice, NavigationAdmission, SessionPort, TimeTransport } from "../../src/core/ports.js";
import klickFaelle from "../gemeinsam/klick-faelle.json" with { type: "json" };
import { ambiguousMatrix, forbiddenMatrix, type MatrixElement } from "../gemeinsam/klick-matrix.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { boundGate, openGate } from "../gemeinsam/gate.js";
import { OPEN } from "../gemeinsam/frist.js";

/**
 * LB-NL4 (Regel 19, P-002, E-013, D-063 A): Browser-Gegenprobe zu LB-28 im echten Chromium-DOM, Fake-LPIS bzw.
 * lokaler Handserver über Loopback. Punkte 1–4 der LB-28-Rückgabe; Punkt 5 ist die Gesamtsuite.
 */
test.setTimeout(3 * 60 * 1000);

const engineClock = () => new EngineClock({ timeOrigin: performance.timeOrigin, now: () => performance.now() });
const posts = (requests: readonly { method: string }[]) => requests.filter(({ method }) => method === "POST").length;

async function withFakeCourse<T>(scenario: Scenario, body: (page: Page, course: string, fake: Awaited<ReturnType<typeof startFakeLpis>>) => Promise<T>) {
  const fake = await startFakeLpis({ scenario: { ...scenario, opensInSec: 1, openingAlignment: "exact" } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
    const course = `${page.url()}DLVO?SPP=900001`;
    await page.waitForTimeout(Math.max(0, fake.opensAtMs - Date.now()) + 300);
    return await body(page, course, fake);
  } finally {
    await browser.close();
    await fake.close();
  }
}

/** S01 mit LV 9001 wahlweise als `<button type="submit">anmelden</button>` statt `<input type="submit">`. */
function s01(variant: "input" | "button"): Scenario {
  const base = loadScenario("S01");
  return variant === "input" ? base : {
    ...base,
    planPoints: base.planPoints.map((point) => ({
      ...point, groups: point.groups.map((group) => group.lv === "9001" ? { ...group, buttonLabel: "anmelden" } : group),
    })),
  };
}

// Punkt 1: Live-Riegel. Dieselbe synthetische Signatur: Fake-Modus 1 POST, Live-Modus 0 POST und synthetic-signature.
for (const variant of ["input", "button"] as const) {
  for (const mode of ["fake", "live"] as const satisfies readonly ClickMode[]) {
    test(`1 ${variant} LVA_/anmelden im Modus ${mode}`, async () => {
      await withFakeCourse(s01(variant), async (page, course, fake) => {
        const adapter = new PlaywrightPageAdapter(page, undefined, mode === "fake" ? "fake" : undefined);
        const loaded = await adapter.loadAndScan(course, fixtureAdmission);
        if (!loaded.ok || loaded.value.kind !== "GROUPS") throw new Error(`keine Gruppenseite: ${JSON.stringify(loaded)}`);
        expect(loaded.value.rowsByLv["9001"]?.button).toMatchObject({ verdict: "allowed", action: "register", facts: { tag: variant } });
        const clicked = await adapter.clickAndWait({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission);
        if (mode === "fake") {
          expect(clicked.ok).toBe(true);
          expect(posts(fake.getRequests())).toBe(1);
        } else {
          expect(clicked).toEqual({ ok: false, error: { code: "invalid-state", details: "synthetic-signature" } });
          expect(posts(fake.getRequests())).toBe(0);
        }
      });
    });
  }
}

// Punkt 2: Knotentausch per cloneNode(true) zwischen Scan und Klick (B8) → changed, kein POST; Reload über das Gate (B9).
test("2 Knotentausch per cloneNode → button-changed, 0 POST; nächster Load über das Gate, dann genau 1 POST", async () => {
  await withFakeCourse(loadScenario("S01"), async (page, course, fake) => {
    const gate = openGate(new PlaywrightPageAdapter(page, undefined, "fake"), engineClock());
    const first = await gate.load({ url: course, epoch: 0 }, "fire", OPEN);
    if (!first.ok || first.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
    await page.evaluate(() => {
      const submit = document.querySelector('form[name="LVA_9001"] input[type="submit"]');
      submit?.replaceWith(submit.cloneNode(true));
    });
    // Ein weiterer Scan desselben Dokuments darf den festgehaltenen Knoten nicht auf den Ersatz umbiegen.
    const again = await gate.observe(OPEN);
    expect(again.ok && again.value.kind === "GROUPS" && again.value.snapshotId).toBe(first.value.snapshotId);
    const changed = await gate.submit({ snapshotId: first.value.snapshotId, lv: "9001", action: "register" }, 0, OPEN, OPEN);
    expect(changed).toEqual({ ok: false, error: { code: "invalid-state", details: "button-changed" } });
    expect(posts(fake.getRequests())).toBe(0);

    const reloaded = await gate.load({ url: course, epoch: 0 }, "fire", OPEN);
    if (!reloaded.ok || reloaded.value.kind !== "GROUPS") throw new Error("kein Reload");
    const clicked = await gate.submit({ snapshotId: reloaded.value.snapshotId, lv: "9001", action: "register" }, 0, OPEN, OPEN);
    expect(clicked.ok).toBe(true);
    expect(posts(fake.getRequests())).toBe(1);
    // D-128: Gebucht wird nur ein tatsächlich gestarteter Klick; der abgelehnte Knotentausch sendet nichts.
    expect(gate.stats).toMatchObject({ loads: 2, submits: 1 });
  });
});

// Punkt 2, Dauertausch: Jeder Klickwunsch trifft einen getauschten Knoten. Die Feuer-Schleife lädt nur über das Gate
// nach, bleibt im Budget (≤ 15 in 10 s, nie parallel) und löst nie einen POST aus. Läuft bis giveUpAfter (~2 min).
test("2b Dauertausch → 0 POST, Server ≤ 15 Kurs-GETs in 10 s, nie parallel, GAVE_UP", async () => {
  test.skip(!process.env.ENGINE_PROBE, "Nur mit ENGINE_PROBE=1");
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S01"), opensInSec: 3, openingAlignment: "exact" } });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-t", "x-fake-tab": "tab-t" } });
    await context.addInitScript(() => {
      setInterval(() => {
        for (const submit of document.querySelectorAll('form[name^="LVA_"] input[type="submit"]')) {
          submit.replaceWith(submit.cloneNode(true));
        }
      }, 5);
    });
    const page = await context.newPage();
    await page.goto(`${fake.baseUrl}/lpis`, { waitUntil: "domcontentloaded" });
    const course = `${page.url()}DLVO?SPP=900001`;
    const clock = engineClock();
    const events: string[] = [];
    const fireAt = fake.opensAtMs / 1000 + 0.02;
    const gate = boundGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock, { fireAt }).gate;
    const report = await runFireLoop({ target: { url: course, epoch: 0 }, groups: ["9001"], fireAt, waitlist: "none" }, gate, clock,
      undefined, { log: (event, fields) => { if (event === "fire.click-skipped") events.push(String(fields?.reason)); } });
    const requests = fake.getRequests();
    const firstTen = requests.filter((entry) => entry.method === "GET" && entry.path.includes("DLVO") &&
      entry.relativeToOpeningMs >= 0 && entry.relativeToOpeningMs < 10_000);
    console.log(JSON.stringify({ result: report.result, loads: report.loads, clicks: report.clicks, firstTen: firstTen.length,
      skipped: events.length, reasons: [...new Set(events)], gates: gate.stats, gentleness: fake.getGentleness() }));
    expect(posts(requests)).toBe(0);
    expect(firstTen.length).toBeLessThanOrEqual(15);
    expect(fake.getGentleness().every((entry) => entry.maxConcurrentRequests <= 1)).toBe(true);
    expect(report.result.kind).toBe("GAVE_UP");
    // Jeder Klickversuch trifft einen getauschten Knoten. Ist das Fensterbudget von Loads ausgeschöpft, lehnt die Zulassung
    // den Klick schon vor dem DOM ab (D-128, Fehlerklasse „Budget: still und weiter“); beides sendet nichts.
    expect(events).toContain("button-changed");
    expect(new Set(events).size).toBe(new Set(events.filter((reason) => reason === "button-changed" || reason === "budget")).size);
  } finally {
    await browser.close();
    await fake.close();
  }
});

// Punkt 3: PR-04-Fälle im echten DOM (Handserver), je auf Erstseite, als Klickantwort und nach BUSY.
const lvaForm = (action: string) =>
  `<form name="LVA_9001" method="post" action="${action}"><input type="submit" name="action" value="anmelden"></form>`;
const row = (action: string) => `<tr><td class="ver_id">9001</td><td class="capacity"><span class="capacity_entry">0 / 25</span></td><td class="action">${action}</td></tr>`;
const table = (rows: string) => `<table class="b3k-data"><tbody>${rows}</tbody></table>`;
const pr04: Record<string, { body: (post: string) => string; expect: (snapshot: Extract<PageSnapshot, { kind: "GROUPS" }>) => void }> = {
  "zweites Formular mit neutralem Submit": {
    body: (post) => table(row(`${lvaForm(post)}<form name="suche" method="get" action="${post}"><input type="submit" value="los"></form>`)),
    expect: (s) => expect(s.rowsByLv["9001"]?.button).toMatchObject({ verdict: "ambiguous" }),
  },
  "äußeres WLDEL_-Formular um die Tabelle": {
    body: (post) => `<form name="WLDEL_9001" method="post" action="${post}">${table(row(lvaForm(post)))}</form>`,
    expect: (s) => expect(["forbidden", "ambiguous"]).toContain(s.rowsByLv["9001"]?.button?.verdict),
  },
  "Submit über form= einem WLDEL_-Formular zugeordnet": {
    body: (post) => `<form id="fx" name="WLDEL_9001" method="post" action="${post}"></form>` +
      table(row(`<input type="submit" name="action" value="anmelden" form="fx">`)),
    expect: (s) => expect(["forbidden", "ambiguous"]).toContain(s.rowsByLv["9001"]?.button?.verdict),
  },
  "doppelte LV, eine Zeile scheinbar angemeldet": {
    body: (post) => table(
      row(`<form name="LVDEL_9001" method="post" action="${post}"><input type="submit" name="action" value="abmelden"></form>`) +
      row(lvaForm(post))),
    expect: (s) => expect(s.rowsByLv["9001"]).toMatchObject({ ambiguous: "duplicate-lv" }),
  },
  "Label anmelden ohne bekannten Code (XYZ_)": {
    body: (post) => table(row(`<form name="XYZ_9001" method="post" action="${post}"><input type="submit" name="action" value="anmelden"></form>`)),
    expect: (s) => expect(s.rowsByLv["9001"]?.button).toMatchObject({ verdict: "refused" }),
  },
};

async function handServer() {
  const postsByCase = new Map<string, number>();
  const busySeen = new Set<string>();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const name = Object.keys(pr04)[Number(url.searchParams.get("case"))] ?? "";
    const context = url.searchParams.get("ctx") ?? "first";
    // Nur ein Index in der URL: ein Fallname wie „WLDEL_…“ im Formularziel wäre selbst ein Verbotstoken.
    const post = `DLVO?SPP=1&amp;case=${Object.keys(pr04).indexOf(name)}&amp;ctx=${context}`;
    const html = (body: string) => `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
    const caseBody = pr04[name]?.body(post) ?? "";
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (request.method === "POST") {
      postsByCase.set(`${name}/${context}`, (postsByCase.get(`${name}/${context}`) ?? 0) + 1);
      response.end(html(caseBody));
    } else if (context === "click") {
      response.end(html(table(row(lvaForm(post)))));
    } else if (context === "busy" && !busySeen.has(name)) {
      busySeen.add(name);
      // Warteseite, die sich ohne Navigation in die Kursseite verwandelt (B1 aus LB-NL3 bleibt außen vor).
      response.end(html(`<p>Bitte warten …</p><script>setTimeout(() => { document.body.innerHTML = ${JSON.stringify(caseBody)}; }, 800)</script>`));
    } else {
      response.end(html(caseBody));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (name: string, context: string) => `http://127.0.0.1:${port}/kdcs/i/s/DLVO?SPP=1&case=${Object.keys(pr04).indexOf(name)}&ctx=${context}`,
    posts: (name: string, context: string) => postsByCase.get(`${name}/${context}`) ?? 0,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

for (const [name, { expect: check }] of Object.entries(pr04)) {
  test(`3 PR-04 im echten DOM: ${name} (Erstseite, Klickantwort, nach BUSY) → nie geklickt`, async () => {
    const server = await handServer();
    const browser = await chromium.launch();
    try {
      for (const context of ["first", "click", "busy"] as const) {
        const page = await browser.newPage();
        // Fake-Modus: Nur die Klicksperre selbst darf hier verhindern, nicht der Live-Riegel.
        const gate = openGate(new PlaywrightPageAdapter(page, undefined, "fake"), engineClock());
        let snapshot = await gate.load({ url: server.url(name, context), epoch: 0 }, "fire", OPEN);
        if (context === "click") {
          if (!snapshot.ok || snapshot.value.kind !== "GROUPS") throw new Error("keine saubere Erstseite");
          snapshot = await gate.submit({ snapshotId: snapshot.value.snapshotId, lv: "9001", action: "register" }, 0, OPEN, OPEN);
        }
        if (!snapshot.ok || snapshot.value.kind !== "GROUPS") throw new Error(`${context}: keine Gruppenseite: ${JSON.stringify(snapshot)}`);
        check(snapshot.value);
        const refused = await gate.submit({ snapshotId: snapshot.value.snapshotId, lv: "9001", action: "register" }, 0, OPEN, OPEN);
        expect(refused.ok, `${context}`).toBe(false);
        expect(server.posts(name, context), `${context}`).toBe(context === "click" ? 1 : 0);
        await page.close();
      }
    } finally {
      await browser.close();
      await server.close();
    }
  });
}

// Punkt 3, Matrix: alle Verbots- und Mehrdeutigkeitsfälle und die gemeinsamen Klickfälle im echten Chromium-DOM
// (DOMParser: echte Attribut-, Entity- und Formularzuordnung), dasselbe Leserskript wie in der Seite.
interface SharedCase { name: string; element: MatrixElement & { tag: string }; verdict: string; targetAction: ClickAction; refusal: string | null }
const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const attributes = (values: Record<string, string>) => Object.entries(values).map(([key, value]) => ` ${key}="${escapeHtml(value)}"`).join("");
function caseHtml(element: { tag: string; attrs: Record<string, string>; text: string; form: Record<string, string> | null }): string {
  const control = element.tag === "input"
    ? `<input${attributes(element.attrs)}>`
    : `<${element.tag}${attributes(element.attrs)}>${escapeHtml(element.text)}</${element.tag}>`;
  const cell = element.form ? `<form${attributes(element.form)}>${control}</form>` : control;
  return `<!doctype html><html><body>${table(`<tr><td class="ver_id">9001</td><td class="action">${cell}</td></tr>`)}</body></html>`;
}

test("3b Matrix im echten DOM: 1.386 Verbots-, 8 Mehrdeutigkeits- und 51 gemeinsame Klickfälle", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const reader = `(${createCourseReader.toString()})((${createElementJudge.toString()})(${JSON.stringify(clickSignatures)}), "live")`;
    const shared = klickFaelle as unknown as SharedCase[];
    const documents = [...forbiddenMatrix(), ...ambiguousMatrix(), ...shared].map(({ element }) => caseHtml(element));
    const scans = await page.evaluate(`(() => { const reader = ${reader};
      return ${JSON.stringify(documents)}.map((html) => reader.scan(new DOMParser().parseFromString(html, "text/html"))); })()`) as CourseScan[];
    const failures: string[] = [];
    const snapshots = scans.map((scan) => snapshotFromScan(scan, 1));
    const button = (snapshot: PageSnapshot) => snapshot.kind === "GROUPS" ? snapshot.rowsByLv["9001"]?.button ?? null : null;
    const { judge } = createElementJudge();
    const click = (snapshot: PageSnapshot, action: ClickAction) => checkClick(snapshot, null, { snapshotId: 1, lv: "9001", action });
    forbiddenMatrix().forEach(({ name }, index) => {
      const snapshot = snapshots[index]!;
      if (button(snapshot)?.verdict === "allowed" || click(snapshot, "register").ok || click(snapshot, "waitlist").ok) failures.push(`verbot: ${name}`);
    });
    const offset = forbiddenMatrix().length;
    ambiguousMatrix().forEach(({ name }, index) => {
      const snapshot = snapshots[offset + index]!;
      if (button(snapshot)?.verdict !== "ambiguous" || click(snapshot, "register").ok || click(snapshot, "waitlist").ok) failures.push(`mehrdeutig: ${name}`);
    });
    const sharedOffset = offset + ambiguousMatrix().length;
    shared.forEach(({ name, verdict, targetAction, refusal }, index) => {
      const snapshot = snapshots[sharedOffset + index]!;
      const result = click(snapshot, targetAction);
      // Wie tests/unit/click-guard.test.ts: Element-Urteil (judge) auf den im echten DOM erhobenen Fakten.
      const facts = button(snapshot)?.facts;
      const actual = { verdict: facts ? judge(facts).kind : "none", refusal: result.ok ? null : result.error.details ?? result.error.code };
      if (actual.verdict !== verdict || actual.refusal !== refusal) failures.push(`gemeinsam: ${name}: ${JSON.stringify(actual)}`);
    });
    console.log(JSON.stringify({ documents: documents.length, failures: failures.length }));
    expect(failures).toEqual([]);
  } finally {
    await browser.close();
  }
});

// Punkt 4: Tab-Absturz während des Submits (B10) → UNCLEAR mit eigenem Alarm, kein Folge-Load und kein weiterer Klick.
// Ohne `recreatePage` (JobRunner allein) und mit (wie der Scheduler, scheduler.ts:101).
async function crashDuringSubmit(recreate: boolean) {
  const fake = await startFakeLpis({ scenario: { ...loadScenario("S23"), latency: { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 } } });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-fake-job": "job-1", "x-fake-tab": "tab-1" } });
    const page = await context.newPage();
    // Der POST erreicht den Fake (route.fetch), danach stürzt der Tab ab (chrome://crash), bevor die Antwort ankommt.
    await page.route("**/DLVO*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch();
      void page.goto("chrome://crash").catch(() => undefined);
    });
    const clock = engineClock();
    const notices: EngineNotice[] = [];
    const events: string[] = [];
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
    const fresh: Page[] = [];
    const report = await runJob(
      { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "none", arrivalOffset: 0.02 /* D-348 Punkt 6: ausdrücklich +20 ms */ },
      { clock, page: new PlaywrightPageAdapter(page, undefined, "fake"), session: new SessionManager(sessionPort, sink),
        clockService: new ClockService(clock, transport, clockProbeFor(`${fake.baseUrl}/`), [], undefined, sink), sink,
        logger: { log: (event, fields) => { if (event === "fire.click") events.push(`click ok=${String(fields?.ok)}`); } },
        ...(recreate ? { recreatePage: () => {
          // Synchron verlangt: neuen Tab im selben Kontext anlegen, sobald das Gate ihn braucht.
          const adapter = new LazyAdapter(async () => { const next = await context.newPage(); fresh.push(next); return next; });
          return adapter;
        } } : {}) },
    );
    const requests = fake.getRequests().filter((entry) => entry.path.includes("DLVO"));
    const postIndex = requests.findIndex(({ method }) => method === "POST");
    const summary = { phases: report.phases, codes: notices.map((n) => ("code" in n ? n.code : n.kind)), requests: requests.map((r) => r.method), events };
    console.log(JSON.stringify(summary));
    return { report, notices, requests, postIndex };
  } finally {
    await browser.close();
    await fake.close();
  }
}

/** Adapter, der den neuen Tab erst beim ersten Aufruf öffnet (recreatePage ist synchron). */
class LazyAdapter {
  private inner: Promise<PlaywrightPageAdapter>;
  constructor(open: () => Promise<Page>) {
    this.inner = open().then((page) => new PlaywrightPageAdapter(page, undefined, "fake"));
  }
  async loadAndScan(url: string, admit: NavigationAdmission) { return (await this.inner).loadAndScan(url, admit); }
  async scan() { return (await this.inner).scan(); }
  async clickAndWait(target: Parameters<PlaywrightPageAdapter["clickAndWait"]>[0], admit: NavigationAdmission) { return (await this.inner).clickAndWait(target, admit); }
}

// Regression N1 (LB-NL4, behoben in LB-31): Das page-Ereignis „crash“ kommt nach der Ablehnung von waitForNavigation, der
// Adapter meldet deshalb io statt crashed. RequestGate.submit wertet jeden Fehler außer invalid-state/busy nach dem Klick als
// click-outcome-unknown (B10), unabhängig vom Timing.
for (const recreate of [false, true]) {
  test(`4${recreate ? "b" : "a"} Tab-Absturz im Submit${recreate ? " mit recreatePage" : ""} → UNCLEAR, Alarm, genau 1 POST, danach keine Anfrage`, async () => {
    const { report, notices, requests, postIndex } = await crashDuringSubmit(recreate);
    expect(report.state.phase).toBe("UNCLEAR");
    expect(notices).toContainEqual(expect.objectContaining({ kind: "notify", level: "alarm", code: "job.click-outcome-unknown" }));
    expect(posts(requests)).toBe(1);
    expect(requests.slice(postIndex + 1)).toEqual([]);
  });
}
