import type { Result } from "../core/ports.js";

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
const boolean = (value: unknown): value is boolean => typeof value === "boolean";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const duration = (value: unknown): value is number => finite(value) && value >= 0;
const count = (value: unknown): value is number => duration(value) && Number.isSafeInteger(value);
const id = (value: unknown): value is string => text(value) && /^[a-z\d][a-z\d._-]{0,127}$/i.test(value);
const lv = (value: unknown): value is string => text(value) && /^\d{1,4}$/.test(value);
const empty = shape({});
const byId = shape({ id });
const byIds = shape({ ids: selected(id) });

const jobFields = {
  programId: id,
  sppId: id,
  groups: selected(lv),
  policy: shape({ waitlist: oneOf("firstChoice", "inOrder", "none") }, { preferSeatOverWaitlist: boolean }),
};
const jobOptions = { opensAt: nullable(duration) };
const existingJob = shape({ ...jobFields, id }, jobOptions);
const settings = shape({}, {
  language: oneOf("de", "en"),
  theme: oneOf("light", "dark", "system"),
  autoStart: boolean,
  notifications: shape({}, { sound: boolean, os: boolean, push: boolean }),
  overrides: shape({}, {
    safetyMargin: duration,
    keepaliveEvery: (value: unknown): value is number => finite(value) && value >= 120,
  }),
});

const commands = {
  "session.openLogin": empty,
  "session.logout": empty,
  "session.status": empty,
  "plan.refresh": empty,
  "plan.get": empty,
  "job.create": shape(jobFields, jobOptions),
  "job.update": existingJob,
  "job.delete": existingJob,
  "job.list": empty,
  "job.arm": byId,
  "job.disarm": byId,
  "job.runNow": byId,
  "run.check": byIds,
  "run.dry": byIds,
  "clock.measure": empty,
  "settings.get": empty,
  "settings.update": settings,
  "notify.test": empty,
  "diagnostics.export": shape({ includeHtml: boolean }),
  "data.deleteAll": empty,
} as const;

const outcomes = [
  "REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED", "GAVE_UP", "UNCLEAR", "MISSED", "NEEDS_ATTENTION",
] as const;
const groupRow = {
  lv,
  free: nullable(count),
  button: nullable(shape({
    action: oneOf("register", "waitlist", "unregister", "leave-waitlist"), label: text, enabled: boolean,
  })),
};
const scalar = (value: unknown): value is string | number | boolean | null =>
  value === null || text(value) || finite(value) || boolean(value);
const logFields = (value: unknown): value is Readonly<Record<string, string | number | boolean | null>> =>
  record(value) && Reflect.ownKeys(value).every((key) => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    return id(key) && property !== undefined && "value" in property && scalar(property.value);
  });

const events = {
  "session.changed": shape({
    state: oneOf("UNKNOWN", "LOGGED_IN", "LOGGED_OUT", "LOGGING_IN", "INTERACTIVE_REQUIRED"), since: duration,
  }, { user: text }),
  "plan.updated": shape({
    programs: list(shape({ id, name: text })),
    planPoints: list(shape({ programId: id, sppId: id, type: text, name: text, depth: count })),
    groups: list(shape({ ...groupRow, sppId: id }, {
      title: text, teachers: list(text), capacity: count, opensAt: nullable(duration),
    })),
    fetchedAt: duration,
  }),
  "job.changed": shape({
    id,
    state: oneOf("DRAFT", "READY", "ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "WATCHING", "ENDED", ...outcomes),
    message: text,
    groups: list(shape(groupRow)),
  }),
  "run.timeline": shape({
    runId: id, event: shape({ kind: id, at: duration }, { message: text, fields: logFields }),
  }),
  "run.finished": shape({
    runId: id, results: list(shape({
      jobId: id, state: oneOf("CHECKED", ...outcomes),
    }, { lv, message: text, waitlistPosition: count })),
  }),
  "clock.changed": shape({
    offset: finite, uncertainty: duration, trip: duration, source: oneOf("ntp", "web", "local"), at: duration,
  }),
  notice: shape({ level: oneOf("info", "result", "warn", "alarm"), text }, { action: id }),
  "update.status": shape({ available: boolean, version: nullable(text), notes: text }),
} as const;

type Message<S extends Guards> = {
  [K in keyof S]: { readonly type: K; readonly payload: Fields<S>[K] };
}[keyof S];

export type IpcCommand = Message<typeof commands>;
export type IpcEvent = Message<typeof events>;
export type IpcValidationError = "invalid-envelope" | "unknown-type" | "invalid-payload";

function validateEnvelope<S extends Guards>(schemas: S, message: unknown): Result<Message<S>, IpcValidationError> {
  try {
    if (!record(message) || Reflect.ownKeys(message).length !== 2) {
      return { ok: false, error: "invalid-envelope" };
    }
    const type = Object.getOwnPropertyDescriptor(message, "type");
    const payload = Object.getOwnPropertyDescriptor(message, "payload");
    if (!type || !("value" in type) || !payload || !("value" in payload) || !text(type.value)) {
      return { ok: false, error: "invalid-envelope" };
    }
    if (!Object.hasOwn(schemas, type.value)) {
      return { ok: false, error: "unknown-type" };
    }
    if (!schemas[type.value](payload.value)) {
      return { ok: false, error: "invalid-payload" };
    }
    return { ok: true, value: { type: type.value, payload: payload.value } as Message<S> };
  } catch {
    return { ok: false, error: "invalid-envelope" };
  }
}

export function validateCommand(message: unknown): Result<IpcCommand, IpcValidationError> {
  return validateEnvelope(commands, message);
}

export function validateEvent(message: unknown): Result<IpcEvent, IpcValidationError> {
  return validateEnvelope(events, message);
}
