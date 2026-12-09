/**
 * Laufzeitprüfung des IPC-Vertrags (D-179, OR-SHELL §5, UI-3-H4): Jede Nachricht der Oberfläche an den Hauptprozess und
 * jedes Ereignis zurück wird gegen die Typen aus `app-bridge.ts` geprüft. Unbekannte Typen, fehlende oder zusätzliche
 * Felder, Accessor-Eigenschaften, fremde Prototypen und Symbol-Schlüssel werden abgelehnt (geschlossenes Schema).
 * Die Guards dienen auch dem Store beim Lesen (OR-SHELL §4).
 */
import { arrivalOffsetIssue, clockWarningLevels, type ClockWarning } from "../core/clock/clock-math.js";
import { attentionReasons, jobOutcomes, jobPhases } from "../core/engine/job-machine.js";
import { fireLastAnswers, type Result } from "../core/ports.js";
import {
  alarmSounds, appCommandTypes, appEventTypes, endReasons, planLimits, powerCodes, type AppCommands, type AppCommandType, type AppEvent,
  type PlanView,
} from "./app-bridge.js";

type Guard<T> = (value: unknown) => value is T;
type Guards = Readonly<Record<string, Guard<unknown>>>;
type Fields<S extends Guards> = { readonly [K in keyof S]: S[K] extends Guard<infer T> ? T : never };

function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function shape<S extends Guards, O extends Guards = Record<never, never>>(
  required: S,
  optional?: O,
): Guard<Fields<S> & Partial<Fields<O>>> {
  return (value): value is Fields<S> & Partial<Fields<O>> => {
    if (!record(value) || !Object.keys(required).every((key) => Object.hasOwn(value, key))) {
      return false;
    }
    return Reflect.ownKeys(value).every((key) => {
      if (typeof key !== "string") {
        return false;
      }
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !("value" in property)) {
        return false;
      }
      const validate = Object.hasOwn(required, key)
        ? required[key]
        : optional && Object.hasOwn(optional, key) ? optional[key] : undefined;
      return validate?.(property.value) === true;
    });
  };
}

function oneOf<const T extends readonly string[]>(...options: T): Guard<T[number]> {
  return (value): value is T[number] => typeof value === "string" && options.some((option) => option === value);
}

function list<T>(validate: Guard<T>): Guard<readonly T[]> {
  return (value): value is readonly T[] => {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) {
      return false;
    }
    for (let index = 0; index < value.length; index++) {
      const property = Object.getOwnPropertyDescriptor(value, index);
      if (!property || !("value" in property) || !validate(property.value)) {
        return false;
      }
    }
    return true;
  };
}

function selected<T>(validate: Guard<T>): Guard<readonly T[]> {
  const array = list(validate);
  return (value): value is readonly T[] => array(value) && value.length > 0 && new Set(value).size === value.length;
}

function nullable<T>(validate: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || validate(value);
}

const text = (value: unknown): value is string => typeof value === "string";
/** Freitext mit Obergrenze (Planpunkt-Name, LPIS-Originaltext AC-09); nie unbegrenzt in den Renderer. */
const shortText = (value: unknown): value is string => text(value) && value.length <= 2000;
const boolean = (value: unknown): value is boolean => typeof value === "boolean";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const duration = (value: unknown): value is number => finite(value) && value >= 0;
const count = (value: unknown): value is number => duration(value) && Number.isSafeInteger(value);
const id = (value: unknown): value is string => text(value) && /^[a-z\d][a-z\d._-]{0,127}$/i.test(value);
const lv = (value: unknown): value is string => text(value) && /^\d{1,4}$/.test(value);
const empty = shape({});
const byId = shape({ id });

const phase = oneOf(...jobPhases);
const outcome = oneOf(...jobOutcomes);
const attentionReason = oneOf(...attentionReasons);
const level = oneOf("info", "result", "alarm");
const clockWarning = oneOf(...(Object.keys(clockWarningLevels) as ClockWarning[]));
const waitlist = oneOf("firstChoice", "none");
const sessionPhase = oneOf("UNKNOWN", "LOGGED_IN", "LOGGED_OUT", "LOGGING_IN", "INTERACTIVE_REQUIRED");
const position = shape({ position: count, total: count });

/** GP24 G1 / GP32 F4: Zeitpunkt (Unix-Sekunden) im darstellbaren Datumsbereich, sonst wirft die Datumsausgabe. */
const instant = (value: unknown): value is number => duration(value) && value <= planLimits.maxInstantSec;
/** LB-VORLAUF (D-346): Vorlauf je Auftrag nur im Bereich des Kerns (`arrivalOffsetIssue`), sonst ungültige Nutzlast. */
const arrivalOffset = (value: unknown): value is number => finite(value) && arrivalOffsetIssue(value) === null;
const jobDraft = shape({ sppId: id, groups: selected(lv), waitlist, opensAt: nullable(instant) }, { arrivalOffset: nullable(arrivalOffset) });

