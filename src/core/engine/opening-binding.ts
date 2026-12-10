import { clockConfig, engineConfig } from "../config.js";
import type { Clock, EngineEventSink, Logger } from "../ports.js";
import { describeError } from "./describe-error.js";
import { safeLogger } from "./safe-logger.js";
import type { OpeningKey } from "./session-brake.js";

/**
 * LB-51 (OR-N3 §1.1–1.3): Bindung eines Auftrags an genau eine Öffnung, Zählfenster Z und Anker A.
 *
 * - Z = [E − ε, E + ε + openingWindow) entsteht bei der Bindung mit der aktuellen Schätzung E der Öffnung (Engine-Uhr).
 *   Alle Aufträge desselben OpeningKey teilen Z (Register je Session). Z wird nie verkleinert: Eine spätere Schätzung
 *   oder ein Anker außerhalb von Z erweitert Z zur Hülle (strenger, `opening.window-widened`).
 * - A (Fensterbeginn für Burst, Takt und Feuerfrist) wird mit der FINAL_SYNC-Messung festgelegt, spätestens aber bei
 *   Z.start mit der besten Schätzung (`opening.anchor-estimated`). Danach ändert keine Messung A mehr. [A, A + 10 s) ⊆ Z.
 */
export interface CountWindow {
  readonly start: number;
  readonly end: number;
}

/** Unveränderlicher Öffnungsanker (D-128): Fensterbeginn, Ende des Budgetfensters und absolute Feuerfrist. */
export interface OpeningAnchor {
  readonly key: OpeningKey;
  readonly start: number;
  readonly windowEnd: number;
  readonly fireDeadline: number;
  /**
   * LB-VORLAUF (D-346): Ankunftsversatz, mit dem der festlegende Auftrag A berechnet hat; fehlt beim geschätzten Anker
   * (Z.start ohne Messung) und bei `fixOpen`. Spätere Aufträge übernehmen A und vergleichen ihren Wert damit.
   */
  readonly arrivalOffset?: number;
}

export function countWindowAround(estimate: number): CountWindow {
  const epsilon = engineConfig.openingUncertainty;
  return { start: estimate - epsilon, end: estimate + epsilon + engineConfig.openingWindow };
}

/**
 * Invariante zu ε (OR-N3 §1.2): Jeder Fire-Load liegt in Z, auch einer mit Sendevorlauf vor der Öffnung. Die größte
 * Abweichung des Ankers von der wahren Öffnung ist 2 × Uhrunsicherheit (Offsetfehler plus aufgeschlagene Unsicherheit,
 * `fireAtFrom`) + safetyMargin; dazu Sendevorlauf (LB-20) und Spin-Vorlauf. Leer heißt erfüllt.
 *
 * D-347 A3: Der Anker ist der Feuerzeitpunkt mit Ankunft `arrivalOffsetMax` (+20 ms); ein Vorlauf-Request startet
 * höchstens `openingSendLead + arrivalOffsetMax` vor ihm (Senden bei −3 s statt +0,02 s). Diesen Abstand deckt ε zusätzlich ab:
 * 2 × 0,5 + 0,02 + 3 + 0,02 + 0,03 = 4,07 s ≤ 4,1 s.
 */
export function openingUncertaintyProblems(
  config: { readonly openingUncertainty: number; readonly openingSendLead: number } = engineConfig,
  clock: {
    readonly maxWebUncertainty: number; readonly localUncertainty: number; readonly safetyMargin: number; readonly spinLead: number;
    readonly arrivalOffsetMax?: number;
  } = clockConfig,
): string[] {
  const clockError = 2 * Math.max(clock.maxWebUncertainty, clock.localUncertainty) + clock.safetyMargin;
  const sendBeforeAnchor = config.openingSendLead + Math.max(0, clock.arrivalOffsetMax ?? clockConfig.arrivalOffsetMax);
  const required = clockError + sendBeforeAnchor + clock.spinLead;
  const problems: string[] = [];
  if (!(Number.isFinite(config.openingUncertainty) && config.openingUncertainty >= required)) {
    problems.push(`openingUncertainty ${config.openingUncertainty} < ${required.toFixed(3)} (Uhrfehler ${clockError.toFixed(3)} + Vorlauf ${sendBeforeAnchor.toFixed(3)} + Spin ${clock.spinLead})`);
  }
  if (!(config.openingSendLead >= 0)) {
    problems.push(`openingSendLead ${config.openingSendLead} < 0`);
  }
  return problems;
}

