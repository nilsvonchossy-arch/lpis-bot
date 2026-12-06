/**
 * LB-HOST1-N7 (OR-HOST-D, D-307): INTERACTIVE_REQUIRED ist ein Grund, keine Sperre. Abnahme K3–K7 am Manager und am
 * Host; K1/K2 (Erneuerung `kept` und Sperre, danach Beleg in FIRING) stehen in d098-erneuerung.test.ts.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { deadlineAt, type Result, type SessionPort, type SessionStatus } from "../../src/core/ports.js";
import type { AppEvent } from "../../src/shared/app-bridge.js";
import { validateEvent } from "../../src/shared/ipc-contract.js";
import { FakeClock } from "../gemeinsam/fake-clock.js";

const site = "https://lpis.fake.test";
const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const settled = async <T>(pending: Promise<T>) => Promise.race([pending, new Promise<"offen">((resolve) => setImmediate(() => resolve("offen")))]);
const flush = async () => { for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve)); };
const interactive: Result<SessionStatus> = { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } };
const loggedIn = (index: number): Result<SessionStatus> => ({ ok: true, value: { kind: "LOGGED_IN", baseUrl: `${site}/kdcs/i/s${index}/`, since: 1000 } });
const far = () => deadlineAt(10_000, "fire-deadline");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Manager, dessen Port-Aufrufe der Test einzeln beantwortet. */
function env() {
  const clock = { now: () => 1000 };
  const calls: { resolve: (result: Result<SessionStatus>) => void; reason: unknown }[] = [];
  const events: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const port: SessionPort = {
    check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
    silentLogin: () => new Promise((resolve) => { calls.push({ resolve, reason: events.filter((entry) => entry.event === "session.login-start").at(-1)?.fields?.reason }); }),
  };
  const manager = new SessionManager(port, undefined, { log: (event, fields) => void events.push({ event, fields }) });
  const names = () => events.map((entry) => entry.event);
  /** Initial-Login endet mit INTERACTIVE_REQUIRED (Auftrag job-1 laut beendet, D-306). */
  const toInteractive = async () => {
    const first = manager.ensure("job-1", far(), clock, { reason: "initial" });
    await flush();
    calls[0]!.resolve(interactive);
    expect(await settled(first)).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    expect(manager.loggedOutCause).toBe("interactive-required");
  };
  return { clock, calls, events, names, manager, toInteractive };
}

