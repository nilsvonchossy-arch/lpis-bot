import { withoutUrls } from "./describe-error.js";
import type { Logger } from "../ports.js";

/**
 * Nicht-Wurf-Garantie am Logger-Port (R4, LB-W1-GP2): Protokollierung darf Klickzählung, Unknown-Ergebnis und Alarm
 * nie unterbrechen (L5). Ein werfender Logger verliert nur den Eintrag. Doppeltes Einwickeln ist harmlos.
 */
export function safeLogger(logger: Logger | undefined): Logger | undefined {
  if (!logger || wrapped.has(logger)) {
    return logger;
  }
  const safe: Logger = {
    log: (event, fields) => {
      try {
        // GP3 F2: Ein Logger kann auch eine Promise liefern; deren Ablehnung bleibt nie unbehandelt (still wie ein Wurf).
        // GP46 R4-Rest (P-003): Freitext in Feldern ohne Adressteile (Pfade, Query-Werte, vollständige Adressen).
        const result: unknown = (logger.log as (...args: Parameters<Logger["log"]>) => unknown)(event, scrubbed(fields));
        if (isThenable(result)) {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // bewusst still: der Logger ist die einzige Stelle, an der ein Fehler hier gemeldet werden könnte
      }
    },
  };
  wrapped.add(safe);
  return safe;
}

const wrapped = new WeakSet<Logger>();

function isThenable(value: unknown): value is PromiseLike<unknown> {
  try {
    return (typeof value === "object" || typeof value === "function") && value !== null &&
      typeof (value as { then?: unknown }).then === "function";
  } catch {
    return false;
  }
}

function scrubbed(fields: Parameters<Logger["log"]>[1]): Parameters<Logger["log"]>[1] {
  if (fields === undefined || fields === null || typeof fields !== "object") return fields;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = typeof value === "string" ? withoutUrls(value) : value;
  }
  return out;
}