interface Entry {
  window: CountWindow;
  estimate: number;
  anchor: OpeningAnchor | null;
}

/** Register der Öffnungen einer Session (Scheduler): Z, beste Schätzung und Anker je OpeningKey. */
export class OpeningRegister {
  private readonly entries = new Map<OpeningKey, Entry>();
  private readonly logger: Logger | undefined;

  constructor(private readonly clock: Pick<Clock, "now">, logger?: Logger, private readonly sink?: EngineEventSink) {
    this.logger = safeLogger(logger);
  }

  /** OR-N3 §1.8, PR-24 H5: laut und weiter, auch für den Nutzer (Sink, Info); ein werfender Empfänger stört nichts. */
  private inform(code: "opening.window-widened" | "opening.anchor-estimated"): void {
    try {
      this.sink?.report({ kind: "notify", source: "opening", jobId: null, level: "info", code });
    } catch (error) {
      this.logger?.log("opening.sink-failed", { error: describeError(error) });
    }
  }

  /** Bindung: legt Z mit der Schätzung an; ein späterer Beitritt übernimmt Z (eine abweichende Schätzung erweitert nur). */
  open(key: OpeningKey, estimate: number): void {
    if (!Number.isFinite(estimate)) {
      throw new RangeError("Invalid opening estimate");
    }
    const entry = this.entries.get(key);
    if (entry) {
      this.refine(key, estimate);
      return;
    }
    const window = countWindowAround(estimate);
    this.entries.set(key, { window, estimate, anchor: null });
    this.logger?.log("opening.window", { key, start: window.start, end: window.end });
  }

  /**
   * Neue Schätzung (Uhrmessung). Vor dem Anker: übernehmen; liegt sie außerhalb von Z (Uhrsprung > ε), wird Z zur Hülle
   * erweitert (laut). Innerhalb von Z deckt ε die Abweichung ab. Nach dem Anker nur protokolliert.
   */
  refine(key: OpeningKey, estimate: number): void {
    const entry = this.entries.get(key);
    if (!entry || !Number.isFinite(estimate)) {
      return;
    }
    if (this.anchorOf(key, entry)) {
      this.logger?.log("opening.estimate-after-anchor", { key, estimate });
      return;
    }
    entry.estimate = estimate;
    if (estimate < entry.window.start || estimate >= entry.window.end) {
      this.widen(key, entry, countWindowAround(estimate));
    }
  }

  window(key: OpeningKey): CountWindow | null {
    return this.entries.get(key)?.window ?? null;
  }

  /** Anker der Öffnung; ab Z.start ohne Messung mit der besten Schätzung festgelegt (laut und weiter). */
  anchor(key: OpeningKey): OpeningAnchor | null {
    const entry = this.entries.get(key);
    return entry ? this.anchorOf(key, entry) : null;
  }

  /** Anker aus einer Messung (FINAL_SYNC) oder „Jetzt“; ist er schon fest (auch durch Z.start), bleibt er. */
  fix(key: OpeningKey, proposed: number, arrivalOffset?: number): OpeningAnchor {
    if (!Number.isFinite(proposed)) {
      throw new RangeError("Invalid anchor");
    }
    let entry = this.entries.get(key);
    if (!entry) {
      this.open(key, proposed);
      entry = this.entries.get(key) as Entry;
    }
    const existing = this.anchorOf(key, entry);
    if (existing) {
      if (existing.start !== proposed) {
        this.logger?.log("fire.anchor-kept", { key, kept: existing.start, proposed });
      }
      return existing;
    }
    return this.settle(key, entry, proposed, false, arrivalOffset);
  }