describe("OR-HOST-D F2 K3–K7 (D-307, LB-HOST1-N7)", () => {
  test("K3: nach INTERACTIVE_REQUIRED meldet session.openLogin Erfolg → genau ein zugelassener stiller Versuch, bei Erfolg neue Epoche", async () => {
    const e = env();
    await e.toInteractive();
    // Ohne Auslöser: kein Versuch (Grund bleibt).
    expect(await settled(e.manager.ensure("job-x", far(), e.clock, { reason: "planned" }))).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(e.calls).toHaveLength(1);
    const epoch = e.manager.epoch;
    e.manager.appLoginReturned(e.clock);
    await flush();
    expect(e.calls).toHaveLength(2);
    // Zugelassen: planmäßiger Grund mit Lease (Schutzfenster wie bisher, D-274).
    const start = e.events.filter((entry) => entry.event === "session.login-start").at(-1)!.fields!;
    expect(start.reason).toBe("planned");
    expect(start.lease).not.toBeNull();
    expect(e.names()).toContain("session.interactive-retry");
    e.calls[1]!.resolve(loggedIn(2));
    await flush();
    expect(e.manager.current.phase).toBe("LOGGED_IN");
    expect(e.manager.current.baseUrl).toBe(`${site}/kdcs/i/s2/`);
    expect(e.manager.epoch).toBe(epoch + 1);
    expect(e.manager.loggedOutCause).toBeNull();
    // Der alte Auftrag bleibt beendet; ein neuer Einstieg bekommt die neue Session ohne weiteren Login.
    expect(await settled(e.manager.ensure("job-3", far(), e.clock, { reason: "planned" }))).toEqual({ ok: true, value: `${site}/kdcs/i/s2/` });
    expect(e.calls).toHaveLength(2);
  });

  test("K4: nach INTERACTIVE_REQUIRED startet ein neuer Auftrag → genau ein zugelassener stiller Versuch; bei Erfolg läuft er normal", async () => {
    const e = env();
    await e.toInteractive();
    const second = e.manager.ensure("job-2", far(), e.clock, { reason: "initial" });
    await flush();
    expect(e.calls).toHaveLength(2);
    expect(e.events.filter((entry) => entry.event === "session.login-start").at(-1)!.fields!.lease).not.toBeNull();
    e.calls[1]!.resolve(loggedIn(2));
    expect(await settled(second)).toEqual({ ok: true, value: `${site}/kdcs/i/s2/` });
    expect(e.calls).toHaveLength(2);
  });

  test("K5: Versuch aus K3/K4 liefert erneut INTERACTIVE_REQUIRED → auslösender Auftrag laut beendet, Grund bleibt, kein zweiter Versuch ohne neuen Auslöser", async () => {
    const e = env();
    await e.toInteractive();
    // K4-Weg
    const second = e.manager.ensure("job-2", far(), e.clock, { reason: "initial" });
    await flush();
    e.calls[1]!.resolve(interactive);
    expect(await settled(second)).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(e.manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    expect(e.manager.loggedOutCause).toBe("interactive-required");
    // Ohne neuen Auslöser: Einstiege (Erholung, Neuauflösung, planmäßig) starten nichts.
    for (const request of [{ reason: "planned" } as const, undefined]) {
      expect(await settled(e.manager.ensure("job-2", far(), e.clock, request))).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    }
    await vi.advanceTimersByTimeAsync(100_000);
    expect(e.calls).toHaveLength(2);
    // K3-Weg: App-Anmeldung zurück → wieder genau ein Versuch; erneut INTERACTIVE_REQUIRED → Grund bleibt.
    e.manager.appLoginReturned(e.clock);
    await flush();
    expect(e.calls).toHaveLength(3);
    e.calls[2]!.resolve(interactive);
    await flush();
    expect(e.manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    expect(await settled(e.manager.ensure("job-4", far(), e.clock, { reason: "planned" }))).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(e.calls).toHaveLength(3);
  });

  test("K5 (Zulassung): ohne freie Lease (fremdes Schutzfenster) kein Versuch, Grund bleibt, der Auslöser ist nicht verbraucht", async () => {
    const e = env();
    await e.toInteractive();
    e.manager.enterProtection("job-9", 1010);
    const second = e.manager.ensure("job-2", far(), e.clock, { reason: "initial" });
    expect(await settled(second)).toEqual({ ok: false, error: { code: "unavailable", details: "login-deferred" } });
    expect(e.calls).toHaveLength(1);
    expect(e.manager.current.phase).toBe("INTERACTIVE_REQUIRED");
    expect(await settled(e.manager.ensure("job-3", far(), e.clock, { reason: "planned" }))).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    expect(e.calls).toHaveLength(1);
  });

  test("K6: App-Knopf zweimal (und ein neuer Auftrag) während eines laufenden Versuchs → ein Port, ein Versuch", async () => {
    const e = env();
    await e.toInteractive();
    e.manager.appLoginReturned(e.clock);
    await flush();
    e.manager.appLoginReturned(e.clock);
    const joined = e.manager.ensure("job-5", far(), e.clock, { reason: "initial" });
    await flush();
    expect(e.calls).toHaveLength(2);
    expect(e.names()).toContain("session.app-login-ignored");
    e.calls[1]!.resolve(loggedIn(2));
    expect(await settled(joined)).toEqual({ ok: true, value: `${site}/kdcs/i/s2/` });
    expect(e.calls).toHaveLength(2);
  });

  test("K7 (statisch): keine Abfrage, die bei Grund interactive-required jeden Einstieg pauschal abweist", () => {
    const manager = source("src/core/engine/session-manager.ts").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const ensure = manager.slice(manager.indexOf("  ensure("), manager.indexOf("\n  }\n", manager.indexOf("  ensure(")));
    // Jede Abfrage auf die Phase INTERACTIVE_REQUIRED mit Abweisung hängt am fehlenden Auslöser.
    const checks = [...ensure.matchAll(/phase === "INTERACTIVE_REQUIRED"[^\n{]*\{/g)].map((match) => match[0]);
    expect(checks.length).toBeGreaterThanOrEqual(1);
    for (const check of checks) {
      const block = ensure.slice(ensure.indexOf(check), ensure.indexOf("}", ensure.indexOf(check)));
      if (/return/.test(block)) expect(check).toMatch(/trigger === null/);
    }
    // Auch Getter/Abfragen außerhalb von ensure weisen nicht pauschal ab (kein `cause === "interactive-required"` → return).
    expect(manager).not.toMatch(/cause === "interactive-required"\)\s*return/);
    // Der Host meldet nur die erfolgreiche Rückkehr als Auslöser.
    const host = source("src/host/engine-host.ts");
    expect(host).toMatch(/\(await this\.deps\.openLogin\(\)\) === true\) \{\s*this\.session\.appLoginReturned\(/);
    expect(source("src/host/app-main.ts")).toMatch(/\(await session\.openLogin\(\)\)\.kind === "LOGGED_IN"/);
  });
});

describe("OR-HOST-D F2 am Host (Auslöser a)", () => {
  async function hostEnv(openLogin: () => Promise<boolean | void>, results: Result<SessionStatus>[] = [interactive, loggedIn(2)], toInteractive = true) {
    const { EngineHost } = await import("../../src/host/engine-host.js");
    const clock = new FakeClock(1000);
    const emitted: AppEvent[] = [];
    let calls = 0;
    const host = new EngineHost({
      clock,
      wallNow: () => clock.now(),
      sessionPort: {
        check: async () => ({ ok: true, value: { kind: "UNKNOWN" } }),
        silentLogin: async () => results[calls++] ?? interactive,
      },
      clockService: { measure: vi.fn(), current: vi.fn(), fireAt: vi.fn(), waitPrecisely: vi.fn(), latest: null } as never,
      createPage: () => ({}) as never,
      store: {
        readJobs: async () => ({ ok: true, value: null }),
        writeJobs: async () => ({ ok: true, value: undefined }),
        appendHistory: async () => ({ ok: true, value: undefined }),
      },
      emit: (event) => void emitted.push(event),
      openLogin,
    });
    const session = (host as unknown as { session: SessionManager }).session;
    if (toInteractive) {
      expect(await settled(session.ensure("job-1", far(), clock, { reason: "initial" }))).toEqual({ ok: false, error: { code: "unavailable", details: "INTERACTIVE_REQUIRED" } });
    }
    return { host, session, clock, emitted, calls: () => calls };
  }

  test("Erneuerung verlangt Eingabe (kept) → Anzeige mit renewal, Knopf-Auslöser erlaubt genau eine stille Erneuerung, danach ohne renewal", async () => {
    const h = await hostEnv(async () => true, [loggedIn(1), interactive, loggedIn(3)], false);
    expect(await settled(h.session.ensure("job-1", far(), h.clock, { reason: "initial" }))).toEqual({ ok: true, value: `${site}/kdcs/i/s1/` });
    expect(await h.session.renewScheduled({ jobId: "job-1", kind: "retry", deadline: far(), clock: h.clock })).toBe("kept");
    await flush();
    expect(h.session.renewal).toBe("interactive-required");
    const views = () => h.emitted.flatMap((event) => (event.type === "session.changed" ? [event.session] : []));
    expect(views().at(-1)).toMatchObject({ phase: "LOGGED_IN", renewal: "interactive-required" });
    expect(validateEvent({ type: "session.changed", session: views().at(-1)! }).ok).toBe(true);
    // Gesperrt: keine weitere stille Erneuerung ohne Auslöser.
    expect(await h.session.renewScheduled({ jobId: "job-1", kind: "final-sync", deadline: far(), clock: h.clock })).toBe("kept");
    expect(h.calls()).toBe(2);
    await h.host.invoke("session.openLogin", {});
    await flush();
    expect(h.calls()).toBe(3);
    expect(h.session.current.baseUrl).toBe(`${site}/kdcs/i/s3/`);
    expect(h.session.renewal).toBeNull();
    expect(views().at(-1)).toEqual({ phase: "LOGGED_IN", since: expect.any(Number) });
  });

  test("session.openLogin erfolgreich zurück → genau ein stiller Versuch, Session übernommen nur aus dem eigenen Port", async () => {
    const h = await hostEnv(async () => true);
    expect(h.calls()).toBe(1);
    await h.host.invoke("session.openLogin", {});
    await flush();
    expect(h.calls()).toBe(2);
    expect(h.session.current.phase).toBe("LOGGED_IN");
  });

  test("session.openLogin ohne Erfolg (geschlossen, gesperrt) → kein Versuch", async () => {
    const h = await hostEnv(async () => false);
    await h.host.invoke("session.openLogin", {});
    await flush();
    expect(h.calls()).toBe(1);
    expect(h.session.current.phase).toBe("INTERACTIVE_REQUIRED");
  });
});
