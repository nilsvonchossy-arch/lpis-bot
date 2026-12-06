import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { appLogger, createLogFile, isLogFileName, openFolder, teeLogger } from "../../src/host/log-file.js";

/** LB-OBS1 (D-284): Engine-Log als Datei je Start, P-003-bereinigt, höchstens 5 Dateien, Größe begrenzt. */
const dirs: string[] = [];
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "platzhirsch-log-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const at = (iso: string) => () => new Date(iso);
const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("LB-OBS1: Log-Datei", () => {
  test("eine Datei je Start unter logs/ mit JSON-Zeilen (Zeit, Ereignis, Felder)", async () => {
    const dir = fresh();
    const log = createLogFile({ dir: join(dir, "logs"), now: at("2026-12-06T00:56:01.002Z") });
    log.logger.log("job.keepalive", { phase: "HOLDING", count: 2 });
    log.logger.log("session.logout-observed", { evidence: "navigation", late: false });
    await log.close();
    expect(log.file).toBe(join(dir, "logs", "platzhirsch-2026-12-06T00-56-01-002Z.jsonl"));
    expect(lines(log.file!)).toEqual([
      { at: "2026-12-06T00:56:01.002Z", event: "job.keepalive", phase: "HOLDING", count: 2 },
      { at: "2026-12-06T00:56:01.002Z", event: "session.logout-observed", evidence: "navigation", late: false },
    ]);
  });

  test("P-003 mit Lockwerten: appLogger bereinigt Konsole und Datei an einer Stelle (Adressen, <sid>-Pfade, OIDC-Query)", async () => {
    const dir = fresh();
    const mark = "LOCKWERT7Q";
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { printed.push(String(line)); });
    const { logger, dir: logDir } = appLogger(dir, at("2026-12-06T01:00:00.000Z"));
    logger.log("x.failed", {
      error: `navigate https://lpis.wu.ac.at/kdcs/bach-s${mark}/${mark}-sid/DLVO?SPP=${mark}`,
      location: `/kdcs/bach-s${mark}/${mark}-sid/?code=${mark}-code&state=${mark}-state&session_state=${mark}-ss`,
      query: `?id_token=${mark}-tok`,
      kept: "net::ERR_ABORTED",
      n: 3,
    });
    await settle();
    const [file] = readdirSync(logDir).filter(isLogFileName);
    const content = readFileSync(join(logDir, file!), "utf8");
    for (const text of [content, printed.join("\n")]) {
      expect(text).toContain("x.failed");
      expect(text).toContain("net::ERR_ABORTED");
      expect(text).not.toContain(mark);
    }
    expect(logDir).toBe(join(dir, "logs"));
  });

  test("höchstens 5 Dateien: die ältesten fallen beim Start weg, fremde Dateien bleiben", async () => {
    const dir = fresh();
    for (const day of ["01", "02", "03", "04", "05", "06"]) writeFileSync(join(dir, `platzhirsch-2026-12-${day}T00-00-00-000Z.jsonl`), "{}\n");
    writeFileSync(join(dir, "notiz.txt"), "bleibt");
    const log = createLogFile({ dir, now: at("2026-12-07T00:00:00.000Z") });
    log.logger.log("app.start", {});
    await log.close();
    expect(readdirSync(dir).filter(isLogFileName).sort()).toEqual([
      "platzhirsch-2026-12-03T00-00-00-000Z.jsonl", "platzhirsch-2026-12-04T00-00-00-000Z.jsonl",
      "platzhirsch-2026-12-05T00-00-00-000Z.jsonl", "platzhirsch-2026-12-06T00-00-00-000Z.jsonl",
      "platzhirsch-2026-12-07T00-00-00-000Z.jsonl",
    ]);
    expect(existsSync(join(dir, "notiz.txt"))).toBe(true);
  });

  test("Größe begrenzt: danach genau eine Schlusszeile log.limit-reached, Datei ≤ maxBytes", async () => {
    const dir = fresh();
    const log = createLogFile({ dir, now: at("2026-12-06T00:00:00.000Z"), maxBytes: 600 });
    for (let n = 0; n < 50; n++) log.logger.log("job.keepalive", { count: n });
    await log.close();
    const all = lines(log.file!);
    expect(all.at(-1)).toMatchObject({ event: "log.limit-reached", maxBytes: 600 });
    expect(all.filter((line) => line.event === "log.limit-reached")).toHaveLength(1);
    expect(statSync(log.file!).size).toBeLessThanOrEqual(600);
  });

  test("Dateifehler (Ordner nicht anlegbar) → Datei-Log still, wirft nie (L5)", async () => {
    const dir = fresh();
    const blocker = join(dir, "logs");
    writeFileSync(blocker, "eine Datei statt eines Ordners");
    const log = createLogFile({ dir: blocker, now: at("2026-12-06T00:00:00.000Z") });
    expect(log.file).toBeNull();
    expect(() => log.logger.log("job.keepalive", {})).not.toThrow();
    await log.close();
  });

  test("teeLogger: ein werfender Logger hält den anderen nicht auf", () => {
    const seen: string[] = [];
    const tee = teeLogger({ log: () => { throw new Error("kaputt"); } }, { log: (event) => void seen.push(event) });
    expect(() => tee.log("a", {})).not.toThrow();
    expect(seen).toEqual(["a"]);
  });

  test("openFolder: leerer Text = geöffnet; Fehlertext oder Wurf → false", async () => {
    await expect(openFolder({ openPath: async () => "" }, "/x")()).resolves.toBe(true);
    await expect(openFolder({ openPath: async () => "nicht gefunden" }, "/x")()).resolves.toBe(false);
    await expect(openFolder({ openPath: async () => { throw new Error("weg"); } }, "/x")()).resolves.toBe(false);
  });

  test("statisch: main.cts nutzt appLogger, reicht logDir und shell an den Host; nur node:fs im Datei-Logger", () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const read = (file: string) => readFileSync(join(root, file), "utf8");
    const main = read("src/main/main.cts");
    expect(main).toMatch(/const \{ appLogger, startHost \} = await import\("\.\.\/host\/app-main\.js"\);/);
    expect(main).toMatch(/logger: logging\.logger,\s*logDir: logging\.dir,/);
    expect(main).toMatch(/Notification, dialog, shell \}/);
    const source = readFileSync(join(root, "src/host/log-file.ts"), "utf8");
    const imports = [...source.matchAll(/from "([^"]+)"/g)].map(([, name]) => name);
    expect(imports.sort()).toEqual(["../core/config.js", "../core/engine/safe-logger.js", "../core/ports.js", "node:fs", "node:path"]);
    expect(read("src/host/app-main.ts")).toMatch(/export \{ appLogger, consoleLogger \} from "\.\/log-file\.js";/);
  });
});
