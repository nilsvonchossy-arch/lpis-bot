import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { classifyLoadAbort, Operation, OperationAborted } from "../../src/adapters/cdp-operation.js";
import { describeError } from "../../src/core/engine/describe-error.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { NavigationAdmission, Result } from "../../src/core/ports.js";
import { courseUrl as url, FakeCdp, fakeTabs } from "../gemeinsam/fake-cdp.js";

/**
 * OR-40d §3 (LB-40e): Fehlerinjektion über einen Fake-Transport, Invarianten (a)–(f) und Eigenschaftstest mit festem
 * Seed. Budget im Test 1 000 ms; Zeit über Fake-Timer.
 */
const BUDGET = 1000;
afterEach(() => { vi.useRealTimers(); });

describe("Operation", () => {
  test("ein finally: Entsorgung in umgekehrter Reihenfolge, jede einzeln abgesichert; danach 0 offene Ressourcen", async () => {
    const order: string[] = [];
    const op = new Operation(BUDGET);
    await op.run(async () => {
      op.defer(() => order.push("a"));
      op.defer(() => { order.push("b"); throw new Error("kaputt"); });
      op.defer(() => order.push("c"));
    });
    expect(order).toEqual(["c", "b", "a"]);
    expect(op.openResources()).toBe(0);
    op.defer(() => order.push("spät"));
    expect(order.at(-1)).toBe("spät");
  });

  test("race endet mit dem Budget; späte Ablehnung bleibt beobachtet; guard ignoriert späte Ereignisse", async () => {
    vi.useFakeTimers();
    const op = new Operation(BUDGET);
    let late: ((error: Error) => void) | undefined;
    let fired = 0;
    const handler = op.guard(() => { fired += 1; });
    const pending = op.run(() => op.race(new Promise((_resolve, reject) => { late = reject; })));
    const outcome = pending.then(() => "ok", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(BUDGET);
    const error = await outcome;
    expect(error).toBeInstanceOf(OperationAborted);
    expect((error as OperationAborted).cause).toBe("budget");
    late?.(new Error("spät"));
    handler();
    expect(fired).toBe(0);
    expect(op.openResources()).toBe(0);
    await expect(op.race(Promise.resolve(1))).rejects.toBeInstanceOf(OperationAborted);
  });

  test("describeError (statt describeFailure, nach LB-40e-MERGE) ist ausnahmefrei", () => {
    expect(describeError(new Error("x"))).toBe("x");
    expect(describeError({ toString() { throw new Error("nein"); } })).toBe("unbeschreibbarer Fehler");
    expect(readFileSync("src/adapters/cdp-operation.ts", "utf8")).not.toContain("describeFailure");
  });

  test("Einstufungstabelle (OR-40d §1.2)", () => {
    expect(classifyLoadAbort("before-admit", "budget")).toEqual({ kind: "not-started" });
    expect(classifyLoadAbort("sent", "budget")).toEqual({ kind: "unclear-start" });
    expect(classifyLoadAbort("sent", "rejected")).toEqual({ kind: "unclear-start" });
    expect(classifyLoadAbort("sent", "crashed")).toEqual({ kind: "crashed" });
    expect(classifyLoadAbort("answered", "budget")).toEqual({ kind: "timeout", details: "domcontentloaded" });
    expect(classifyLoadAbort("loaded", "budget")).toEqual({ kind: "timeout", details: "scan" });
    expect(classifyLoadAbort("bound", "budget")).toEqual({ kind: "timeout", details: "scan" });
    expect(classifyLoadAbort("bound", "document-changed")).toEqual({ kind: "io", details: "document-changed" });
    expect(classifyLoadAbort("loaded", "closed")).toEqual({ kind: "io", details: "closed" });
  });

  test("Statik: kein ungeschütztes await auf Transport oder Seite im Adapter", () => {
    for (const file of ["src/adapters/cdp-operation.ts", "src/adapters/playwright-page-adapter.ts"]) {
      const source = readFileSync(file, "utf8");
      const unguarded = source.split("\n").filter((line) => /await\s+(this\.)?(transport|page|old|session)\b|await\s+[\w.]*\.send\(/.test(line));
      expect(unguarded, file).toEqual([]);
    }
  });

  test("Statik (PR-32 A-G1): jedes await in cdp-operation.ts ist `await op.race(…)`, Ausnahme nur Operation.run", () => {
    const code = readFileSync("src/adapters/cdp-operation.ts", "utf8").split("\n")
      .map((line, index) => ({ line: line.replace(/\/\/.*$/, ""), index: index + 1 }))
      .filter(({ line }) => !/^\s*(\*|\/\*\*?)/.test(line));
    const awaits = code.filter(({ line }) => /\bawait\b/.test(line));
    const unguarded = awaits.filter(({ line }) => !/\bawait op\.race\(/.test(line) && !/^\s*return await body\(this\);$/.test(line));
    expect(unguarded.map(({ index, line }) => `${index}: ${line.trim()}`)).toEqual([]);
    expect(awaits.filter(({ line }) => /return await body\(this\)/.test(line))).toHaveLength(1);
    expect(awaits.length).toBeGreaterThan(5);
  });
});

/** Ein Lauf: Adapter mit Fake-Tabs, Ergebnis, Buchungen, Zeit bis zum Ende (Fake-Timer). */
interface Run {
  readonly result: Result<PageSnapshot>;
  readonly elapsed: number;
  readonly booked: number;
  readonly asked: number;
  readonly adapter: PlaywrightPageAdapter;
  readonly tabs: ReturnType<typeof fakeTabs>["tabs"];
}

async function runLoad(setup: (fake: FakeCdp, index: number) => void, logger = { log: () => undefined as unknown }, during?: (fake: FakeCdp) => void): Promise<Run> {
  const tabs = fakeTabs(setup);
  const adapter = new PlaywrightPageAdapter(tabs.first, logger as never, "fake", { ...tabs.options, budgetMs: BUDGET });
  let booked = 0;
  let asked = 0;
  const admit: NavigationAdmission = () => { asked += 1; return { ok: true, value: { start: () => { booked += 1; } } }; };
  const start = Date.now();
  let settled: Result<PageSnapshot> | null = null;
  let end = 0;
  void adapter.loadAndScan(url, admit).then((result) => { settled = result; end = Date.now(); });
  for (let step = 0; step < 40 && settled === null; step++) {
    if (step === 1) during?.(tabs.tabs[0]!.fake);
    await vi.advanceTimersByTimeAsync(50);
  }
  if (settled === null) throw new Error("Vorgang endet nicht");
  return { result: settled, elapsed: end - start, booked, asked, adapter, tabs: tabs.tabs };
}

/** Invarianten (a), (b), (d), (e), (f) für einen Lauf; danach ein zweiter Aufruf. */
async function checkInvariants(run: Run): Promise<void> {
  // (a) Ende spätestens bei Budget + 50 ms.
  expect(run.elapsed).toBeLessThanOrEqual(BUDGET + 50);
  // (b) keine offenen Ressourcen im Vorgang, keine angemeldeten Tab-Handler über den Vorgang hinaus.
  expect(run.adapter.lastOperation?.openResources()).toBe(0);
  const first = run.tabs[0]!.fake;
  const navigated = first.calls.filter((call) => call === "Page.navigate").length;
  // (f) Buchung genau dann, wenn Page.navigate gesendet wurde.
  expect(run.booked).toBe(navigated);
  if (run.adapter.state.poisoned) {
    // (d)/(e) Nächster Aufruf ersetzt erst den Tab; auf dem alten kein weiteres Page.navigate.
    vi.useRealTimers();
    const tabsBefore = run.tabs.length;
    await run.adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => undefined } }));
    expect(run.tabs.length).toBe(tabsBefore + 1);
    expect(first.calls.filter((call) => call === "Page.navigate").length).toBe(navigated);
    expect(first.closeCalls).toBe(1);
    expect(first.listenerCount).toBe(0);
  }
}