  /**
   * `opens:`-Auftrag, die Seite ist in Z schon offen (OR-N3 §1.1): Anker = max(Schätzung, jetzt), auf Z beschränkt; ein
   * schon fester Anker bleibt.
   */
  fixOpen(key: OpeningKey, now: number): OpeningAnchor | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.anchor) {
      return entry.anchor;
    }
    const { window } = entry;
    const start = Math.min(Math.max(entry.estimate, now, window.start), window.end);
    return this.settle(key, entry, start, false);
  }

  private anchorOf(key: OpeningKey, entry: Entry): OpeningAnchor | null {
    if (!entry.anchor && this.clock.now() >= entry.window.start) {
      return this.settle(key, entry, entry.estimate, true);
    }
    return entry.anchor;
  }

  private settle(key: OpeningKey, entry: Entry, start: number, estimated: boolean, arrivalOffset?: number): OpeningAnchor {
    const anchor: OpeningAnchor = {
      key, start, windowEnd: start + engineConfig.openingWindow, fireDeadline: start + engineConfig.giveUpAfter,
      ...(arrivalOffset === undefined ? {} : { arrivalOffset }),
    };
    // A ∈ Z und [A, A + 10 s) ⊆ Z: sonst Z erweitern (strenger, nie kleiner).
    this.widen(key, entry, { start, end: anchor.windowEnd });
    entry.anchor = anchor;
    this.logger?.log("fire.anchor", { key, start, estimated });
    if (estimated) {
      this.logger?.log("opening.anchor-estimated", { key, start });
      this.inform("opening.anchor-estimated");
    }
    return anchor;
  }

  private widen(key: OpeningKey, entry: Entry, needed: CountWindow): void {
    const { window } = entry;
    if (needed.start >= window.start && needed.end <= window.end) {
      return;
    }
    entry.window = { start: Math.min(window.start, needed.start), end: Math.max(window.end, needed.end) };
    this.logger?.log("opening.window-widened", { key, start: entry.window.start, end: entry.window.end, wasStart: window.start, wasEnd: window.end });
    this.inform("opening.window-widened");
  }
}

/**
 * Bindung eines Runners (OR-N3 §1.1): genau ein OpeningKey, nie ein Wechsel. Mit `opensAt` (oder „Jetzt anmelden“) steht
 * der Schlüssel vor dem ersten Load fest. Ohne bekannte Öffnung bleibt er offen, bis die erste Seite sie liefert; dieser
 * erste Load liegt dann vor jedem Fenster und wird aus der Starthistorie trotzdem mitgezählt, falls Z ihn später erfasst.
 * Ein zweiter, anderer Schlüssel ist ein Programmfehler (Ausnahme, laut).
 */
export class OpeningBinding {
  private current: OpeningKey | null = null;

  constructor(private readonly register: OpeningRegister, key: OpeningKey | null = null, estimate?: number) {
    if (key !== null) {
      this.settle(key, estimate ?? Number.NaN);
    }
  }

  get key(): OpeningKey | null {
    return this.current;
  }

  settle(key: OpeningKey, estimate: number): void {
    if (this.current !== null) {
      if (this.current !== key) {
        throw new Error(`Bindung verletzt: ${this.current} → ${key} (OR-N3 §1.1)`);
      }
      return;
    }
    this.register.open(key, estimate);
    this.current = key;
  }

  refine(estimate: number): void {
    if (this.current !== null) {
      this.register.refine(this.current, estimate);
    }
  }

  window(): CountWindow | null {
    return this.current === null ? null : this.register.window(this.current);
  }

  anchor(): OpeningAnchor | null {
    return this.current === null ? null : this.register.anchor(this.current);
  }
  /**
   * OR-GP18 §2.3 (LB-40c-A-N5): späteste Feuerfrist der Bindung auf der Engine-Uhr. Mit Anker dessen Feuerfrist; vorher
   * die späteste mögliche (A liegt so, dass [A, A + openingWindow) ⊆ Z, also A ≤ Z.end − openingWindow). Ohne Bindung
   * (Auftrag ohne Öffnung vor der ersten Seite) noch keine Frist.
   */
  latestFireDeadline(): number {
    const anchor = this.anchor();
    if (anchor !== null) {
      return anchor.fireDeadline;
    }
    const window = this.window();
    return window === null ? Number.POSITIVE_INFINITY : Math.max(window.start, window.end - engineConfig.openingWindow) + engineConfig.giveUpAfter;
  }

  /** Seite in Z schon offen: Anker max(Schätzung, jetzt), in Z (OR-N3 §1.1). */
  fixOpen(now: number): OpeningAnchor | null {
    return this.current === null ? null : this.register.fixOpen(this.current, now);
  }

  fix(start: number, arrivalOffset?: number): OpeningAnchor {
    if (this.current === null) {
      throw new Error("Anker ohne Bindung (OR-N3 §1.1)");
    }
    return this.register.fix(this.current, start, arrivalOffset);
  }
}