const commands = {
  "app.snapshot": empty,
  "job.create": shape({ draft: jobDraft }),
  "job.update": shape({ id, draft: jobDraft }),
  "job.delete": byId,
  // D-250: nur ID und gezeigte Fassung; zusätzliche Felder (Token, „confirmed“) lehnt das geschlossene Objekt ab.
  "job.arm": shape({ id }, { revision: count }),
  "job.disarm": byId,
  "job.stop": byId,
  "job.runNow": byId,
  "session.openLogin": empty,
  "plan.load": empty,
  "alarm.acknowledge": shape({ jobId: nullable(id) }),
  "alarm.test": empty,
  "app.openLogFolder": empty,
} as const satisfies Readonly<Record<AppCommandType, Guard<unknown>>>;

const jobView = shape({
  id,
  sppId: id,
  title: shortText,
  groups: list(lv),
  waitlist,
  opensAt: nullable(instant),
  opensAtSource: nullable(oneOf("page", "manual")),
  phase,
  immediate: boolean,
  // PR-31 M1: nur geschlossene Kurzwerte des Kerns, nie freier Text (z. B. ein Fehlertext mit Session-Pfad).
  attention: nullable(shape({ reason: attentionReason, details: nullable(id) })),
  outcome: nullable(shape(
    { outcome, lv: nullable(lv), position: nullable(position), alert: nullable(shortText) },
    // PR-44 M2: geschlossener Grund eines GAVE_UP (optional: ältere Stände ohne Grund zeigen „Nicht angemeldet“).
    { endReason: nullable(oneOf(...endReasons)) },
  )),
  lastNotice: nullable(shape({ level, code: id })),
  hints: list(oneOf("too-close", "opening-full", "synthetic-signature")),
}, { revision: count, arrivalOffset: nullable(arrivalOffset) });
const sessionView = shape({ phase: sessionPhase, since: nullable(duration) }, { renewal: oneOf("interactive-required") });
const clockPayload = shape({
  measuredAt: duration, warnings: list(clockWarning), visible: list(clockWarning), alarm: boolean,
});
const clockView = shape({
  measuredAt: nullable(duration), warnings: list(clockWarning), visible: list(clockWarning), alarm: boolean,
  serverOffset: nullable(finite),
});
const limitsView = shape({
  maxJobsPerOpening: count, openings: list(shape({ opensAt: duration, jobs: count })),
});
/** GP24 G1: Liste mit Obergrenze. */
function bounded<T>(validate: Guard<T>, max: number): Guard<readonly T[]> {
  const array = list(validate);
  return (value): value is readonly T[] => Array.isArray(value) && value.length <= max && array(value);
}
const planView = shape({
  fetchedAt: instant,
  planPoints: bounded(shape({
    sppId: id, title: shortText, opensAt: nullable(instant),
    groups: bounded(shape({ lv, free: nullable(count), capacity: nullable(count), waitlist: nullable(count) }), planLimits.groupsPerPoint),
  }), planLimits.planPoints),
});
/** GP24 G1: derselbe Guard für den Host, bevor ein geladener Plan übernommen wird. */
export const isPlanView: Guard<PlanView> = planView;
const snapshot = shape({ jobs: list(jobView), session: sessionView, clock: clockView, limits: limitsView, plan: nullable(planView) });
const notifyPayload = shape({ source: oneOf("job", "session", "opening"), jobId: nullable(id), level, code: id });
const finishedPayload = shape({
  jobId: id, outcome, lv: nullable(lv), alert: nullable(shortText), clockWarnings: list(clockWarning),
}, { position: nullable(position), lastAnswer: oneOf(...fireLastAnswers) });

const events = {
  "job.changed": shape({ job: jobView }),
  "job.removed": byId,
  notify: shape({ notice: notifyPayload }),
  "job.finished": shape({ result: finishedPayload }),
  "clock.changed": shape({ clock: clockPayload, serverOffset: nullable(finite) }),
  "session.changed": shape({ session: sessionView }),
  "limits.changed": shape({ limits: limitsView }),
  "plan.updated": shape({ plan: planView }),
  "alarm.sound": shape({ sound: nullable(oneOf(...alarmSounds)) }),
  "power.changed": shape({ kind: oneOf("show", "clear"), code: oneOf(...powerCodes) }),
} as const satisfies Readonly<Record<AppEvent["type"], Guard<unknown>>>;