const hang = () => new Promise(() => undefined);
const reject = (message: string) => () => Promise.reject(new Error(message));
const io = (details: string): Result<PageSnapshot> => ({ ok: false, error: { code: "io", details } });
const timeout = (details: string): Result<PageSnapshot> => ({ ok: false, error: { code: "timeout", details } });
const unclear: Result<PageSnapshot> = { ok: false, error: { code: "invalid-state", details: "unclear-start" } };

/** Fehlerinjektion (OR-40d §3.1): Fall, Aufbau, erwartete Einstufung (c), Tab danach vergiftet. */
const faults: readonly [string, (fake: FakeCdp, index: number) => void, Result<PageSnapshot>, boolean, ((fake: FakeCdp) => void)?][] = [
  ["Aktivieren lehnt ab", (fake, i) => { if (i === 0) fake.behave["Page.enable"] = reject("enable"); }, timeout("not-started"), false],
  ["Aktivieren hängt", (fake, i) => { if (i === 0) fake.behave["Page.getFrameTree"] = hang; }, timeout("not-started"), false],
  ["Session schließt während der Aktivierung (GP14/GP16 R2)", (fake, i) => {
    if (i === 0) fake.behave["Page.getFrameTree"] = (params, self) => { self.emit("Inspector.detached", {}); return self.standard("Page.getFrameTree", params); };
  }, timeout("not-started"), false],
  ["Absturz während der Aktivierung", (fake, i) => {
    if (i === 0) fake.behave["Page.getFrameTree"] = (params, self) => { self.emit("Inspector.targetCrashed", {}); return self.standard("Page.getFrameTree", params); };
  }, { ok: false, error: { code: "crashed" } }, false],
  ["send lehnt ab", (fake, i) => { if (i === 0) fake.behave["Page.navigate"] = reject("Session closed"); }, unclear, true],
  ["send hängt", (fake, i) => { if (i === 0) fake.behave["Page.navigate"] = hang; }, unclear, true],
  ["errorText", (fake) => { fake.behave["Page.navigate"] = () => ({ frameId: "f", errorText: "net::ERR_FAILED" }); }, io("Page.navigate: net::ERR_FAILED"), false],
  ["Ladeereignis kommt nie", (fake, i) => { if (i === 0) fake.autoLoad = false; }, timeout("domcontentloaded"), true],
  ["nur fremder loaderId lädt", (fake, i) => {
    if (i === 0) {
      fake.autoLoad = false;
      fake.behave["Page.navigate"] = (params, self) => { const result = self.standard("Page.navigate", params); queueMicrotask(() => self.loaded("fremd")); return result; };
    }
  }, timeout("domcontentloaded"), true],
  ["Session schließt vor dem Ladeereignis (R1)", (fake, i) => {
    if (i === 0) {
      fake.autoLoad = false;
      fake.behave["Page.navigate"] = (params, self) => { const result = self.standard("Page.navigate", params); setTimeout(() => self.emit("Inspector.detached", {}), 10); return result; };
    }
  }, io("closed"), true],
  ["fremdes Dokument übernimmt vor dem eigenen Ladeereignis", (fake, i) => {
    if (i === 0) {
      fake.autoLoad = false;
      fake.behave["Page.navigate"] = (params, self) => { const result = self.standard("Page.navigate", params); setTimeout(() => { self.commit(url); self.loaded(); }, 10); return result; };
    }
  }, io("document-changed"), false],
  ["Absturz nach dem Absenden", (fake, i) => {
    if (i === 0) fake.behave["Page.navigate"] = (_params, self) => { self.emit("Inspector.targetCrashed", {}); return hang(); };
  }, { ok: false, error: { code: "crashed" } }, true],
  ["isolierte Welt lehnt ab", (fake, i) => { if (i === 0) fake.behave["Page.createIsolatedWorld"] = reject("world"); }, timeout("scan"), true],
  ["isolierte Welt hängt", (fake, i) => { if (i === 0) fake.behave["Page.createIsolatedWorld"] = hang; }, timeout("scan"), true],
  ["Kontext beim Lesen zerstört (R3)", (fake, i) => {
    if (i === 0) {
      fake.behave["Runtime.evaluate"] = (_params, self) => {
        for (const id of [...self.worlds.keys()]) self.emit("Runtime.executionContextDestroyed", { executionContextId: id });
        return hang();
      };
    }
  }, io("document-changed"), false],
  ["anderer Loader beim Lesen (R3)", (fake, i) => {
    if (i === 0) fake.behave["Runtime.evaluate"] = (params, self) => { self.commit(url); return self.evaluate(params); };
  }, io("document-changed"), false],
  ["Lesen hängt (G1)", (fake, i) => { if (i === 0) fake.behave["Runtime.evaluate"] = hang; }, timeout("scan"), true],
  ["Lesen wirft Skriptfehler", (fake, i) => {
    if (i === 0) fake.behave["Runtime.evaluate"] = () => ({ exceptionDetails: { text: "Uncaught" } });
  }, timeout("scan"), true],
  ["close/detach hängt nach Abbruch", (fake, i) => {
    if (i === 0) {
      fake.behave["Page.navigate"] = hang;
      fake.behave.close = hang;
    }
  }, unclear, true],
];

