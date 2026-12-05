import type { Page } from "@playwright/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import type { NavigationAdmission, Result } from "../../src/core/ports.js";
import { fixtureAdmission } from "../gemeinsam/admission.js";
import { boundGate, course } from "../gemeinsam/gate.js";

function pageWithSubmit({ crashAfterClick = false, prefix = "LVA", label = "anmelden", tag = "button" } = {}) {
  const submit = tag === "button"
    ? el("button", { type: "submit" }, [text(label)])
    : el("input", { type: "submit", value: label });
  const document = root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [el("form", { name: `${prefix}_9001` }, [submit])]),
  ])]));
  const url = "http://127.0.0.1/kdcs/i/s/DLVO?SPP=1";
  let onCrash: (() => void) | undefined;
  let rejectNavigation: ((error: Error) => void) | undefined;
  const page = {
    on(event: string, handler: () => void) {
      if (event === "crash") onCrash = handler;
    },
    goto: async () => null,
    url: () => url,
    waitForNavigation: () => crashAfterClick ? new Promise((_resolve, reject) => { rejectNavigation = reject; }) : Promise.resolve(null),
    async evaluate(script: string): Promise<unknown> {
      const result: unknown = Function("document", `return (${script});`)(document);
      if (crashAfterClick && submit.clicks > 0) {
        const error = new Error("Page crashed");
        onCrash?.();
        rejectNavigation?.(error);
        throw error;
      }
      return result;
    },
  } as unknown as Page;
  return { page, submit, url };
}

test.each([
  ["LVA", "anmelden", "button", "register", "live"],
  ["LVA", "anmelden", "button", "register", "fake"],
  ["WLADD", "eintragen", "button", "waitlist", "live"],
  ["WLADD", "eintragen", "button", "waitlist", "fake"],
  ["WLADD", "eintragen", "input", "waitlist", "live"],
  ["WLADD", "eintragen", "input", "waitlist", "fake"],
] as const)("E-013: synthetische Signatur %s/%s (%s, %s) im Modus %s", async (prefix, label, tag, action, mode) => {
  const { page, submit, url } = pageWithSubmit({ prefix, label, tag });
  const adapter = new PlaywrightPageAdapter(page, undefined, mode === "fake" ? "fake" : undefined);
  const scanned = await adapter.loadAndScan(url, fixtureAdmission);
  if (!scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
  expect(scanned.value.rowsByLv["9001"]?.button?.verdict).toBe("allowed");
  const result = await adapter.clickAndWait({ snapshotId: scanned.value.snapshotId, lv: "9001", action }, fixtureAdmission);
  if (mode === "live") {
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "synthetic-signature" } });
    expect(submit.clicks).toBe(0);
  } else {
    expect(result.ok).toBe(true);
    expect(submit.clicks).toBe(1);
  }
});

