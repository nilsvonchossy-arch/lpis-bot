import { describe, expect, test, vi } from "vitest";
import { engineConfig } from "../../src/core/config.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { NavigationAdmission, PageAdapter, Result } from "../../src/core/ports.js";
import { fixtureAdmission } from "./admission.js";
import { courseUrl as url, type FakeCdp } from "./fake-cdp.js";
import { OPEN_LIMIT } from "./frist.js";

/**
 * Gemeinsamer PageAdapter-Vertrag gegen Fake-CDP (OR-SHELL §7.1, UI-3-H1): Parameter ist die Adapter-Fabrik, damit
 * Playwright- und Electron-Adapter dieselben Fälle bestehen. Der Chromium-Vertrag (`adapter-vertrag.ts`) bleibt die
 * Abnahme gegen echten Browser; hier läuft er ohne Browser in jeder Umgebung.
 */
export interface FakeHarness {
  readonly adapter: PageAdapter & { readonly state: { readonly poisoned: boolean; readonly replacements: number } };
  fake(index?: number): FakeCdp;
  tabCount(): number;
  /** Renderer bzw. Tab abstürzen lassen (Playwright `crash`, Electron `render-process-gone`). */
  crash(index?: number): void;
  /** Wie oft der Tab bzw. das Fenster geschlossen wurde. */
  closed(index?: number): number;
  /** Noch angemeldete Ereignis-Handler am Transport des Tabs. */
  listeners(index?: number): number;
}
export type HarnessFactory = (setup?: (fake: FakeCdp, index: number) => void) => FakeHarness;

function recordingAdmit(order: string[]): NavigationAdmission {
  return () => {
    order.push("admit");
    queueMicrotask(() => order.push("microtask"));
    return { ok: true, value: { start: () => order.push("start") } };
  };
}