describe("Fehlerinjektion (OR-40d §3.1) mit Invarianten (a)–(f)", () => {
  test.each(faults)("%s", async (_name, setup, expected, poisoned, during) => {
    vi.useFakeTimers();
    const run = await runLoad(setup, undefined, during);
    expect(run.result).toEqual(expected);
    expect(run.adapter.state.poisoned).toBe(poisoned);
    // Vor dem Absenden: nicht gefragt, nichts gebucht, kein Page.navigate.
    if (!expected.ok && (expected.error.details === "not-started" || run.tabs[0]!.fake.calls.every((call) => call !== "Page.navigate"))) {
      expect([run.asked, run.booked]).toEqual([0, 0]);
    }
    await checkInvariants(run);
  });

  test.each(faults)("%s mit werfendem Logger: gleiche Einstufung", async (_name, setup, expected) => {
    vi.useFakeTimers();
    const run = await runLoad(setup, { log: () => { throw new Error("Logger kaputt"); } });
    expect(run.result).toEqual(expected);
    await checkInvariants(run);
  });

  test("Ersatz-Tab hängt → not-started nach dem Budget, nichts gebucht; nächster Versuch ersetzt erneut", async () => {
    vi.useFakeTimers();
    const tabs = fakeTabs((fake, i) => { if (i === 0) fake.behave["Page.navigate"] = reject("weg"); });
    let replaceCalls = 0;
    const adapter = new PlaywrightPageAdapter(tabs.first, undefined, "fake", {
      ...tabs.options,
      budgetMs: BUDGET,
      replaceTab: async (old) => { replaceCalls += 1; return replaceCalls === 1 ? hang() as never : (void old, tabs.options.replaceTab()); },
    });
    expect(await adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => undefined } }))).toEqual(unclear);
    let booked = 0;
    let settled: Result<PageSnapshot> | null = null;
    void adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { booked += 1; } } })).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(BUDGET + 1);
    expect(settled).toEqual(timeout("not-started"));
    expect(booked).toBe(0);
    expect(adapter.state.poisoned).toBe(true);
    vi.useRealTimers();
    expect((await adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => undefined } }))).ok).toBe(true);
    expect(replaceCalls).toBe(2);
  });
});

