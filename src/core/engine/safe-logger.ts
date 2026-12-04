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
        logger.log(event, fields);
      } catch {
        // bewusst still: der Logger ist die einzige Stelle, an der ein Fehler hier gemeldet werden könnte
      }
    },
  };
  wrapped.add(safe);
  return safe;
}

const wrapped = new WeakSet<Logger>();