test("PR-04: Absturz nach Auslösen des Klicks im Adapter → Lauf bricht mit unklarem Ausgang ab", async () => {
  const { page, submit, url } = pageWithSubmit({ crashAfterClick: true });
  const clock = new JumpClock(1000);
  const gate = boundGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
  const report = await runFireLoop({ target: course(url), groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
  expect(report.result).toEqual({ kind: "CLICK_REFUSED", lv: "9001", reason: "click-outcome-unknown" });
  expect(gate.stats).toMatchObject({ loads: 1, submits: 1, inWindow: 2 });
  expect(submit.clicks).toBe(1);
});

/** LB-40b R3: spätester Start am Navigationsaufruf, auch nach verzögerter Tab-Bereitstellung (LazyAdapter). */
function countingPage(clock: JumpClock, gotoSeconds = 0) {
  const { page } = pageWithSubmit();
  const gotos: number[] = [];
  (page as unknown as { goto: () => Promise<null> }).goto = async () => {
    gotos.push(clock.time);
    clock.advance(gotoSeconds);
    return null;
  };
  return { page, gotos };
}

test("D-128: Zulassung abgelehnt → keine Navigation, Fehler unverändert, nichts gebucht", async () => {
  const clock = new JumpClock(1000, 0);
  const { page, gotos } = countingPage(clock);
  const adapter = new PlaywrightPageAdapter(page, undefined, "fake");
  let started = 0;
  const refuse = (details: string) => () => ({ ok: false as const, error: { code: "invalid-state" as const, details } });
  for (const details of ["session-brake", "budget"]) {
    expect(await adapter.loadAndScan("http://127.0.0.1/kdcs/i/s/DLVO?SPP=1", refuse(details))).toEqual({ ok: false, error: { code: "invalid-state", details } });
  }
  expect(await adapter.loadAndScan("http://127.0.0.1/kdcs/i/s/DLVO?SPP=1", () => ({ ok: false, error: { code: "timeout", details: "late-start" } })))
    .toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(gotos).toHaveLength(0);
  // Zugelassen: start() genau einmal, unmittelbar vor goto.
  const admitted = await adapter.loadAndScan("http://127.0.0.1/kdcs/i/s/DLVO?SPP=1", () => ({ ok: true, value: { start: () => { started += 1; expect(gotos).toHaveLength(0); } } }));
  expect(admitted.ok).toBe(true);
  expect(started).toBe(1);
  expect(gotos).toHaveLength(1);
});

test("R3: Gate lässt kurz vor der Frist zu, Tab wird erst nach der Frist bereit → keine Navigation nach der Frist", async () => {
  const clock = new JumpClock(1000, 0);
  const { page, gotos } = countingPage(clock);
  const inner = new PlaywrightPageAdapter(page, undefined, "fake");
  // Wie LazyAdapter: erst auf den Tab warten (hier 2 s), dann den eigentlichen Ladeweg aufrufen.
  const lazy = {
    loadAndScan: async (url: string, admit: NavigationAdmission) => { clock.advance(2); return inner.loadAndScan(url, admit); },
    scan: () => inner.scan(),
    clickAndWait: (target: Parameters<typeof inner.clickAndWait>[0], admit: NavigationAdmission) => inner.clickAndWait(target, admit),
  };
  const gate = boundGate(lazy, clock, { fireAt: 1000 }).gate;
  const result = await gate.load(course("http://127.0.0.1/kdcs/i/s/DLVO?SPP=1"), "fire", 1001);
  expect(result).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(gotos).toHaveLength(0);
  // T5 (D-128): keine Buchung ohne Navigation.
  expect(gate.stats).toMatchObject({ loads: 0, inWindow: 0 });
});

test("R3: fristgerecht gestartete Navigation darf später liefern", async () => {
  const clock = new JumpClock(1000, 0);
  const { page, gotos } = countingPage(clock, 5);
  const gate = boundGate(new PlaywrightPageAdapter(page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
  const result = await gate.load(course("http://127.0.0.1/kdcs/i/s/DLVO?SPP=1"), "fire", 1001);
  expect(gotos).toEqual([1000]);
  expect(clock.time).toBeGreaterThan(1001);
  expect(result.ok).toBe(true);
});

/** LB-40d (D-130): Tab mit vorbereiteter CDP-Session; `navigate` antwortet wie Page.navigate. */
type Lifecycle = { frameId: string; loaderId: string; name: string; timestamp: number };
function cdpPage(navigate: (url: string) => Promise<Record<string, unknown>>, options: { autoLoad?: boolean } = {}) {
  const { page, url } = pageWithSubmit();
  const order: string[] = [];
  const sessions: { listeners: Map<string, ((payload: unknown) => void)[]>; detached: boolean; closed: boolean }[] = [];
  let waiters = 0;
  /** Lebenszyklus-Ereignis an die zuletzt angelegte Session (wie Chromium an die eigene Session). */
  const emit = (event: string, payload: unknown) => {
    const last = sessions.at(-1);
    if (event === "close" && last) last.closed = true;
    for (const listener of sessions.at(-1)?.listeners.get(event) ?? []) listener(payload);
  };
  const lifecycle = (loaderId: string, name = "DOMContentLoaded") => emit("Page.lifecycleEvent", { frameId: "f", loaderId, name, timestamp: 0 } satisfies Lifecycle);
  Object.assign(page as object, {
    goto: async () => { order.push("goto"); return null; },
    context: () => ({
      newCDPSession: async () => {
        const session = { listeners: new Map<string, ((payload: unknown) => void)[]>(), detached: false, closed: false };
        sessions.push(session);
        return {
          on: (event: string, listener: (payload: unknown) => void) => {
            session.listeners.set(event, [...(session.listeners.get(event) ?? []), listener]);
          },
          detach: async () => { session.detached = true; },
          send: async (method: string, params: { url: string }) => {
            if (session.closed) throw new Error("Protocol error: Session closed");
            if (method !== "Page.navigate") return {};
            order.push(`send:${method}`);
            const response = await navigate(params.url);
            if (options.autoLoad !== false && typeof response.loaderId === "string") {
              const loaderId = response.loaderId;
              queueMicrotask(() => { if (sessions.at(-1) === session) lifecycle(loaderId); });
            }
            return response;
          },
        };
      },
    }),
    waitForEvent: async (event: string) => { waiters += 1; order.push(`wait:${event}`); return null; },
  });
  const admit: NavigationAdmission = () => {
    order.push("admit");
    queueMicrotask(() => order.push("microtask"));
    return { ok: true, value: { start: () => order.push("start") } };
  };
  return { page, url, order, admit, sessions: () => sessions.length, session: (index: number) => sessions[index], waiters: () => waiters, emit, lifecycle };
}

test("LB-40d: Load über Page.navigate; Zulassung, Buchung und Absenden ohne Unterbrechung, Warter danach, eine Session je Tab", async () => {
  let loader = 0;
  const tab = cdpPage(async () => ({ frameId: "f", loaderId: `l${++loader}` }));
  const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
  for (let round = 0; round < 2; round++) {
    const scanned = await adapter.loadAndScan(tab.url, tab.admit);
    expect(scanned.ok && scanned.value.kind).toBe("GROUPS");
  }
  // Kein Mikrotask (also kein await) zwischen Zulassung und Absenden; kein goto.
  expect(tab.order).toEqual([
    "admit", "start", "send:Page.navigate", "microtask", "wait:domcontentloaded",
    "admit", "start", "send:Page.navigate", "microtask", "wait:domcontentloaded",
  ]);
  expect(tab.sessions()).toBe(1);
});

test.each([
  ["errorText", { frameId: "f", errorText: "net::ERR_CONNECTION_REFUSED" }, "Page.navigate: net::ERR_CONNECTION_REFUSED"],
  ["isDownload", { frameId: "f", isDownload: true }, "Page.navigate: download"],
] as const)("LB-40d: Page.navigate mit %s → io (laut, gebucht), nicht still", async (_name, response, details) => {
  const tab = cdpPage(async () => response);
  const clock = new JumpClock(1000.5);
  const gate = boundGate(new PlaywrightPageAdapter(tab.page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
  expect(await gate.load(course(tab.url), "fire")).toEqual({ ok: false, error: { code: "io", details } });
  expect(gate.stats).toMatchObject({ loads: 1, inWindow: 1 });
});

test("LB-40d (N1 F3): Page.navigate wirft (Tab weg, kein Absturz) → ungeklärter Start, gebucht", async () => {
  const tab = cdpPage(async () => { throw new Error("Target page, context or browser has been closed"); });
  const clock = new JumpClock(1000.5);
  const gate = boundGate(new PlaywrightPageAdapter(tab.page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
  const result = await gate.load(course(tab.url), "fire");
  expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "unclear-start" } });
  expect(gate.stats.loads).toBe(1);
});

test("LB-40d: Zulassung verweigert → kein Page.navigate, keine Buchung", async () => {
  const tab = cdpPage(async () => ({ frameId: "f", loaderId: "l" }));
  const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
  const refused = await adapter.loadAndScan(tab.url, () => ({ ok: false, error: { code: "timeout", details: "late-start" } }));
  expect(refused).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(tab.order).toEqual([]);
  expect(tab.sessions()).toBe(1);
});

test("LB-40d: ohne CDP (Session nicht anlegbar) → page.goto, laut protokolliert", async () => {
  const tab = cdpPage(async () => ({ frameId: "f", loaderId: "l" }));
  Object.assign(tab.page as object, { context: () => ({ newCDPSession: async () => { throw new Error("CDP nur in Chromium"); } }) });
  const events: string[] = [];
  const adapter = new PlaywrightPageAdapter(tab.page, { log: (event) => events.push(event) }, "fake");
  expect((await adapter.loadAndScan(tab.url, tab.admit)).ok).toBe(true);
  expect(tab.order).toEqual(["admit", "start", "goto", "microtask"]);
  expect(events).toEqual(["adapter.cdp-unavailable"]);
});

describe("LB-40d-N1 (GP13)", () => {
  const unclear = { ok: false, error: { code: "invalid-state", details: "unclear-start" } };
  afterEach(() => { vi.useRealTimers(); });

  test("F1: Page.navigate antwortet nie → nach navTimeout ungeklärter Start (gebucht, laut), Session verworfen", async () => {
    vi.useFakeTimers();
    const tab = cdpPage(() => new Promise(() => undefined));
    const events: string[] = [];
    const clock = new JumpClock(1000.5);
    const gate = boundGate(new PlaywrightPageAdapter(tab.page, { log: (event) => events.push(event) }, "fake"), clock, { fireAt: 1000 }).gate;
    let settled: Result<PageSnapshot> | null = null;
    void gate.load(course(tab.url), "fire").then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 - 1);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toEqual(unclear);
    expect(gate.stats).toMatchObject({ loads: 1, inWindow: 1 });
    expect(events).toContain("adapter.navigate-unclear");
    expect(tab.session(0)?.detached).toBe(true);
  });

  test("F1: Antwort kommt, Dokument lädt nie → timeout nach navTimeout (gebucht), kein Hängen", async () => {
    vi.useFakeTimers();
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: "l" }), { autoLoad: false });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(tab.url, tab.admit).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "Page.navigate: domcontentloaded" } });
  });

  test("F2: überlappende Navigation (fremdes DOMContentLoaded zuerst) erfüllt den Warter nicht; gelesen wird erst nach dem eigenen Dokument", async () => {
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: "eigen" }), { autoLoad: false });
    let reads = 0;
    const evaluate = (tab.page as unknown as { evaluate: (script: string) => Promise<unknown> }).evaluate.bind(tab.page);
    Object.assign(tab.page as object, { evaluate: (script: string) => { reads += 1; return evaluate(script); } });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    const pending = adapter.loadAndScan(tab.url, tab.admit);
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    tab.lifecycle("fremd");
    tab.lifecycle("eigen", "load");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reads).toBe(0);
    tab.lifecycle("eigen");
    const scanned = await pending;
    expect(scanned.ok && scanned.value.kind).toBe("GROUPS");
    expect(reads).toBe(1);
  });

  test("F2: Antwort ohne loaderId (Same-Document) → laut io, kein stilles Weiter", async () => {
    const tab = cdpPage(async () => ({ frameId: "f" }));
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    expect(await adapter.loadAndScan(tab.url, tab.admit)).toEqual({ ok: false, error: { code: "io", details: "Page.navigate: same-document" } });
  });

  test("F3: send nach dem Absenden abgelehnt (kein Absturz) → ungeklärter Start, gebucht; nächster Load mit neuer Session", async () => {
    let calls = 0;
    const tab = cdpPage(async () => {
      calls += 1;
      if (calls === 1) throw new Error("Protocol error (Page.navigate): Session closed");
      return { frameId: "f", loaderId: "l2" };
    });
    const clock = new JumpClock(1000.5);
    const gate = boundGate(new PlaywrightPageAdapter(tab.page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
    expect(await gate.load(course(tab.url), "fire")).toEqual(unclear);
    expect(gate.stats.loads).toBe(1);
    expect(tab.sessions()).toBe(1);
    clock.time = 1001;
    expect((await gate.load(course(tab.url), "fire")).ok).toBe(true);
    expect(tab.sessions()).toBe(2);
  });

  test("F3: Session vor dem Versand geschlossen → vor der Zulassung verworfen und neu angelegt; keine Buchung für die tote Session", async () => {
    let loader = 0;
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: `l${++loader}` }));
    const clock = new JumpClock(1000.5);
    const gate = boundGate(new PlaywrightPageAdapter(tab.page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
    expect((await gate.load(course(tab.url), "fire")).ok).toBe(true);
    tab.emit("close", null);
    // Eine geschlossene Session lehnt jeden Befehl ab: an 8cd9bac scheiterte der nächste Load daran (gebucht, io).
    const navigateOnOld = tab.session(0);
    clock.time = 1001;
    expect((await gate.load(course(tab.url), "fire")).ok).toBe(true);
    expect(tab.sessions()).toBe(2);
    expect(navigateOnOld?.detached).toBe(true);
    expect(gate.stats.loads).toBe(2);
  });

  test("F3: Absturz nach dem Absenden bleibt crashed (Ersatz-Tab über das Gate)", async () => {
    const tab = cdpPage(async () => { throw new Error("Target crashed"); });
    let crash: (() => void) | undefined;
    const on = (tab.page as unknown as { on: (event: string, handler: () => void) => void }).on;
    Object.assign(tab.page as object, { on: (event: string, handler: () => void) => { if (event === "crash") crash = handler; on(event, handler); } });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    const admit: NavigationAdmission = () => ({ ok: true, value: { start: () => crash?.() } });
    expect(await adapter.loadAndScan(tab.url, admit)).toMatchObject({ ok: false, error: { code: "crashed" } });
  });
});

