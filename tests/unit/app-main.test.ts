import { describe, expect, test } from "vitest";
import { bootSequence, checkoutMarker, createBoot, startMode, testHooksEntry } from "../../src/main/start-modus.js";
import { installTestHooks, testPartition, testTabs, type TestHookElectron } from "../../src/testhaken/test-hooks-electron.js";
import { fakeContents } from "../gemeinsam/fake-electron.js";

/**
 * UI-3-ANSCHLUSS (D-191, D-244): Verdrahtung in `main.cts`. Electron nur als Fake (P-008); der echte Lauf ist
 * electron-smoke und die Electron-Specs in CI.
 */
type Listener = Parameters<ReturnType<TestHookElectron["session"]["fromPartition"]>["webRequest"]["onBeforeSendHeaders"]>[0];

function fakeElectron() {
  const partitions: string[] = [];
  const created: { options: { webPreferences: { partition?: string } }; id: number; destroyed: boolean }[] = [];
  let listener: Listener | null = null;
  const electron: TestHookElectron = {
    BrowserWindow: class {
      readonly webContents: ReturnType<typeof fakeContents>["contents"];
      private destroyed = false;
      constructor(options: object) {
        this.webContents = fakeContents().contents;
        created.push({ options: options as never, id: this.webContents.id, destroyed: false });
      }
      destroy() { this.destroyed = true; }
      isDestroyed() { return this.destroyed; }
    } as never,
    // Uhr-Stichprobe der H6-Haken (H3-Transport); hier nie aufgerufen.
    net: { request: () => { throw new Error("nicht erwartet"); } },
    session: {
      fromPartition: (partition) => {
        partitions.push(partition);
        return { webRequest: { onBeforeSendHeaders: (next) => { listener = next; } } };
      },
    },
  };
  const headersFor = (webContentsId: number | undefined) => {
    let result: Record<string, string> = {};
    listener?.({ ...(webContentsId === undefined ? {} : { webContentsId }), requestHeaders: { accept: "text/html" } }, ({ requestHeaders }) => { result = requestHeaders; });
    return result;
  };
  return { electron, partitions, created, headersFor };
}

describe("GP32 F1: Moduswahl vor dem Laden (Erkundung lädt keinen Host, Haken nur unter dem Testschalter)", () => {
  test("--erkundung gewinnt immer, auch mit Testschalter und Hakenschalter", () => {
    expect(startMode([".", "--erkundung"], false, true)).toBe("exploration");
    expect(startMode([".", "--erkundung", "--h6"], true, true)).toBe("exploration");
    expect(startMode([".", "--adapter-vertrag", "--erkundung"], true, true)).toBe("exploration");
  });

  test("Testschalter + --h6 bzw. --adapter-vertrag → nur Haken; ohne Testschalter nie", () => {
    for (const flag of ["--h6", "--adapter-vertrag"]) {
      expect(startMode([".", flag], true, true)).toBe("test-hooks");
      expect(startMode([".", flag], false, true)).toBe("host");
    }
    expect(startMode(["."], true, true)).toBe("host");
    expect(startMode(["."], false, true)).toBe("host");
  });

  test("GP33 F1: außerhalb des Projekt-Checkouts (Bündel, Installer) nie Haken, auch mit Testschalter und Hakenschalter", () => {
    expect(checkoutMarker).toBe("tsconfig.electron-test.json");
    for (const flag of ["--h6", "--adapter-vertrag"]) {
      expect(startMode([".", flag], true, false)).toBe("host");
    }
  });

  test("Haken kommen aus dem getrennten Test-Build dist-test, nie aus dist", () => {
    expect(testHooksEntry).toEqual(["..", "..", "dist-test", "testhaken", "test-hooks-electron.js"]);
  });

  test("installTestHooks setzt die Haken je Schalter", () => {
    for (const flag of ["--h6", "--adapter-vertrag"]) {
      const { electron } = fakeElectron();
      expect(installTestHooks(electron, [".", flag])).toEqual([flag === "--h6" ? "h6" : "adapter-vertrag"]);
    }
    expect(typeof globalThis.__platzhirschH6?.z1).toBe("function");
    expect(typeof globalThis.__platzhirschAdapterVertrag).toBe("function");
  });
});

