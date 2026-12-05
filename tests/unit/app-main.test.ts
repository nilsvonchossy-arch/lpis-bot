import { describe, expect, test, vi } from "vitest";

// Vitest lädt TypeScript in `.cts` nicht (UI-3-H4); die Session (H2) hat eigene Tests (session-electron.test.ts).
// Hier zählt nur, ob `wireApp` den Host-Zweig nimmt: Der Mock meldet den Aufruf laut.
vi.mock("../../src/main/session-electron.cjs", () => ({
  createElectronSession: () => { throw new Error("Host-Zweig: createElectronSession aufgerufen"); },
}));

const { wireApp } = await import("../../src/host/app-main.js");
import { installTestHooks, testPartition, testTabs, type TestHookElectron } from "../../src/host/test-hooks-electron.js";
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

describe("wireApp: Testhaken nur unter dem Testschalter, sonst voller Host", () => {
  test("Testschalter + --h6 bzw. --adapter-vertrag → nur Haken, kein Host (kein Store, kein Login-Profil)", () => {
    for (const flag of ["--h6", "--adapter-vertrag"]) {
      const { electron } = fakeElectron();
      const result = wireApp({
        electron: null as never, testElectron: electron, window: () => null, userData: "/nicht/benutzt", env: {},
        argv: [".", flag], underTest: true,
      });
      expect(result).toEqual({ wiring: "test-hooks", started: null });
    }
    expect(typeof globalThis.__platzhirschH6?.z1).toBe("function");
    expect(typeof globalThis.__platzhirschAdapterVertrag).toBe("function");
  });

  test("ohne Testschalter: --h6 öffnet keine Haken, sondern startet den vollen Host", () => {
    const { electron } = fakeElectron();
    expect(() => wireApp({
      electron: {} as never, testElectron: electron, window: () => null, userData: "/nicht/benutzt", env: {},
      argv: [".", "--h6"], underTest: false,
    })).toThrow("Host-Zweig: createElectronSession aufgerufen");
    expect(() => wireApp({
      electron: {} as never, testElectron: electron, window: () => null, userData: "/nicht/benutzt", env: {},
      argv: ["."], underTest: true,
    })).toThrow("Host-Zweig: createElectronSession aufgerufen");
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
