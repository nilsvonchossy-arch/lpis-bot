import { OpeningBinding, OpeningRegister } from "../../src/core/engine/opening-binding.js";
import { RequestGate, type CourseTarget, type GateOptions, type SessionView } from "../../src/core/engine/request-gate.js";
import { openingKey, type OpeningKey, type SessionBrake } from "../../src/core/engine/session-brake.js";
import type { Clock, Logger, PageAdapter } from "../../src/core/ports.js";

/** Session, deren Epoche immer gilt (Gate-Tests ohne Session-Wechsel). */
export const alwaysCurrent: SessionView = { isCurrent: () => true };

/** Kurs-Ziel für Gate-Tests (URL und Epoche). */
export const course = (url = "u", epoch = 0): CourseTarget => ({ url, epoch });

/**
 * Gate für Tests (LB-51): Bindung an `key` (Standard `opens:<fireAt>`) mit Zählfenster um `fireAt` und festem Anker bei
 * `fireAt`. Ohne `fireAt` ist die Bindung offen (unbekannte Öffnung): kein Fenster, keine Bremse, nur Vorbereitung.
 */
export function boundGate(page: PageAdapter, clock: Clock, options: {
  readonly fireAt?: number;
  readonly key?: OpeningKey;
  readonly anchor?: boolean;
  readonly logger?: Logger;
  readonly onCrash?: () => PageAdapter | null;
  readonly brake?: { readonly brake: SessionBrake; readonly jobId: string };
  readonly session?: SessionView;
  readonly register?: OpeningRegister;
  readonly stopped?: () => boolean;
} = {}) {
  const register = options.register ?? new OpeningRegister(clock, options.logger);
  const { fireAt } = options;
  const binding = fireAt === undefined
    ? new OpeningBinding(register)
    : new OpeningBinding(register, options.key ?? openingKey(fireAt, "job"), fireAt);
  if (fireAt !== undefined && options.anchor !== false) {
    binding.fix(fireAt);
  }
  const gateOptions: GateOptions = {
    session: options.session ?? alwaysCurrent,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.onCrash ? { onCrash: options.onCrash } : {}),
    ...(options.brake ? { brake: options.brake } : {}),
    ...(options.stopped ? { stopped: options.stopped } : {}),
  };
  return { gate: new RequestGate(page, clock, binding, gateOptions), binding, register };
}

/** Gate mit Anker „jetzt“ (Tests mit echter Uhr, die ab sofort laden und klicken). */
export const openGate = (page: PageAdapter, clock: Clock, options: Parameters<typeof boundGate>[2] = {}) =>
  boundGate(page, clock, { fireAt: clock.now(), ...options }).gate;