describe("Testhaken: Tabs in der Testpartition, Kennung je Auftrag", () => {
  test("versteckte Fenster nur in platzhirsch-test; x-fake-job nur für eigene Tabs", () => {
    const { electron, partitions, created, headersFor } = fakeElectron();
    const tabs = testTabs(electron);
    tabs.createTab("job-a");
    tabs.createTab("job-b");
    expect(partitions).toEqual([testPartition]);
    expect(created.map((entry) => entry.options.webPreferences.partition)).toEqual([testPartition, testPartition]);
    const [a, b] = created;
    expect(headersFor(a?.id)).toMatchObject({ "x-fake-job": "job-a", "x-fake-tab": "tab-job-a", accept: "text/html" });
    expect(headersFor(b?.id)).toMatchObject({ "x-fake-job": "job-b" });
    expect(headersFor(undefined)).toEqual({ accept: "text/html" });
    expect(headersFor(9_999_999)).toEqual({ accept: "text/html" });
  });

  test("--h6 ohne electron.net → laut (keine stille Uhr ohne Stichprobe)", () => {
    const { electron } = fakeElectron();
    const { net: _unused, ...withoutNet } = electron;
    expect(() => installTestHooks(withoutNet, ["--h6"])).toThrow("Testhaken --h6 brauchen electron.net");
  });

  test("installTestHooks ohne passenden Schalter setzt nichts", () => {
    globalThis.__platzhirschH6 = undefined;
    globalThis.__platzhirschAdapterVertrag = undefined;
    const { electron } = fakeElectron();
    expect(installTestHooks(electron, ["."])).toEqual([]);
    expect(globalThis.__platzhirschH6).toBeUndefined();
    expect(globalThis.__platzhirschAdapterVertrag).toBeUndefined();
  });
});

describe("GP32 G1: Testhaken nur gegen dieselbe Loopback-Gegenstelle", () => {
  test("gleiche Loopback-Gegenstelle → erlaubt; fremder Host, https, anderer Port, Zugangsdaten, kaputte URL → laut", async () => {
    const { assertLoopbackTarget, runScheduledJobs } = await import("../../src/testhaken/test-hooks.js");
    expect(() => assertLoopbackTarget("http://127.0.0.1:4173/", "http://127.0.0.1:4173/kdcs/demo/s/")).not.toThrow();
    expect(() => assertLoopbackTarget("http://localhost:4173/", "http://localhost:4173/kdcs/demo/s/")).not.toThrow();
    for (const [base, sessionBase] of [
      ["https://lpis.example/", "https://lpis.example/kdcs/1/2/"],
      ["http://127.0.0.1:4173/", "http://127.0.0.1:4174/kdcs/demo/s/"],
      ["http://127.0.0.1:4173/", "http://10.0.0.1:4173/kdcs/demo/s/"],
      ["https://127.0.0.1:4173/", "https://127.0.0.1:4173/kdcs/demo/s/"],
      ["http://nutzer:pw@127.0.0.1:4173/", "http://nutzer:pw@127.0.0.1:4173/kdcs/demo/s/"],
      ["kein url", "http://127.0.0.1:4173/"],
    ]) {
      expect(() => assertLoopbackTarget(base as string, sessionBase as string), `${base} / ${sessionBase}`)
        .toThrow("Testhaken nur gegen dieselbe Loopback-Gegenstelle (base und sessionBase, P-001)");
    }
    // Vor jedem Tab: der Läufer bricht ab, ohne einen Tab zu erzeugen.
    let tabs = 0;
    await expect(runScheduledJobs({
      base: "https://lpis.example/", sessionBase: "https://lpis.example/kdcs/1/2/", jobs: [{ id: "job-1", sppId: "900001", lv: "9001" }],
      transport: () => { throw new Error("nicht erwartet"); },
      createTab: () => { tabs += 1; throw new Error("nicht erwartet"); },
    } as never)).rejects.toThrow("Loopback-Gegenstelle");
    expect(tabs).toBe(0);
  });
});

