import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { appLogger, classText, createLogFile, excludedFileFields, fileFieldNames, fileFields, isLogFileName, openFolder, pseudonymizer, teeLogger } from "../../src/host/log-file.js";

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
      { time: "2026-12-06T00:56:01.002Z", event: "job.keepalive", phase: "HOLDING", count: 2 },
      { time: "2026-12-06T00:56:01.002Z", event: "session.logout-observed", evidence: "navigation", late: false },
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
    expect(imports.sort()).toEqual(["../core/config.js", "../core/engine/safe-logger.js", "../core/ports.js", "node:crypto", "node:fs", "node:path"]);
    expect(read("src/host/app-main.ts")).toMatch(/export \{ appLogger, consoleLogger \} from "\.\/log-file\.js";/);
  });
});

describe("LB-OBS1-N1 (GP59 F1–F3): Positivliste an der Dateigrenze", () => {
  const mark = "LOCKWERT9Z";
  const write = async (event: string, fields: unknown) => {
    const dir = fresh();
    const log = createLogFile({ dir, now: at("2026-12-06T01:10:00.000Z") });
    (log.logger.log as (event: string, fields: unknown) => void)(event, fields);
    await log.close();
    return readFileSync(log.file!, "utf8");
  };

  test("F1: rohe Felder direkt am Datei-Logger – verschachteltes cause, toJSON, Stack-Objekt, Liste, unbekannter Name → nichts davon", async () => {
    const withJson = { toJSON: () => `${mark}-tojson` };
    const error = Object.assign(new Error(`${mark}-message`), { cause: { detail: `${mark}-cause` } });
    const content = await write("adapter.failed", {
      cause: { message: `${mark}-cause-object` }, error, details: withJson, stack: `Error: x\n    at ${mark} (C:\\Users\\${mark}\\a.js:1:1)`,
      steps: [`${mark}-list`], [`${mark}-name`]: 1, phase: "FIRING",
    });
    expect(content).not.toContain(mark);
    expect(JSON.parse(content)).toEqual({ time: "2026-12-06T01:10:00.000Z", event: "adapter.failed", phase: "FIRING", dropped: 6 });
  });

  test("F1: Ereignisname außerhalb der Form → log.invalid-event; Feld `event` der Quelle überschreibt den Namen nie", async () => {
    expect(JSON.parse(await write(`x ${mark} https://lpis.wu.ac.at/`, {})).event).toBe("log.invalid-event");
    expect(JSON.parse(await write("session.event", { event: "logged-out", time: `${mark}` }))).toEqual({
      time: "2026-12-06T01:10:00.000Z", event: "session.event", eventType: "logged-out", dropped: 1,
    });
  });

  test("F2: Freitext in message/error/cause/details/CDP-Beschreibung/Stackzeilen → `other`; Fehlerklassen bleiben", async () => {
    const content = await write("adapter.navigate-failed", {
      error: `Protocol error (Page.navigate): Cannot navigate to invalid URL ${mark}`,
      cause: `state=${mark}-state code=${mark}-code`,
      detail: `    at CdpTab.navigate (/home/${mark}/src/adapters/cdp-operation.ts:540:11)`,
      details: `Fehler für ${mark}@student.wu.ac.at in C:\\Users\\${mark}`,
      reason: "net::ERR_ABORTED", kind: "TimeoutError", outcome: "scan-failed",
    });
    expect(content).not.toContain(mark);
    expect(JSON.parse(content)).toMatchObject({
      error: "other", cause: "other", detail: "other", details: "other", reason: "net::ERR_ABORTED", kind: "TimeoutError", outcome: "scan-failed",
    });
  });

  test.each([
    ["Host+Pfad ohne Schema", `lpis.wu.ac.at/kdcs/bach-s${"LOCKWERT9Z"}/${"LOCKWERT9Z"}-sid/DLVO`],
    ["Windows-Pfad", `C:\\Users\\${"LOCKWERT9Z"}\\AppData\\Roaming\\lpis-bot`],
    ["frei stehend code=/state=", `code=${"LOCKWERT9Z"}-code state=${"LOCKWERT9Z"}-state`],
    ["Bearer-Token", `Bearer ${"LOCKWERT9Z"}.eyJ0b2tlbiI6`],
  ])("PR-63 P2: offene Freitextform „%s“ in error/details/cause → other, kein Lockwert in der Datei", async (_form, value) => {
    const content = await write("job.network-error", { error: value, details: value, cause: value, reason: "net::ERR_FAILED" });
    expect(content).not.toContain(mark);
    expect(JSON.parse(content)).toMatchObject({ error: "other", details: "other", cause: "other", reason: "net::ERR_FAILED" });
  });

  test("PR-63 G1: verschachtelte Werte und Schlüssel – Objekt unter erlaubtem Namen, Lockwert als Schlüssel und im verschachtelten Schlüssel → nichts davon", async () => {
    const content = await write("job.state", { phase: { [mark]: mark }, details: { inner: { deeper: mark } }, [`a.${mark}`]: 1, ok: true });
    expect(content).not.toContain(mark);
    expect(JSON.parse(content)).toEqual({ time: "2026-12-06T01:10:00.000Z", event: "job.state", ok: true, dropped: 3 });
  });

  test("F3: lv, Auftrag, Öffnungsschlüssel und Reihenfolge nur als Kurzschlüssel je Start; Zahlenfolgen in Klassenfeldern → other", async () => {
    const content = await write("fire.verdict", { lv: "4711", job: "job-4711", key: 1765000000, order: "job-4711,job-0815", text: "4711", phase: "FIRING" });
    expect(content).not.toContain("4711");
    expect(content).not.toContain("0815");
    const line = JSON.parse(content) as Record<string, string>;
    expect(line.lv).toMatch(/^k[0-9a-f]{8}$/);
    expect(line.order?.split(",")[0]).toBe(line.job);
    expect(line.text).toBe("other");
  });

  test("GP60 F3: Auftrags-ID in `by` (session.scheduled-renewal-aborted) und Kennungen in Klassenfeldern → nie im Klartext", async () => {
    const jobA = "job-3f2a9c41-7b1e-4d2a-9c3e-5a6b7c8d9e0f";
    const jobB = "job-0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
    const content = await write("session.scheduled-renewal-aborted", {
      job: jobA, by: jobB, cause: "protection-active",
      reason: "3f2a9c41-7b1e-4d2a-9c3e-5a6b7c8d9e0f", details: "a4b5c6d7e8f90123", detail: jobB, owner: jobA, runId: "run-77", holder: jobB,
    });
    for (const secret of [jobA, jobB, "3f2a9c41", "0b1c2d3e", "a4b5c6d7e8f90123", "run-77"]) expect(content).not.toContain(secret);
    const line = JSON.parse(content) as Record<string, string>;
    expect(line.by).toMatch(/^k[0-9a-f]{8}$/);
    expect(line.holder).toBe(line.by);
    expect(line.owner).toBe(line.job);
    expect(line).toMatchObject({ cause: "protection-active", reason: "other", details: "other", detail: "other" });
  });

  test("Kurzschlüssel: gleich innerhalb eines Starts, verschieden zwischen Starts", () => {
    const a = pseudonymizer();
    const b = pseudonymizer();
    expect(a("4711")).toBe(a("4711"));
    expect(a("4711")).not.toBe(a("4712"));
    expect(a("4711")).not.toBe(b("4711"));
  });

  test("classText und fileFields: Klassenwörter und kurze Listen bleiben, alles andere wird other bzw. fällt weg", () => {
    expect(classText("net::ERR_NAME_NOT_RESOLVED")).toBe("net::ERR_NAME_NOT_RESOLVED");
    expect(classText("trip-default, ntp-failed")).toBe("trip-default,ntp-failed");
    expect(classText("eine Meldung")).toBe("other");
    expect(classText("/kdcs/a/b")).toBe("other");
    expect(classText("9001")).toBe("other");
    expect(classText("job-1")).toBe("other");
    expect(classText("deadbeefdeadbeef")).toBe("other");
    expect(classText("ok,3f2a9c41-7b1e-4d2a-9c3e-5a6b7c8d9e0f")).toBe("other");
    expect(classText("protection-active")).toBe("protection-active");
    expect(fileFields({ count: Number.NaN, ok: true, lease: null }, pseudonymizer())).toEqual({ count: null, ok: true, lease: null });
    expect(fileFields("kein Objekt", pseudonymizer())).toEqual({});
  });

  test("appLogger: auch der Produktweg schreibt nur über die Grenze (lv nie im Klartext in der Datei)", async () => {
    const dir = fresh();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { logger, dir: logDir } = appLogger(dir, at("2026-12-06T01:20:00.000Z"));
    logger.log("fire.verdict", { lv: "4711", error: `Fehler bei ${mark}` });
    await settle();
    const [file] = readdirSync(logDir).filter(isLogFileName);
    const content = readFileSync(join(logDir, file!), "utf8");
    expect(content).not.toContain("4711");
    expect(content).not.toContain(mark);
  });

  test("LB-VORLAUF (04 §4.4 Punkt 6): fire.finished kommt mit allen Messwerten in die Datei (Felder per Spread geloggt)", async () => {
    const dir = fresh();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { logger, dir: logDir } = appLogger(dir, at("2026-12-10T01:20:00.000Z"));
    const timing = {
      arrivalOffset: -2, lpisOffset: 0.25, firstSendAt: 998, firstSendLpis: 998.25, firstAnswerAt: 1006, firstAnswerLpis: 1006.25,
      firstResponseTime: 8, firstAnswerState: "open", anchorAt: 1000.02, anchorLpis: 1000.27, firstAnswerBeforeAnchor: false, clickAt: 1006.001, clickLpis: 1006.251, timeToClick: 0.001, clickResponseTime: 0.4,
    };
    logger.log("fire.finished", { kind: "REGISTERED", loads: 1, clicks: 1, ...timing });
    await settle();
    const [file] = readdirSync(logDir).filter(isLogFileName);
    const line = readFileSync(join(logDir, file!), "utf8").split("\n").map((text) => text.trim()).filter(Boolean)
      .map((text) => JSON.parse(text) as Record<string, unknown>).find((entry) => entry.event === "fire.finished");
    expect(line).toMatchObject({ ...timing, kind: "REGISTERED", loads: 1, clicks: 1 });
  });

  test("statisch: jedes im Code geloggte Feld steht in der Positivliste oder ist ausdrücklich ausgeschlossen", () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const files = (readdirSync(join(root, "src"), { recursive: true }) as string[])
      .filter((file) => /\.(ts|cts|tsx)$/.test(file)).map((file) => join("src", file));
    const found = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      for (const match of source.matchAll(/\blog\(\s*"[a-z][^"]*"\s*,\s*\{/g)) {
        let depth = 0;
        let end = match.index + match[0].length - 1;
        for (; end < source.length; end++) {
          if ("{([".includes(source[end]!)) depth++;
          if ("})]".includes(source[end]!)) depth--;
          if (depth === 0) break;
        }
        let part = "";
        depth = 0;
        const parts: string[] = [];
        for (const char of source.slice(match.index + match[0].length, end)) {
          if ("{([".includes(char)) depth++;
          if ("})]".includes(char)) depth--;
          if (char === "," && depth === 0) { parts.push(part); part = ""; } else part += char;
        }
        parts.push(part);
        for (const entry of parts.map((text) => text.trim()).filter((text) => text !== "" && !text.startsWith("..."))) {
          const name = /^"?([A-Za-z_$][\w$]*)"?/.exec(entry)?.[1];
          if (name !== undefined) found.add(name);
        }
      }
    }
    expect(found.size).toBeGreaterThan(80);
    const known = new Set([...fileFieldNames, ...excludedFileFields]);
    expect([...found].filter((name) => !known.has(name)).sort()).toEqual([]);
  });
});
