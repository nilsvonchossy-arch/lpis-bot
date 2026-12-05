import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { hostWired, hookValue, waitForHooks } from "../e2e-electron/anschluss-status.js";
import { wiringProblems } from "../gemeinsam/anschluss-statik.js";

/** D-204 (PR-36 M1/E1): Marke `hostWired` und `src/main/main.cts` stimmen überein; Electron-Specs nie still übersprungen. */
const repo = resolve(new URL("../../", import.meta.url).pathname);
const fixture = (name: string) => join(repo, "tests/fixtures/anschluss", name);

describe("Anschluss-Marke hostWired (D-204)", () => {
  test("Repo: Marke und Importgraph von main.cts stimmen überein", () => {
    expect(wiringProblems(repo, hostWired)).toEqual([]);
  });

  test("Gegenprobe: Marke true ohne Import des Hosts → rot (Kommentar zählt nicht)", () => {
    expect(wiringProblems(fixture("ohne"), true)).toEqual(["hostWired = true, aber main.cts erreicht kein Modul unter src/host/"]);
    expect(wiringProblems(fixture("ohne"), false)).toEqual([]);
  });

  test("Gegenprobe: Import des Hosts über zwei Umwege (export from, require) ohne Marke → rot, mit Kette", () => {
    expect(wiringProblems(fixture("mit"), false)).toEqual([
      "main.cts erreicht den Host (src/main/main.cts → src/main/helper.ts → src/main/umweg.cts → src/host/engine-host.ts), aber hostWired = false",
    ]);
    expect(wiringProblems(fixture("mit"), true)).toEqual([]);
  });

  test("Haken fehlt bei hostWired = true → die Spec wirft laut; vorhandener Haken liefert den Wert", () => {
    expect(() => hookValue({ missing: "__platzhirschAdapterVertrag" }))
      .toThrow("Testhaken __platzhirschAdapterVertrag fehlt (Host nicht angeschlossen, obwohl hostWired = true)");
    expect(hookValue({ value: [1, 2] })).toEqual([1, 2]);
  });
});

describe("LB-ESPEC1: waitForHooks wartet auf die asynchron gesetzten Haken (main.cts wire nach whenReady)", () => {
  // Attrappe der ElectronApplication: führt die Funktion hier aus (wie im Hauptprozess).
  const app = { evaluate: <R, A>(fn: (electron: unknown, arg: A) => R | Promise<R>, arg: A) => Promise.resolve(fn(undefined, arg)) };
  const scope = globalThis as unknown as Record<string, unknown>;

  test("Haken erscheint 200 ms nach dem Start → kein Fehler", async () => {
    setTimeout(() => { scope.__especSpät = () => undefined; }, 200);
    try {
      await expect(waitForHooks(app, ["__especSpät"], 5_000)).resolves.toBeUndefined();
    } finally {
      delete scope.__especSpät;
    }
  });

  test("Haken bleibt aus → laut mit Namen, nach der Frist", async () => {
    await expect(waitForHooks(app, ["__especNie"], 300)).rejects.toThrow("Testhaken __especNie fehlt");
  });
});
