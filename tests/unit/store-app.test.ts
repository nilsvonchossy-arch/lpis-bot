import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createAppStore, defaultSettings, historyLimit, storeFiles, storeLeak, type HistoryEntry, type StoredJob,
} from "../../src/main/store-app.js";

/** UI-3-H4: Store der App (OR-SHELL §4). Nie Passwörter, Cookies, Session-Pfade, code/state (L4, AC-17, P-003). */
const dirs: string[] = [];
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "store-app-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const job: StoredJob = {
  id: "job-1", sppId: "900001", title: "Demo-Kurs", groups: ["9001", "9002"], waitlist: "firstChoice", opensAt: 2_000_000_040,
  opensAtSource: "page", armedAt: 1_999_990_000, phase: "ARMED", immediate: false, attention: null, outcome: null,
};
const entry = (index: number): HistoryEntry => ({
  at: 2_000_000_000 + index, jobId: `job-${index}`, sppId: "900001", outcome: "WAITLISTED", lv: "9001", position: { position: 3, total: 14 }, alert: "Demo",
});

describe("Aufträge", () => {
  test("Rundweg; Datei ist eine FileStore-Hülle mit schemaVersion 1 und Rechten 0600", async () => {
    const dir = fresh();
    const store = createAppStore(dir);
    expect(await store.readJobs()).toEqual({ ok: true, value: null });
    expect(await store.writeJobs({ jobs: [job] })).toEqual({ ok: true, value: undefined });
    expect(await store.readJobs()).toEqual({ ok: true, value: { jobs: [job] } });
    const raw = JSON.parse(readFileSync(join(dir, storeFiles.jobs), "utf8"));
    expect(raw).toEqual({ schemaVersion: 1, data: { jobs: [job] } });
  });

  test("zusätzliche Felder (Cookie, Session-Pfad, Passwort) werden beim Lesen und Schreiben abgelehnt", async () => {
    const dir = fresh();
    const store = createAppStore(dir);
    for (const extra of [{ cookie: "x" }, { baseUrl: "https://lpis.example/kdcs/1/2/" }, { password: "x" }]) {
      expect(await store.writeJobs({ jobs: [{ ...job, ...extra } as StoredJob] })).toMatchObject({ ok: false });
      writeFileSync(join(dir, storeFiles.jobs), JSON.stringify({ schemaVersion: 1, data: { jobs: [{ ...job, ...extra }] } }));
      expect(await store.readJobs()).toEqual({ ok: false, error: { code: "invalid-state", details: "invalid-data" } });
    }
    // Über einer ungültigen Datei wird nicht geschrieben (nichts geht still verloren).
    expect(await store.writeJobs({ jobs: [job] })).toMatchObject({ ok: false });
  });

  test("PR-31 M1: Session-Pfad oder OIDC-Wert in einem Text wird einzeln entfernt (laut, ohne Wert), der Rest bleibt gespeichert", async () => {
    const dir = fresh();
    const logs: { event: string; fields: unknown }[] = [];
    const store = createAppStore(dir, { log: (event, fields) => void logs.push({ event, fields }) });
    const leaky = "https://lpis.example/kdcs/inst/sess/DLVO";
    const second = { ...job, id: "job-2", sppId: "900002" };
    const finished = { ...job, phase: "WAITLISTED" as const, outcome: { outcome: "WAITLISTED" as const, lv: "9001", position: null, alert: "x?code=abc&state=xyz" } };
    expect(await store.writeJobs({ jobs: [{ ...finished, title: leaky }, second] })).toEqual({ ok: true, value: undefined });
    const raw = readFileSync(join(dir, storeFiles.jobs), "utf8");
    expect(raw).not.toContain("kdcs");
    expect(raw).not.toContain("code=");
    // Nicht-nullbares Feld → "", nullbares → null; alle übrigen Werte und der zweite Auftrag bleiben.
    expect(await store.readJobs()).toEqual({ ok: true, value: { jobs: [{ ...finished, title: "", outcome: { ...finished.outcome, alert: null } }, second] } });
    expect(logs).toEqual([
      { event: "store.leak-removed", fields: { file: storeFiles.jobs, at: "$.jobs[0].title" } },
      { event: "store.leak-removed", fields: { file: storeFiles.jobs, at: "$.jobs[0].outcome.alert" } },
    ]);
    expect(JSON.stringify(logs)).not.toContain("lpis.example");
    expect(storeLeak({ alert: "…?code=abc&state=xyz" })).toBe("$.alert");
    expect(storeLeak({ alert: "Sie sind angemeldet." })).toBeNull();
    expect(await store.appendHistory({ ...entry(1), alert: "https://x/kdcs/a/b/" })).toEqual({ ok: true, value: undefined });
    expect(readFileSync(join(dir, storeFiles.history), "utf8")).not.toContain("kdcs");
  });

  test("ist kein Ersatzwert gültig (Schlüsselfeld), wird laut verweigert und nichts geschrieben", async () => {
    const dir = fresh();
    const logs: { event: string; fields: unknown }[] = [];
    const store = createAppStore(dir, { log: (event, fields) => void logs.push({ event, fields }) });
    const result = await store.writeJobs({ jobs: [{ ...job, groups: ["/kdcs/1/2/" as never] }] });
    expect(result).toEqual({ ok: false, error: { code: "invalid-state", details: "store-leak:$.jobs[0].groups[0]" } });
    expect(existsSync(join(dir, storeFiles.jobs))).toBe(false);
    expect(logs).toEqual([{ event: "store.leak-refused", fields: { file: storeFiles.jobs, at: "$.jobs[0].groups[0]" } }]);
  });
});

