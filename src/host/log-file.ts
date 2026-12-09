import { createHmac, randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, unlinkSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { appHostConfig } from "../core/config.js";
import { safeLogger } from "../core/engine/safe-logger.js";
import type { Logger } from "../core/ports.js";

/**
 * LB-OBS1 (D-284): Engine-Ereignisse zusätzlich als JSON-Zeilen in einer Datei je Start (`platzhirsch-<UTC>.jsonl`), Zeilen `{time, event, …}`.
 * Nur Node-Bordmittel, keine Abhängigkeit (Regel 3). Ein Dateifehler macht das Datei-Log still, wirft nie (L5).
 *
 * LB-OBS1-N1 (GP59 F1–F3): An der Dateigrenze gilt eine **Positivliste** (`fileFields`), keine Muster-Entfernung. Der
 * Logger von `createLogFile` schreibt nur über diese Grenze; einen rohen Schreibweg gibt es nicht.
 */
export interface LogFile {
  readonly logger: Logger;
  readonly dir: string;
  /** Pfad der Datei dieses Starts; `null`, wenn sie nicht angelegt werden konnte. */
  readonly file: string | null;
  close(): Promise<void>;
}

export interface LogFileOptions {
  readonly dir: string;
  readonly now: () => Date;
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}

const prefix = "platzhirsch-";
const suffix = ".jsonl";

export function isLogFileName(name: string): boolean {
  return name.startsWith(prefix) && name.endsWith(suffix);
}

/**
 * GP59 F1–F3: Feldgrenze der Log-Datei. Nur Feldnamen dieser Liste; jeder Wert nur als Zahl, Wahrheitswert, `null`
 * oder Klassen-Text (`classText`). Objekte, Listen, Fehlerobjekte und `toJSON` fallen weg (F1). Freitext wird zu
 * `other`, auch in `error`/`cause`/`details` (F2). Kennungen (`lv`, Auftrag, Öffnungsschlüssel) nur als Kurzschlüssel
 * je Start (`pseudonym`), nie im Klartext (F3). Unbekannte Felder fallen weg und werden nur gezählt (`dropped`).
 */
// GP60 F3: auch `by` (Auftrag, der eine Lease abbricht) und vorsorglich jede Auftrags-/Laufkennung unter anderem Namen.
// LB-VORLAUF: `other` = anderer Auftrag derselben Öffnung (scheduler.arrival-mismatch).
const keyedFields = new Set(["lv", "job", "key", "order", "group", "groups", "sppId", "id", "by", "owner", "jobId", "runId", "holder", "other"]);
// Als Text mit Leerzeichen, nicht als Liste von Literalen: Der Import-Sperrtest (R5) hielte das Feld „from“ in
// Anführungszeichen sonst für ein Importziel.
const classFields = new Set(`
  aborted accepted action at attached attempt blocked blocking budget budgetMs burst cause changed clicked
  clicks code context count current deadline detail details dt end epoch error estimate estimated event evidence
  evidenceEpoch expected fallback file fireAt from hooks httpSamples inWindow jobs kept kind late lateness lease
  limit loads maxBytes method mode n note now ntpSamples offset ok opensAt outcome over page pageClass
  participants partition phase problems proposed purpose rank reason remaining renewal replacements reported
  reports requested resourceType result run runs sender severity sinceLast source start started status steps
  stop target text to total trip ttl type uncertainty warnings wasEnd wasStart
  anchor anchorArrivalOffset arrivalOffset issue own theirs
  lpisOffset firstSendAt firstSendLpis firstAnswerAt firstAnswerLpis firstResponseTime firstAnswerState
  clickAt clickLpis timeToClick clickResponseTime anchorAt anchorLpis firstAnswerBeforeAnchor
`.trim().split(/\s+/));
/** Felder, die der Code loggt, die aber nie in die Datei gehören (vollständige Adresse). */
export const excludedFileFields: readonly string[] = ["fireUrl"];
export const fileFieldNames: readonly string[] = [...keyedFields, ...classFields];

/** Ein Klassenwort (`net::ERR_ABORTED`, `logout-document`, `TimeoutError`) beginnt mit einem Buchstaben, ohne Leerzeichen. */
const classWord = /^[A-Za-z][A-Za-z0-9]*(?:(?:-|_|\.|::?)[A-Za-z0-9]+)*$/;
const eventName = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;

/**
 * GP60 F3: Wörter, die wie eine Kennung aussehen (`job-…`, UUID, Hex-Folge ab 16 Zeichen), sind nie eine Klasse – auch
 * nicht unter einem Klassenfeld.
 */
const identifierLike = /^job-|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}/i;

/** Klassen-Text: ein Wort oder eine kurze Liste von Wörtern (`,`/`;`); alles andere ist Freitext → `other`. */
export function classText(value: string): string {
  const words = value.split(/\s*[,;]\s*/);
  return value.length <= 200 && words.length <= 16 &&
    words.every((word) => word.length <= 64 && classWord.test(word) && !identifierLike.test(word))
    ? words.join(",")
    : "other";
}