/** Deterministischer Zufall (mulberry32), fester Seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const METHODS = ["Page.enable", "Page.getFrameTree", "Page.navigate", "Page.createIsolatedWorld", "Runtime.evaluate"] as const;
const EVENTS = ["none", "detached", "crashed", "commit", "context-destroyed", "foreign-load"] as const;

describe("Eigenschaftstest (OR-40d §3.3)", () => {
  test("500 Läufe mit festem Seed: Ende im Budget, nichts offen, Buchung genau ab dem Absenden, Einstufung nach Phase", async () => {
    vi.useFakeTimers();
    const next = random(0x40e);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    const seen = new Set<string>();
    for (let index = 0; index < 500; index++) {
      const faultsHere = new Map<string, "ok" | "reject" | "hang">();
      for (const method of METHODS) faultsHere.set(method, next() < 0.7 ? "ok" : pick(["reject", "hang"] as const));
      const event = pick(EVENTS);
      const eventAt = pick(METHODS);
      const autoLoad = next() < 0.85;
      const throwingLogger = next() < 0.2;
      vi.useFakeTimers();
      const run = await runLoad((fake, tab) => {
        if (tab !== 0) return;
        fake.autoLoad = autoLoad;
        for (const method of METHODS) {
          const mode = faultsHere.get(method);
          fake.behave[method] = (params, self) => {
            if (method === eventAt) inject(self, event);
            if (mode === "reject") return Promise.reject(new Error(`${method} abgelehnt`));
            if (mode === "hang") return hang();
            return self.standard(method, params);
          };
        }
      }, throwingLogger ? { log: () => { throw new Error("Logger"); } } : undefined);
      const navigated = run.tabs[0]!.fake.calls.includes("Page.navigate");
      const error = run.result.ok ? null : run.result.error;
      seen.add(error ? `${error.code}/${error.details ?? ""}` : "ok");
      // (c) Einstufung nach Phase: ohne Absenden nur not-started oder Absturz, nie gebucht; mit Absenden gebucht.
      if (!navigated) {
        expect(run.booked).toBe(0);
        expect(error === null ? "ok" : `${error.code}/${error.details ?? ""}`).toMatch(/^(timeout\/not-started|crashed\/)$/);
      } else {
        expect(run.booked).toBe(1);
        expect(error?.details).not.toBe("not-started");
        if (run.result.ok) {
          // Ein Snapshot stammt nur aus dem Dokument, das Page.navigate bestätigt hat.
          expect(run.tabs[0]!.fake.loaderId).toMatch(/^l\d+$/);
        }
      }
      await checkInvariants(run);
    }
    // Die Läufe decken die Tabelle breit ab.
    for (const expected of ["ok", "timeout/not-started", "invalid-state/unclear-start", "timeout/domcontentloaded", "timeout/scan", "io/document-changed", "crashed/"]) {
      expect([...seen]).toContain(expected);
    }
  }, 60_000);
});

function inject(fake: FakeCdp, event: (typeof EVENTS)[number]): void {
  switch (event) {
    case "none":
      return;
    case "detached":
      fake.emit("Inspector.detached", {});
      return;
    case "crashed":
      fake.emit("Inspector.targetCrashed", {});
      return;
    case "commit":
      fake.commit(url);
      fake.loaded();
      return;
    case "context-destroyed":
      for (const id of [...fake.worlds.keys()]) {
        fake.worlds.delete(id);
        fake.emit("Runtime.executionContextDestroyed", { executionContextId: id });
      }
      return;
    case "foreign-load":
      fake.loaded("fremd");
      return;
  }
}
