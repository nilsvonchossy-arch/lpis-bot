import type { Page } from "@playwright/test";
import { expect, test } from "vitest";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { runFireLoop } from "../../src/core/engine/fire-loop.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";
import { JumpClock } from "../gemeinsam/jump-clock.js";
import type { NavigationAdmission } from "../../src/core/ports.js";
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
function cdpPage(navigate: (url: string) => Promise<Record<string, unknown>>) {
  const { page, url } = pageWithSubmit();
  const order: string[] = [];
  let sessions = 0;
  let waiters = 0;
  Object.assign(page as object, {
    goto: async () => { order.push("goto"); return null; },
    context: () => ({
      newCDPSession: async () => {
        sessions += 1;
        return { send: (method: string, params: { url: string }) => { order.push(`send:${method}`); return navigate(params.url); } };
      },
    }),
    waitForEvent: async (event: string) => { waiters += 1; order.push(`wait:${event}`); return null; },
  });
  const admit: NavigationAdmission = () => {
    order.push("admit");
    queueMicrotask(() => order.push("microtask"));
    return { ok: true, value: { start: () => order.push("start") } };
  };
  return { page, url, order, admit, sessions: () => sessions, waiters: () => waiters };
}

test("LB-40d: Load über Page.navigate; Zulassung, Buchung und Absenden ohne Unterbrechung, Warter danach, eine Session je Tab", async () => {
  const tab = cdpPage(async () => ({ frameId: "f", loaderId: "l" }));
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

test("LB-40d: Page.navigate wirft (Tab weg) → io, gebucht", async () => {
  const tab = cdpPage(async () => { throw new Error("Target page, context or browser has been closed"); });
  const clock = new JumpClock(1000.5);
  const gate = boundGate(new PlaywrightPageAdapter(tab.page, undefined, "fake"), clock, { fireAt: 1000 }).gate;
  const result = await gate.load(course(tab.url), "fire");
  expect(result.ok ? null : result.error.code).toBe("io");
  expect(gate.stats.loads).toBe(1);
});

test("LB-40d: Zulassung verweigert → kein Page.navigate, keine Buchung", async () => {
  const tab = cdpPage(async () => ({ frameId: "f" }));
  const adapter = new PlaywrightPageAdapter(tab.page, undefined, "fake");
  const refused = await adapter.loadAndScan(tab.url, () => ({ ok: false, error: { code: "timeout", details: "late-start" } }));
  expect(refused).toEqual({ ok: false, error: { code: "timeout", details: "late-start" } });
  expect(tab.order).toEqual([]);
  expect(tab.sessions()).toBe(1);
});

test("LB-40d: ohne CDP (Session nicht anlegbar) → page.goto, laut protokolliert", async () => {
  const tab = cdpPage(async () => ({ frameId: "f" }));
  Object.assign(tab.page as object, { context: () => ({ newCDPSession: async () => { throw new Error("CDP nur in Chromium"); } }) });
  const events: string[] = [];
  const adapter = new PlaywrightPageAdapter(tab.page, { log: (event) => events.push(event) }, "fake");
  expect((await adapter.loadAndScan(tab.url, tab.admit)).ok).toBe(true);
  expect(tab.order).toEqual(["admit", "start", "goto", "microtask"]);
  expect(events).toEqual(["adapter.cdp-unavailable"]);
});