export function adapterVertragFake(name: string, make: HarnessFactory): void {
  describe(`PageAdapter-Vertrag (Fake-CDP): ${name}`, () => {
    test("Zulassung, Buchung und Page.navigate ohne Unterbrechung, dann Snapshot", async () => {
      const order: string[] = [];
      const h = make((fake) => {
        fake.behave["Page.navigate"] = (params, self) => { order.push("send"); return self.standard("Page.navigate", params); };
      });
      const result = await h.adapter.loadAndScan(url, recordingAdmit(order), OPEN_LIMIT);
      expect(result.ok && result.value.kind).toBe("GROUPS");
      expect(order).toEqual(["admit", "start", "send", "microtask"]);
      expect(h.tabCount()).toBe(1);
    });

    test("Zulassung abgelehnt → kein Page.navigate, Fehler unverändert, Tab bleibt", async () => {
      const h = make();
      const refused = await h.adapter.loadAndScan(url, () => ({ ok: false, error: { code: "invalid-state", details: "session-brake" } }), OPEN_LIMIT);
      expect(refused).toEqual({ ok: false, error: { code: "invalid-state", details: "session-brake" } });
      expect(h.fake().calls).not.toContain("Page.navigate");
      expect(h.adapter.state).toEqual({ poisoned: false, replacements: 0 });
    });

    test("Page.navigate mit errorText → io (gebucht, laut)", async () => {
      const h = make((fake) => { fake.behave["Page.navigate"] = () => ({ frameId: "f", errorText: "net::ERR_CONNECTION_REFUSED" }); });
      let started = 0;
      const result = await h.adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { started += 1; } } }), OPEN_LIMIT);
      expect(result).toEqual({ ok: false, error: { code: "io", details: "Page.navigate: net::ERR_CONNECTION_REFUSED" } });
      expect(started).toBe(1);
    });

    test("Page.navigate antwortet nie → nach dem Budget unclear-start, Tab ersetzt, alter Tab geschlossen und abgemeldet", async () => {
      vi.useFakeTimers();
      try {
        const h = make((fake, index) => { if (index === 0) fake.behave["Page.navigate"] = () => new Promise(() => undefined); });
        let settled: Result<PageSnapshot> | null = null;
        void h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT).then((result) => { settled = result; });
        await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
        expect(settled).toEqual({ ok: false, error: { code: "invalid-state", details: "unclear-start" } });
        expect(h.adapter.state.poisoned).toBe(true);
        vi.useRealTimers();
        expect((await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
        expect(h.tabCount()).toBe(2);
        expect(h.closed(0)).toBe(1);
        expect(h.listeners(0)).toBe(0);
        expect(h.fake(0).calls.filter((call) => call === "Page.navigate")).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    test("Absturz beim Absenden → crashed", async () => {
      const h = make();
      h.fake().behave["Page.navigate"] = () => { h.crash(0); throw new Error("Target crashed"); };
      expect(await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).toEqual({ ok: false, error: { code: "crashed" } });
    });

    test("scan() auf demselben Dokument behält die Snapshot-Kennung", async () => {
      const h = make();
      const loaded = await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
      const scanned = await h.adapter.scan(OPEN_LIMIT);
      if (!loaded.ok || loaded.value.kind !== "GROUPS" || !scanned.ok || scanned.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
      expect(scanned.value.snapshotId).toBe(loaded.value.snapshotId);
    });

    test("Klick (Modus fake): genau ein Klick, neues Dokument, neue Snapshot-Kennung", async () => {
      const h = make();
      const loaded = await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
      if (!loaded.ok || loaded.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
      const clicked = await h.adapter.clickAndWait({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission, OPEN_LIMIT);
      expect(clicked.ok && clicked.value.kind).toBe("GROUPS");
      expect(clicked.ok && clicked.value.kind === "GROUPS" && clicked.value.snapshotId).not.toBe(loaded.value.snapshotId);
      expect(h.fake().clicks).toBe(1);
    });

    test("LB-INT10 (OR-FS §3.2): Aufrufer-Frist 2 s, Dokument lädt nie → timeout nach 2 s statt navTimeout, gebucht, Tab ersetzt", async () => {
      vi.useFakeTimers();
      try {
        const h = make((fake, index) => { if (index === 0) fake.autoLoad = false; });
        let booked = 0;
        let settled: Result<PageSnapshot> | null = null;
        void h.adapter.loadAndScan(url, () => ({ ok: true, value: { start: () => { booked += 1; } } }), { budgetMs: 2000, reason: "caller" })
          .then((result) => { settled = result; });
        await vi.advanceTimersByTimeAsync(1999);
        expect(settled).toBeNull();
        await vi.advanceTimersByTimeAsync(2);
        expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
        expect(booked).toBe(1);
        expect(h.adapter.state.poisoned).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    test("LB-INT10: Aufrufer-Frist größer als navTimeout verlängert das Budget nicht", async () => {
      vi.useFakeTimers();
      try {
        const h = make((fake) => { fake.autoLoad = false; });
        let settled: Result<PageSnapshot> | null = null;
        void h.adapter.loadAndScan(url, fixtureAdmission, { budgetMs: engineConfig.navTimeout * 10_000, reason: "caller" })
          .then((result) => { settled = result; });
        await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
        expect(settled).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
      } finally {
        vi.useRealTimers();
      }
    });

    test("LB-INT10 (PR-32 A-G4): frisch ersetzter Tab ohne eigenes Dokument → scan() kein Dokument, nach eigenem Laden normal", async () => {
      const h = make((fake, index) => {
        if (index === 0) fake.autoLoad = false;
        if (index === 1) fake.url = "about:blank";
      });
      vi.useFakeTimers();
      try {
        void h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
        await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
      } finally {
        vi.useRealTimers();
      }
      expect(await h.adapter.scan(OPEN_LIMIT)).toEqual({ ok: false, error: { code: "invalid-state", details: "no-document" } });
      expect(h.adapter.state).toEqual({ poisoned: false, replacements: 1 });
      expect((await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
      expect((await h.adapter.scan(OPEN_LIMIT)).ok).toBe(true);
    });

    test("LB-INT11 (PR-47 H1, R3): ein POST, der vor diesem Klick lief, gilt nicht als Klickantwort (Grenze > postMark)", async () => {
      const h = make();
      const loaded = await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
      if (!loaded.ok || loaded.value.kind !== "GROUPS") throw new Error("keine Gruppenseite");
      const fake = h.fake();
      fake.postOnClick = false;
      // Älterer Dokument-POST (z. B. Vorversuch) – sein Loader ist genau das Dokument, das nach dem Klick lädt.
      const next = `l${Number(fake.loaderId.slice(1)) + 1}`;
      fake.emit("Network.requestWillBeSent", { loaderId: next, frameId: "f", type: "Document", request: { method: "POST", url } });
      const clicked = await h.adapter.clickAndWait({ snapshotId: loaded.value.snapshotId, lv: "9001", action: "register" }, fixtureAdmission, OPEN_LIMIT);
      expect(clicked).toEqual({ ok: false, error: { code: "io", details: "click-foreign-document" } });
      expect(fake.clicks).toBe(1);
    });

    test("LB-INT11 (R1): vergifteter Tab ist nach dem Ergebnis sofort geschlossen, ohne Folgeaufruf; nicht doppelt", async () => {
      const h = make((fake, index) => { if (index === 0) fake.autoLoad = false; });
      vi.useFakeTimers();
      try {
        const pending = h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
        await vi.advanceTimersByTimeAsync(engineConfig.navTimeout * 1000 + 1);
        expect(await pending).toEqual({ ok: false, error: { code: "timeout", details: "domcontentloaded" } });
        await vi.advanceTimersByTimeAsync(0);
        expect(h.closed(0)).toBe(1);
        expect(h.listeners(0)).toBe(0);
        expect(h.tabCount()).toBe(1);
      } finally {
        vi.useRealTimers();
      }
      expect((await h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT)).ok).toBe(true);
      expect(h.closed(0)).toBe(1);
      expect(h.tabCount()).toBe(2);
    });

    test("zweiter Aufruf während eines laufenden → busy", async () => {
      const h = make((fake) => { fake.autoLoad = false; });
      const first = h.adapter.loadAndScan(url, fixtureAdmission, OPEN_LIMIT);
      expect(await h.adapter.scan(OPEN_LIMIT)).toEqual({ ok: false, error: { code: "busy" } });
      await vi.waitFor(() => expect(h.fake().calls).toContain("Page.navigate"));
      h.fake().loaded();
      expect((await first).ok).toBe(true);
    });
  });
}
