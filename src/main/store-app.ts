/**
 * Store der App (OR-SHELL §4, UI-3-H4, AC-14, AC-15, AC-17, AC-21). Drei Dateien in `app.getPath("userData")`:
 * - `auftraege.json`: Aufträge (Schema v1) in der Hülle von `FileStore` (`{ schemaVersion, data }`, atomar).
 * - `einstellungen.json`: Einwilligung (Version, Datum), Ton, Sprache.
 * - `verlauf.jsonl`: Ergebnisse je Lauf, angehängt, nach `historyLimit` Einträgen rotiert.
 *
 * Nie im Store (L4, AC-17, P-003): Passwörter, Cookies, Session-Pfade, `code`/`state`. Das sichert zuerst das geschlossene
 * Schema (es gibt kein Feld dafür, zusätzliche Felder werden abgelehnt), dann vor jedem Schreiben `storeLeak`.
 * Gelesen wird nur über die Guards aus `ipc-contract.ts`.
 */
import { appendFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { FileStore } from "../adapters/store-fs.js";
import type { AttentionReason, JobOutcome, JobPhase } from "../core/engine/job-machine.js";
import { sessionBaseOf } from "../core/lpis/session-path.js";
import type { Result } from "../core/ports.js";
import { guards } from "../shared/ipc-contract.js";

export const storeFiles = { jobs: "auftraege.json", settings: "einstellungen.json", history: "verlauf.jsonl" } as const;

/** Rotation des Verlaufs (OR-SHELL §4). */
export const historyLimit = 500;

/** Ein gespeicherter Auftrag: Eingabe, Scharf-Zeitpunkt und der letzte Zustand für die Wiederaufnahme (AC-14). */
export interface StoredJob {
  readonly id: string;
  readonly sppId: string;
  readonly title: string;
  readonly groups: readonly string[];
  readonly waitlist: "firstChoice" | "none";
  /** Öffnung in LPIS-Serverzeit (Unix-Sekunden); `null`, wenn keine bekannt ist. */
  readonly opensAt: number | null;
  readonly opensAtSource: "page" | "manual" | null;
  /** Zeitpunkt des Scharfschaltens (LPIS-Zeit-Schätzung); `null`, wenn nicht scharf. */
  readonly armedAt: number | null;
  readonly phase: JobPhase;
  readonly immediate: boolean;
  readonly attention: { readonly reason: AttentionReason; readonly details: string | null } | null;
  readonly outcome: {
    readonly outcome: JobOutcome;
    readonly lv: string | null;
    readonly position: { readonly position: number; readonly total: number } | null;
    readonly alert: string | null;
  } | null;
}

export interface JobsFile {
  readonly jobs: readonly StoredJob[];
}

export interface Settings {
  /** Einwilligung (AC-21): Version des Hinweistexts und Datum; `null`, solange nicht eingewilligt. */
  readonly consent: { readonly version: string; readonly at: number } | null;
  readonly sound: boolean;
  readonly language: "de" | "en";
}

export const defaultSettings: Settings = { consent: null, sound: true, language: "de" };

export interface HistoryEntry {
  readonly at: number;
  readonly jobId: string;
  readonly sppId: string;
  readonly outcome: JobOutcome;
  readonly lv: string | null;
  readonly position: { readonly position: number; readonly total: number } | null;
  /** LPIS-Originaltext (AC-09). */
  readonly alert: string | null;
}

const { shape, list, nullable, oneOf, id, lv, shortText, boolean, duration, phase, outcome, attentionReason, position } = guards;

const storedJob = shape({
  id, sppId: id, title: shortText, groups: list(lv), waitlist: oneOf("firstChoice", "none"), opensAt: nullable(duration),
  opensAtSource: nullable(oneOf("page", "manual")), armedAt: nullable(duration), phase, immediate: boolean,
  attention: nullable(shape({ reason: attentionReason, details: nullable(shortText) })),
  outcome: nullable(shape({ outcome, lv: nullable(lv), position: nullable(position), alert: nullable(shortText) })),
});
export const isJobsFile = shape({ jobs: list(storedJob) });
export const isSettings = shape({
  consent: nullable(shape({ version: id, at: duration })), sound: boolean, language: oneOf("de", "en"),
});
export const isHistoryEntry = shape({
  at: duration, jobId: id, sppId: id, outcome, lv: nullable(lv), position: nullable(position), alert: nullable(shortText),
});

/**
 * Inhaltliche Zweitprüfung vor jedem Schreiben: ein Session-Pfad (`…/kdcs/<instanz>/<session>/`) oder ein OIDC-Wert
 * (`code=`, `state=`) in irgendeinem Text. Liefert den Fundort (Pfad im Objekt, nie den Wert) oder `null`.
 */
export function storeLeak(value: unknown, path = "$"): string | null {
  if (typeof value === "string") {
    return sessionBaseOf(value) !== null || /\/kdcs\//i.test(value) || /[?&#](?:code|state|session_state|id_token)=/i.test(value)
      ? path : null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const found = storeLeak(value[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      const found = storeLeak(entry, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}

function refused(details: string): Result<never> {
  return { ok: false, error: { code: "invalid-state", details } };
}

export interface AppStore {
  readJobs(): Promise<Result<JobsFile | null>>;
  writeJobs(value: JobsFile): Promise<Result<void>>;
  readSettings(): Promise<Result<Settings>>;
  writeSettings(value: Settings): Promise<Result<void>>;
  appendHistory(entry: HistoryEntry): Promise<Result<void>>;
  readHistory(): Promise<Result<readonly HistoryEntry[]>>;
  /** „Alle Daten löschen“ (AC-17): die drei Dateien und die Daten der LPIS-Partition (`clearPartition`). */
  deleteAll(clearPartition: () => Promise<void>): Promise<Result<void>>;
}

export function createAppStore(dir: string): AppStore {
  const jobs = new FileStore<JobsFile>({ filename: join(dir, storeFiles.jobs), schemaVersion: 1, isValue: isJobsFile });
  const settings = new FileStore<Settings>({ filename: join(dir, storeFiles.settings), schemaVersion: 1, isValue: isSettings });
  const historyFile = join(dir, storeFiles.history);

  const guarded = async <T>(value: T, write: (value: T) => Promise<Result<void>>): Promise<Result<void>> => {
    const leak = storeLeak(value);
    return leak ? refused(`store-leak:${leak}`) : write(value);
  };

  const readHistory = async (): Promise<Result<readonly HistoryEntry[]>> => {
    let content: string;
    try {
      content = await readFile(historyFile, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { ok: true, value: [] };
      return { ok: false, error: { code: "io", details: "read-failed" } };
    }
    const entries: HistoryEntry[] = [];
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed: unknown = JSON.parse(line);
        // Ungültige Zeilen werden übersprungen (nicht angezeigt, nicht weitergegeben).
        if (isHistoryEntry(parsed)) entries.push(parsed);
      } catch {
        // wie oben: übersprungen
      }
    }
    return { ok: true, value: entries };
  };

  return {
    readJobs: () => jobs.read(),
    writeJobs: (value) => guarded(value, (checked) => jobs.write(checked)),
    readSettings: async () => {
      const read = await settings.read();
      return read.ok ? { ok: true, value: read.value ?? defaultSettings } : read;
    },
    writeSettings: (value) => guarded(value, (checked) => settings.write(checked)),
    appendHistory: (entry) => guarded(entry, async (checked) => {
      if (!isHistoryEntry(checked)) return refused("invalid-data");
      try {
        await appendFile(historyFile, `${JSON.stringify(checked)}\n`, { encoding: "utf8", mode: 0o600 });
        const all = await readHistory();
        if (all.ok && all.value.length > historyLimit) {
          // Rotation: die jüngsten `historyLimit` Einträge atomar zurückschreiben.
          const temporary = `${historyFile}.${randomUUID()}.tmp`;
          await writeFile(temporary, all.value.slice(-historyLimit).map((item) => `${JSON.stringify(item)}\n`).join(""),
            { encoding: "utf8", mode: 0o600, flag: "wx" });
          await rename(temporary, historyFile);
        }
        return { ok: true, value: undefined };
      } catch {
        return { ok: false, error: { code: "io", details: "write-failed" } };
      }
    }),
    readHistory,
    deleteAll: async (clearPartition) => {
      try {
        for (const name of Object.values(storeFiles)) {
          await rm(join(dir, name), { force: true });
        }
        await clearPartition();
        return { ok: true, value: undefined };
      } catch {
        return { ok: false, error: { code: "io", details: "delete-failed" } };
      }
    },
  };
}