describe("LB-40d-N3 (GP14 R1–R3)", () => {
  const unclear = { ok: false, error: { code: "invalid-state", details: "unclear-start" } };
  afterEach(() => { vi.useRealTimers(); });
  /** Interne Warter des Adapters (nur für den Nachweis „keine offene Promise“). */
  const openWaiters = (adapter: PlaywrightPageAdapter) => (adapter as unknown as { documentWaiters: Map<string, unknown> }).documentWaiters.size;

  test("R1: Dokument lädt nie → nach navTimeout kein offener Warter, Session verworfen, nächster Load mit neuer Session", async () => {
    vi.useFakeTimers();
    let loader = 0;
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: `l${++loader}` }), { autoLoad: false });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    const first = adapter.loadAndScan(tab.url, tab.admit);
    await vi.advanceTimersByTimeAsync(10);
    expect(openWaiters(adapter)).toBe(1);
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000);
    expect(await first).toEqual({ ok: false, error: { code: "timeout", details: "Page.navigate: domcontentloaded" } });
    expect(openWaiters(adapter)).toBe(0);
    expect(tab.session(0)?.detached).toBe(true);
    vi.useRealTimers();
    const second = adapter.loadAndScan(tab.url, tab.admit);
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    tab.lifecycle("l2");
    expect((await second).ok).toBe(true);
    expect(tab.sessions()).toBe(2);
  });

  test("R1: Verwerfen der Session beendet offene Warter mit Fehler (keine hängende Promise)", async () => {
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: "l" }), { autoLoad: false });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    const pending = adapter.loadAndScan(tab.url, tab.admit);
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    expect(openWaiters(adapter)).toBe(1);
    (adapter as unknown as { dropSession(): void }).dropSession();
    expect(openWaiters(adapter)).toBe(0);
    // Der Load endet sofort (Warter abgelehnt) statt erst nach navTimeout.
    const result = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve("hängt"), 200))]);
    expect(result).not.toBe("hängt");
    expect(result).toMatchObject({ ok: false });
  });

  test("R1: newCDPSession läuft aus, Session kommt später → sofort abgebaut; Aktivierung läuft aus → angelegte Session abgebaut", async () => {
    vi.useFakeTimers();
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: "l" }));
    let late: (() => void) | undefined;
    const lateSession = { detached: false };
    Object.assign(tab.page as object, {
      context: () => ({
        newCDPSession: () => new Promise((resolve) => {
          late = () => resolve({ on: () => undefined, send: async () => ({}), detach: async () => { lateSession.detached = true; } });
        }),
      }),
    });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    const loaded = adapter.loadAndScan(tab.url, tab.admit);
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect((await loaded).ok).toBe(true); // ohne CDP über goto
    late?.();
    await vi.advanceTimersByTimeAsync(1);
    expect(lateSession.detached).toBe(true);

    const hanging = { detached: false };
    const tab2 = cdpPage(async () => ({ frameId: "f", loaderId: "l" }));
    Object.assign(tab2.page as object, {
      context: () => ({
        newCDPSession: async () => ({ on: () => undefined, send: () => new Promise(() => undefined), detach: async () => { hanging.detached = true; } }),
      }),
    });
    const adapter2 = new PlaywrightPageAdapter(tab2.page, undefined, "fake");
    const loaded2 = adapter2.loadAndScan(tab2.url, tab2.admit);
    await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
    expect((await loaded2).ok).toBe(true);
    expect(hanging.detached).toBe(true);
  });

  test("R2: werfender Adapter-Logger → ungeklärter Start bleibt Halt (nicht io), Session verworfen, Feuer-Schleife lädt nicht erneut", async () => {
    let sends = 0;
    const tab = cdpPage(async () => { sends += 1; throw new Error("Protocol error (Page.navigate): Session closed"); });
    const logger = { log: () => { throw new Error("Logger kaputt"); } };
    const clock = new JumpClock(1000);
    const gate = boundGate(new PlaywrightPageAdapter(tab.page, logger, "fake"), clock, { fireAt: 1000 }).gate;
    const report = await runFireLoop({ target: course(tab.url), groups: ["9001"], fireAt: 1000, waitlist: "none" }, gate, clock);
    expect(report.result).toEqual({ kind: "UNCLEAR_START" });
    expect(sends).toBe(1);
    expect(gate.stats.loads).toBe(1);
    expect(tab.session(0)?.detached).toBe(true);
  });

  test("R2: werfender Logger direkt am Adapter → unclear-start statt io", async () => {
    const tab = cdpPage(async () => { throw new Error("Protocol error (Page.navigate): Session closed"); });
    const adapter = new PlaywrightPageAdapter(tab.page, { log: () => { throw new Error("Logger kaputt"); } }, "fake");
    expect(await adapter.loadAndScan(tab.url, tab.admit)).toEqual(unclear);
  });

  test.each([
    ["vor dem Lesen (nach DOMContentLoaded)", "before"],
    ["während des Lesens", "during"],
  ] as const)("R3: zweite Hauptframe-Navigation %s → kein Snapshot aus fremdem Dokument, ungeklärter Start", async (_name, when) => {
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: "eigen" }), { autoLoad: false });
    let reads = 0;
    const evaluate = (tab.page as unknown as { evaluate: (script: string) => Promise<unknown> }).evaluate.bind(tab.page);
    Object.assign(tab.page as object, {
      evaluate: (script: string) => {
        reads += 1;
        if (when === "during") tab.emit("Page.frameNavigated", { frame: { id: "f", loaderId: "zweit", url: "x" } });
        return evaluate(script);
      },
    });
    const events: string[] = [];
    const adapter = new PlaywrightPageAdapter(tab.page, { log: (event) => events.push(event) }, "fake");
    const pending = adapter.loadAndScan(tab.url, tab.admit);
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    tab.lifecycle("eigen");
    if (when === "before") tab.lifecycle("zweit", "init");
    expect(await pending).toEqual(unclear);
    expect(reads).toBe(when === "before" ? 0 : 1);
    expect(events).toContain("adapter.navigate-unclear");
  });

  test("R3: eigener Loader bleibt aktiv (frameNavigated des eigenen Dokuments) → Snapshot wie bisher", async () => {
    const tab = cdpPage(async () => ({ frameId: "f", loaderId: "eigen" }), { autoLoad: false });
    const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
    const pending = adapter.loadAndScan(tab.url, tab.admit);
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    tab.emit("Page.frameNavigated", { frame: { id: "f", loaderId: "eigen", url: tab.url } });
    tab.emit("Page.frameNavigated", { frame: { id: "kind", parentId: "f", loaderId: "iframe", url: "y" } });
    tab.lifecycle("eigen");
    const scanned = await pending;
    expect(scanned.ok && scanned.value.kind).toBe("GROUPS");
  });
});