describe("GP33 N1: Startreihenfolge Fenster → Verdrahtung (IPC) → Oberfläche", () => {
  const recorder = () => {
    const steps: string[] = [];
    let finishWire: () => void = () => undefined;
    return {
      steps,
      finishWire: () => finishWire(),
      run: (mode: "host" | "test-hooks" | "exploration", wireFails = false) => bootSequence(mode, {
        openWindow: () => { steps.push("window"); return "fenster"; },
        wire: () => new Promise<void>((resolve, reject) => {
          steps.push("wire-start");
          finishWire = () => { steps.push("wire-done"); if (wireFails) reject(new Error("Laden fehlgeschlagen")); else resolve(); };
        }),
        load: async (window) => { steps.push(`load:${window}`); },
      }),
    };
  };

  test("verzögerte Host-Ladung: die Oberfläche lädt erst, wenn die Verdrahtung fertig ist", async () => {
    const boot = recorder();
    const done = boot.run("host");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boot.steps).toEqual(["window", "wire-start"]);
    boot.finishWire();
    await done;
    expect(boot.steps).toEqual(["window", "wire-start", "wire-done", "load:fenster"]);
  });

  test("Testhaken genauso; Erkundung lädt ohne Verdrahtung; Fehler beim Verdrahten lädt nichts (laut)", async () => {
    const hooks = recorder();
    const done = hooks.run("test-hooks");
    hooks.finishWire();
    await done;
    expect(hooks.steps).toEqual(["window", "wire-start", "wire-done", "load:fenster"]);
    const exploration = recorder();
    await exploration.run("exploration");
    expect(exploration.steps).toEqual(["window", "load:fenster"]);
    const broken = recorder();
    const failed = broken.run("host", true);
    broken.finishWire();
    await expect(failed).rejects.toThrow("Laden fehlgeschlagen");
    expect(broken.steps).toEqual(["window", "wire-start", "wire-done"]);
  });
});

describe("GP33 G1: ungültige Zieladresse erzeugt keinen Tab", () => {
  test("s18/engineProbe mit fremder Basis → laut, kein Testfenster", async () => {
    for (const hook of ["s18", "engineProbe"] as const) {
      const { electron, created } = fakeElectron();
      installTestHooks(electron, [".", "--h6"]);
      const hooks = globalThis.__platzhirschH6;
      if (!hooks) throw new Error("keine Haken");
      const target = { base: "https://lpis.example/", sessionBase: "https://lpis.example/kdcs/1/2/" };
      const call = hook === "s18" ? hooks.s18({ ...target, jobs: 5 }) : hooks.engineProbe({ ...target, scenario: "S1", jobs: [{ id: "job-1", sppId: "900001", lv: "9001" }] });
      await expect(call).rejects.toThrow("Loopback-Gegenstelle");
      expect(created).toEqual([]);
    }
  });
});

describe("GP36 N1: Wiederöffnen (macOS activate) während des Host-Imports wartet auf dieselbe Bereitschaft", () => {
  test("activate während wire aussteht: kein Laden vor dem Verdrahten; geschlossenes Erstfenster wird nicht geladen; wire nur einmal", async () => {
    const steps: string[] = [];
    let finishWire: () => void = () => undefined;
    let windows = 0;
    const closed = new Set<string>();
    const boot = createBoot("host", {
      openWindow: () => { const name = `fenster-${++windows}`; steps.push(`open:${name}`); return name; },
      wire: () => new Promise<void>((resolve) => { steps.push("wire-start"); finishWire = () => { steps.push("wire-done"); resolve(); }; }),
      load: async (window) => { steps.push(`load:${window}`); },
      alive: (window) => !closed.has(window),
    });
    const started = boot.start();
    closed.add("fenster-1");
    const reopened = boot.reopen();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(steps).toEqual(["open:fenster-1", "wire-start", "open:fenster-2"]);
    finishWire();
    await Promise.all([started, reopened]);
    expect(steps).toEqual(["open:fenster-1", "wire-start", "open:fenster-2", "wire-done", "load:fenster-2"]);
    // Nach der Bereitschaft lädt ein weiteres activate sofort, ohne erneut zu verdrahten.
    await boot.reopen();
    expect(steps.filter((step) => step === "wire-start")).toHaveLength(1);
    expect(steps.at(-1)).toBe("load:fenster-3");
  });

  test("Verdrahten scheitert → auch das Wiederöffnen lädt nichts (laut)", async () => {
    const loads: string[] = [];
    const boot = createBoot("host", {
      openWindow: () => "fenster",
      wire: () => Promise.reject(new Error("Laden fehlgeschlagen")),
      load: async (window) => { loads.push(window); },
    });
    await expect(boot.start()).rejects.toThrow("Laden fehlgeschlagen");
    await expect(boot.reopen()).rejects.toThrow("Laden fehlgeschlagen");
    expect(loads).toEqual([]);
  });
});