/** Antworten der Befehle (Erfolgsfall), damit auch der Rückweg nur Vertragsdaten trägt. */
const replies = {
  "app.snapshot": snapshot,
  "job.create": jobView,
  "job.update": jobView,
  "job.delete": byId,
  "job.arm": jobView,
  "job.disarm": jobView,
  "job.stop": jobView,
  "job.runNow": jobView,
  "session.openLogin": sessionView,
  "plan.load": planView,
  "alarm.acknowledge": empty,
  "alarm.test": empty,
  "app.openLogFolder": empty,
} as const satisfies Readonly<Record<AppCommandType, Guard<unknown>>>;

export type IpcCommand = { [C in AppCommandType]: { readonly type: C; readonly payload: AppCommands[C]["payload"] } }[AppCommandType];
export type IpcEvent = AppEvent;
export type IpcValidationError = "invalid-envelope" | "unknown-type" | "invalid-payload";

// Typprüfung: Guards und App-Bridge-Typen stimmen in beide Richtungen überein (sonst bricht `tsc`).
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Guarded<G> = G extends Guard<infer T> ? T : never;
type CommandsMatch = { [C in AppCommandType]: Mutual<Guarded<(typeof commands)[C]>, AppCommands[C]["payload"]> }[AppCommandType];
type RepliesMatch = { [C in AppCommandType]: Mutual<Guarded<(typeof replies)[C]>, AppCommands[C]["reply"]> }[AppCommandType];
type EventsMatch = {
  [E in AppEvent["type"]]: Mutual<{ readonly type: E } & Guarded<(typeof events)[E]>, Extract<AppEvent, { type: E }>>
}[AppEvent["type"]];
export const contractMatches: [CommandsMatch, RepliesMatch, EventsMatch] extends [true, true, true] ? true : never = true;

/** Liest eine Eigenschaft nur als eigenen Datenwert (kein Getter, kein Prototyp). */
function own(message: Record<string, unknown>, key: string): { value: unknown } | null {
  const property = Object.getOwnPropertyDescriptor(message, key);
  return property && "value" in property ? { value: property.value } : null;
}

/** Befehl der Oberfläche: `{ type, payload }`, sonst nichts. */
export function validateCommand(message: unknown): Result<IpcCommand, IpcValidationError> {
  try {
    if (!record(message) || Reflect.ownKeys(message).length !== 2) {
      return { ok: false, error: "invalid-envelope" };
    }
    const type = own(message, "type");
    const payload = own(message, "payload");
    if (!type || !payload || !text(type.value)) {
      return { ok: false, error: "invalid-envelope" };
    }
    if (!Object.hasOwn(commands, type.value)) {
      return { ok: false, error: "unknown-type" };
    }
    const commandType = type.value as AppCommandType;
    if (!commands[commandType](payload.value)) {
      return { ok: false, error: "invalid-payload" };
    }
    return { ok: true, value: { type: commandType, payload: payload.value } as IpcCommand };
  } catch {
    return { ok: false, error: "invalid-envelope" };
  }
}

/** Ereignis an die Oberfläche: `{ type, …Felder }` nach `AppEvent`. */
export function validateEvent(message: unknown): Result<IpcEvent, IpcValidationError> {
  try {
    if (!record(message)) {
      return { ok: false, error: "invalid-envelope" };
    }
    const type = own(message, "type");
    if (!type || !text(type.value)) {
      return { ok: false, error: "invalid-envelope" };
    }
    if (!Object.hasOwn(events, type.value)) {
      return { ok: false, error: "unknown-type" };
    }
    const eventType = type.value as AppEvent["type"];
    const rest: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(message)) {
      if (typeof key !== "string") {
        return { ok: false, error: "invalid-payload" };
      }
      if (key !== "type") {
        const value = own(message, key);
        if (!value) {
          return { ok: false, error: "invalid-payload" };
        }
        rest[key] = value.value;
      }
    }
    if (!events[eventType](Object.assign({}, rest))) {
      return { ok: false, error: "invalid-payload" };
    }
    return { ok: true, value: message as unknown as IpcEvent };
  } catch {
    return { ok: false, error: "invalid-envelope" };
  }
}

/** Erfolgsantwort eines Befehls gegen den Vertrag prüfen (Rückweg Main → Renderer). */
export function validateReply<C extends AppCommandType>(type: C, value: unknown): value is AppCommands[C]["reply"] {
  try {
    return replies[type](value);
  } catch {
    return false;
  }
}

/** Gemeinsame Bausteine für den Store (OR-SHELL §4: Prüfung beim Lesen über diese Guards). */
export const guards = {
  record, shape, oneOf, list, nullable, text, shortText, boolean, finite, duration, count, id, lv, instant,
  phase, outcome, attentionReason, position, jobDraft, arrivalOffset, endReason: oneOf(...endReasons),
} as const;

export { appCommandTypes, appEventTypes };
export type { Guard };