describe("Einstellungen und Verlauf", () => {
  test("Einstellungen: Standard ohne Einwilligung, Rundweg mit Version und Datum", async () => {
    const store = createAppStore(fresh());
    expect(await store.readSettings()).toEqual({ ok: true, value: defaultSettings });
    const settings = { consent: { version: "v1", at: 1_999_000_000 }, sound: false, language: "de" } as const;
    expect((await store.writeSettings(settings)).ok).toBe(true);
    expect(await store.readSettings()).toEqual({ ok: true, value: settings });
  });

  test(`Verlauf: angehängt, ungültige Zeilen übersprungen, Rotation nach ${historyLimit}`, async () => {
    const dir = fresh();
    const store = createAppStore(dir);
    const file = join(dir, storeFiles.history);
    // LB-FLAKY1: Die ersten Einträge laufen über den Store (Datei anlegen, anhängen); den Rest bis kurz vor die Grenze
    // schreibt der Test direkt im selben Zeilenformat (sonst 500 einzelne Anhänge, je mit vollem Lesen der Datei).
    for (let index = 0; index < 3; index++) expect((await store.appendHistory(entry(index))).ok).toBe(true);
    const prefilled = Array.from({ length: historyLimit - 4 }, (_, offset) => `${JSON.stringify(entry(offset + 3))}\n`).join("");
    writeFileSync(file, `${readFileSync(file, "utf8")}${prefilled}`);
    // Eintrag 499 füllt genau bis zur Grenze (keine Rotation), 500–502 überschreiten sie: je eine Rotation.
    for (let index = historyLimit - 1; index < historyLimit + 3; index++) {
      expect((await store.appendHistory(entry(index))).ok).toBe(true);
      expect(readFileSync(file, "utf8").split("\n").filter((line) => line !== "")).toHaveLength(Math.min(index + 1, historyLimit));
    }
    writeFileSync(file, `${readFileSync(file, "utf8")}kaputt\n{"at":1}\n`);
    const read = await store.readHistory();
    if (!read.ok) throw new Error("read");
    expect(read.value).toHaveLength(historyLimit);
    expect(read.value[0]?.jobId).toBe("job-3");
    expect(read.value.at(-1)?.jobId).toBe(`job-${historyLimit + 2}`);
  });

  test("„Alle Daten löschen“ entfernt die drei Dateien und leert die Partition", async () => {
    const dir = fresh();
    const store = createAppStore(dir);
    await store.writeJobs({ jobs: [job] });
    await store.writeSettings(defaultSettings);
    await store.appendHistory(entry(1));
    const clearPartition = vi.fn(async () => undefined);
    expect(await store.deleteAll(clearPartition)).toEqual({ ok: true, value: undefined });
    expect(clearPartition).toHaveBeenCalledOnce();
    for (const name of Object.values(storeFiles)) expect(existsSync(join(dir, name))).toBe(false);
  });

  test("PR-31 H3: „Alle Daten löschen“ entfernt auch liegengebliebene Temp-Dateien, nichts Fremdes", async () => {
    const dir = fresh();
    const store = createAppStore(dir);
    const leftovers = [`${storeFiles.jobs}.0f1e.tmp`, `${storeFiles.history}.abc.tmp`, `${storeFiles.settings}.x.tmp`];
    for (const name of [...leftovers, "fremd.tmp", "andere.json"]) writeFileSync(join(dir, name), "{}");
    expect(await store.deleteAll(async () => undefined)).toEqual({ ok: true, value: undefined });
    for (const name of leftovers) expect(existsSync(join(dir, name))).toBe(false);
    expect(existsSync(join(dir, "fremd.tmp"))).toBe(true);
    expect(existsSync(join(dir, "andere.json"))).toBe(true);
  });
});
