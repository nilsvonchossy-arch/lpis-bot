import { createWriteStream, mkdirSync, readdirSync, unlinkSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { appHostConfig } from "../core/config.js";
import { safeLogger } from "../core/engine/safe-logger.js";
import type { Logger } from "../core/ports.js";

/**
 * LB-OBS1 (D-284): Engine-Ereignisse zusätzlich als JSON-Zeilen in einer Datei je Start (`platzhirsch-<UTC>.jsonl`).
 * Nur Node-`fs`, keine Abhängigkeit (Regel 3). Die P-003-Bereinigung macht der gemeinsame `safeLogger` davor (eine
 * Stelle für Konsole und Datei, `appLogger`). Ein Dateifehler macht das Datei-Log still, wirft nie (L5).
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

export function createLogFile(options: LogFileOptions): LogFile {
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
      const line = `${JSON.stringify({ at: options.now().toISOString(), event, ...(fields ?? {}) })}\n`;
      const closing = `${JSON.stringify({ at: options.now().toISOString(), event: "log.limit-reached", maxBytes })}\n`;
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