/** Kurzschlüssel je Start: gleiche Kennung → gleicher Schlüssel innerhalb einer Datei, nie umkehrbar oder dateiübergreifend. */
export function pseudonymizer(secret: Buffer = randomBytes(16)): (value: string) => string {
  return (value) => `k${createHmac("sha256", secret).update(value).digest("hex").slice(0, 8)}`;
}

export function fileFields(fields: unknown, pseudonym: (value: string) => string): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (fields === null || typeof fields !== "object") return out;
  let dropped = 0;
  for (const [name, value] of Object.entries(fields as Record<string, unknown>)) {
    const keyed = keyedFields.has(name);
    if (!keyed && !classFields.has(name)) {
      dropped++;
    } else if (value === null || typeof value === "boolean") {
      out[name] = value;
    } else if (typeof value === "number") {
      out[name] = keyed ? pseudonym(String(value)) : Number.isFinite(value) ? value : null;
    } else if (typeof value === "string") {
      out[name] = keyed ? value.split(",").filter((part) => part !== "").map(pseudonym).join(",") : classText(value);
    } else {
      dropped++;
    }
  }
  if (dropped > 0) out.dropped = dropped;
  return out;
}

export function createLogFile(options: LogFileOptions): LogFile {
  const pseudonym = pseudonymizer();
  const maxFiles = Math.max(1, options.maxFiles ?? appHostConfig.logMaxFiles);
  const maxBytes = options.maxBytes ?? appHostConfig.logMaxBytes;
  let stream: WriteStream | null = null;
  let file: string | null = null;
  try {
    mkdirSync(options.dir, { recursive: true });
    // Platz für die neue Datei: die ältesten fallen weg (Namen sind nach UTC-Zeit sortierbar).
    const existing = readdirSync(options.dir).filter(isLogFileName).sort();
    for (const name of existing.slice(0, Math.max(0, existing.length - (maxFiles - 1)))) {
      try {
        unlinkSync(join(options.dir, name));
      } catch {
        // eine nicht löschbare alte Datei verhindert das neue Log nicht
      }
    }
    file = join(options.dir, `${prefix}${options.now().toISOString().replace(/[:.]/g, "-")}${suffix}`);
    stream = createWriteStream(file, { flags: "a" });
    stream.on("error", () => {
      stream = null;
    });
  } catch {
    stream = null;
    file = null;
  }
  let written = 0;
  let full = false;
  const write = (line: string) => {
    if (stream === null) return;
    stream.write(line);
    written += Buffer.byteLength(line);
  };
  const logger: Logger = {
    log: (event, fields) => {
      if (stream === null || full) return;
      // GP59 F1: Ereignisname und Felder nur über die Grenze. `time` ist die Schreibzeit; ein Feld `event` der Quelle
      // heißt in der Datei `eventType`, damit es den Ereignisnamen nie überschreibt.
      const name = typeof event === "string" && event.length <= 80 && eventName.test(event) ? event : "log.invalid-event";
      const { event: eventType, ...rest } = fileFields(fields, pseudonym);
      const line = `${JSON.stringify({ time: options.now().toISOString(), event: name, ...rest, ...(eventType === undefined ? {} : { eventType }) })}\n`;
      const closing = `${JSON.stringify({ time: options.now().toISOString(), event: "log.limit-reached", maxBytes })}\n`;
      if (written + Buffer.byteLength(line) + Buffer.byteLength(closing) > maxBytes) {
        full = true;
        write(closing);
        return;
      }
      write(line);
    },
  };
  return {
    logger,
    dir: options.dir,
    file,
    close: () => new Promise((resolve) => {
      const open = stream;
      stream = null;
      if (open === null) {
        resolve();
        return;
      }
      open.end(() => resolve());
    }),
  };
}

/** Mehrere Logger hintereinander; ein werfender verliert nur seinen Eintrag. */
export function teeLogger(...loggers: readonly Logger[]): Logger {
  return {
    log: (event, fields) => {
      for (const logger of loggers) {
        try {
          logger.log(event, fields);
        } catch {
          // bewusst still (L5): der andere Logger schreibt weiter
        }
      }
    },
  };
}

/** Konsole des Hauptprozesses: eine JSON-Zeile je Ereignis. */
export const consoleLogger: Logger = {
  log: (event, fields) => console.log(JSON.stringify({ event, ...(fields ?? {}) })),
};

/**
 * LB-OBS1 (D-284): Logger des Produktstarts: Konsole und Datei unter `userData/logs/`, beide hinter **einer**
 * P-003-Bereinigung (`safeLogger`: keine Adressen, Pfade, Query-Werte) und der Nicht-Wurf-Garantie.
 */
export function appLogger(userData: string, now: () => Date = () => new Date()): { readonly logger: Logger; readonly dir: string } {
  const file = createLogFile({ dir: join(userData, "logs"), now });
  return { logger: safeLogger(teeLogger(consoleLogger, file.logger))!, dir: file.dir };
}

/** LB-OBS1: Log-Ordner im Dateimanager öffnen; `false`, wenn das System ihn nicht öffnen kann (laut in der Oberfläche). */
export function openFolder(shell: { openPath(path: string): Promise<string> }, dir: string): () => Promise<boolean> {
  return async () => {
    try {
      return (await shell.openPath(dir)) === "";
    } catch {
      return false;
    }
  };
}
