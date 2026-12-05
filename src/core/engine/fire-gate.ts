import { clockConfig, engineConfig } from "../config.js";
import type { Opening } from "../lpis/opening.js";
import type { Clock, Logger } from "../ports.js";
import { safeLogger } from "./safe-logger.js";
import type { OpeningKey } from "./session-brake.js";

/**
 * Unveränderlicher Öffnungsanker (D-128 Punkt 2/3): Fensterbeginn `start` (Engine-Uhr, Sekunden), festes Zählfenster
 * [start, start + openingWindow) und absolute Feuerfrist `fireDeadline = start + giveUpAfter`. Gilt für alle Aufträge
 * desselben OpeningKey, auch für spät Beigetretene mit abweichender Uhrschätzung.
 */
export interface OpeningAnchor {
  readonly key: OpeningKey;
  readonly start: number;
  readonly windowEnd: number;
  readonly fireDeadline: number;
}

/**
 * Register der Öffnungsanker einer Session (Scheduler). Der erste Auftrag, der nach FINAL_SYNC seine Feuerzeit kennt,
 * legt den Anker fest; jeder weitere erhält denselben (keine Verschiebung, keine Neuberechnung).
 */
export class OpeningAnchors {
  private readonly anchors = new Map<OpeningKey, OpeningAnchor>();

  constructor(private readonly logger?: Logger) {}

  get(key: OpeningKey): OpeningAnchor | undefined {
    return this.anchors.get(key);
  }

  /** Liefert den bestehenden Anker oder legt ihn mit `start` fest. */
  fix(key: OpeningKey, start: number): OpeningAnchor {
    const existing = this.anchors.get(key);
    if (existing) {
      if (existing.start !== start) {
        safeLogger(this.logger)?.log("fire.anchor-kept", { key, kept: existing.start, proposed: start });
      }
      return existing;
    }
    if (!Number.isFinite(start)) {
      throw new RangeError("Invalid anchor");
    }
    const anchor: OpeningAnchor = {
      key, start, windowEnd: start + engineConfig.openingWindow, fireDeadline: start + engineConfig.giveUpAfter,
    };
    this.anchors.set(key, anchor);
    safeLogger(this.logger)?.log("fire.anchor", { key, start });
    return anchor;
  }
}

/** Ergebnis eines Beitritts: wann und wie der Auftrag freigegeben wurde (Engine-Uhr, Sekunden). */
export interface FireRelease {
  /** true: über den gemeinsamen Wartepunkt der Öffnung; false: verspäteter Beitritt, einzeln gefeuert (`fire.late-join`). */
  readonly shared: boolean;
  /** Frist, bis zu der präzise gewartet wurde (gemeinsam: kleinste angemeldete Frist; einzeln: eigenes fireAt). */
  readonly deadline: number;
  /** Verspätung des Spins gegenüber `deadline` (Rückgabe von `waitPrecisely`). */
  readonly lateness: number;
  /** Platz in der Freigabereihenfolge des Wartepunkts (Reihenfolge von `add`); einzeln: eigener Platz. */
  readonly rank: number;
}

/** Schmale Sicht eines Auftrags auf die Wartepunkte seiner Session (für job-runner, LB-40b). */
export interface FireGateHandle {
  join(opensAt: Opening, fireAt: number): Promise<FireRelease>;
}

export interface FireGateDeps {
  readonly clock: Clock;
  /** Präzises Warten (ClockService.waitPrecisely): grob schlafen bis Frist − spinLead, dann ein Spin. */
  readonly waitPrecisely: (deadline: number) => Promise<number>;
  /** Wird intern in `safeLogger` gehüllt (D-128 Punkt 8): ein werfender Logger stört keinen Wartepunkt. */
  readonly logger?: Logger;
}

interface Waiter {
  readonly rank: number;
  /** Verspätet beigetreten (nach Annahmeschluss, vor der Freigabe): wird mit freigegeben, aber `shared: false`. */
  readonly late: boolean;
  readonly resolve: (release: FireRelease) => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Gemeinsamer Wartepunkt einer Öffnung (D-109, AC-10). Zeitgesteuert: feuert zur kleinsten angemeldeten Frist und
 * wartet nie auf fehlende Teilnehmer. Die Anmeldung schließt bei Frist − spinLead. Danach genau ein Spin bis zur Frist
 * und Freigabe aller Wartenden synchron in der Reihenfolge ihres Platzes. Die Fortsetzungen laufen als Microtasks in
 * dieser Reihenfolge direkt nach dem Spin, vor jedem Timer oder I/O (kein zweiter Spin, keine erzwungene Staffel).
 */
class OpeningGate {
  private deadline: number;
  private readonly waiters: Waiter[] = [];
  private closed = false;
  private released = false;
  private wake: (() => void) | null = null;

  private started = false;
  private readonly logger: Logger | undefined;

  constructor(private readonly deps: FireGateDeps, private readonly opensAt: Opening, fireAt: number) {
    this.deadline = fireAt;
    this.logger = safeLogger(deps.logger);
  }

  /** Startet das zeitgesteuerte Warten; erst nach dem ersten Beitritt (sonst sähe eine springende Uhr ihn als verspätet). */
  start(): void {
    if (!this.started) {
      this.started = true;
      void this.run();
    }
  }

  /**
   * Nimmt einen Teilnehmer auf; null, wenn die Anmeldung geschlossen ist. GP3 (LB-W1-GP1): Annahmeschluss doppelt,
   * über das Flag beim Aufwachen und über eine monotone Zeitprobe am Beitritt. Ist Frist − spinLead (eigene oder
   * gemeinsame, die kleinere) schon erreicht, die Fortsetzung des Schlafs aber noch nicht zugestellt, gilt der
   * Beitritt als verspätet: Er verschiebt keine gemeinsame Frist und feuert einzeln (`fire.late-join`).
   */
  admit(rank: number, fireAt: number): Promise<FireRelease> | null {
    if (this.closed || this.deps.clock.now() >= Math.min(this.deadline, fireAt) - clockConfig.spinLead) {
      return null;
    }
    const release = this.enqueue(rank, false);
    if (fireAt < this.deadline) {
      // Kleinere Frist: Schlaf neu ansetzen (der laufende Schlaf wird über `wake` abgebrochen).
      this.deadline = fireAt;
      this.wake?.();
    }
    return release;
  }

  /**
   * Verspäteter Beitritt, solange die Freigabe noch aussteht: Der Auftrag wird mit derselben Freigabe gelöst, nach allen
   * rechtzeitigen (kein zweiter Spin, er überholt keinen rechtzeitigen Teilnehmer), aber als verspätet gemeldet; er verschiebt
   * keine Frist. Null nach der Freigabe (dann einzeln).
   */
  attachLate(rank: number): Promise<FireRelease> | null {
    return this.released ? null : this.enqueue(rank, true);
  }

  /** D-128 Punkt 6: rechtzeitige vor spät Beigetretenen, innerhalb beider Gruppen in Platzreihenfolge (`add`). */
  private enqueue(rank: number, late: boolean): Promise<FireRelease> {
    return new Promise<FireRelease>((resolve, reject) => {
      const after = (waiter: Waiter) => (late ? waiter.late && waiter.rank > rank : waiter.late || waiter.rank > rank);
      const at = this.waiters.findIndex(after);
      this.waiters.splice(at < 0 ? this.waiters.length : at, 0, { rank, late, resolve, reject });
    });
  }

  private async run(): Promise<void> {
    try {
      for (;;) {
        const closeAt = this.deadline - clockConfig.spinLead;
        if (this.deps.clock.now() >= closeAt) {
          break;
        }
        const changed = new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        await Promise.race([this.deps.clock.sleepUntil(closeAt), changed]);
        this.wake = null;
      }
      this.closed = true;
      if (this.waiters.length === 0) {
        this.released = true;
        // Niemand rechtzeitig angemeldet: kein Spin ohne Teilnehmer (Beitritte danach feuern einzeln).
        return;
      }
      const order = this.waiters.map((waiter) => waiter.rank);
      this.logger?.log("fire.gate-closed", { opensAt: this.opensAt, deadline: this.deadline, participants: order.length, order: order.join(",") });
      const lateness = await this.deps.waitPrecisely(this.deadline);
      this.released = true;
      // Freigabe im selben Tick, in der Reihenfolge der Plätze.
      for (const waiter of this.waiters) {
        waiter.resolve({ shared: !waiter.late, deadline: this.deadline, lateness, rank: waiter.rank });
      }
      this.logger?.log("fire.gate-released", { opensAt: this.opensAt, lateness, participants: order.length });
    } catch (error) {
      this.closed = true;
      this.released = true;
      for (const waiter of this.waiters) {
        waiter.reject(error);
      }
    }
  }
}

/**
 * Wartepunkte je Öffnung einer Session (Scheduler). Schlüssel ist der Öffnungszeitpunkt `opensAt`, nicht der
 * gestaffelte oder gerundete Feuerzeitpunkt. Ein Auftrag tritt nach FINAL_SYNC mit seinem fireAt bei. Ist die
 * Anmeldung schon geschlossen, gilt er als verspätet (`fire.late-join`, laut, L5): Steht die Freigabe noch aus, wird er
 * mit ihr nach allen rechtzeitigen gelöst (kein zweiter Spin, er feuert nie vor dem Wartepunkt); ist sie schon erfolgt, feuert er
 * einzeln mit eigenem präzisem Warten. Ein Auftrag, der nie beitritt, hält niemanden auf (AC-10).
 */
export class FireGates {
  private readonly gates = new Map<number, OpeningGate>();
  private readonly logger: Logger | undefined;

  constructor(private readonly deps: FireGateDeps) {
    this.logger = safeLogger(deps.logger);
  }

  /** Sicht eines Auftrags mit festem Platz `rank` (Reihenfolge von `add`). */
  forJob(rank: number): FireGateHandle {
    return { join: (opensAt, fireAt) => this.join(rank, opensAt, fireAt) };
  }

  /** Anzahl der Wartepunkte (Öffnungen), die in dieser Session entstanden sind. */
  get size(): number {
    return this.gates.size;
  }

  async join(rank: number, opensAt: Opening, fireAt: number): Promise<FireRelease> {
    if (!Number.isFinite(fireAt)) {
      throw new RangeError("Invalid fireAt");
    }
    let gate = this.gates.get(opensAt);
    if (!gate) {
      gate = new OpeningGate(this.deps, opensAt, fireAt);
      this.gates.set(opensAt, gate);
    }
    const admitted = gate.admit(rank, fireAt);
    gate.start();
    if (admitted) {
      return admitted;
    }
    // N6: Diagnosedaten vor dem Einreihen lesen (eine werfende Uhr hinterlässt keine unbeobachtete Promise).
    const now = this.deps.clock.now();
    const attached = gate.attachLate(rank);
    this.logger?.log("fire.late-join", { opensAt, rank, fireAt, now, attached: attached !== null });
    if (attached) {
      return attached;
    }
    const lateness = await this.deps.waitPrecisely(fireAt);
    return { shared: false, deadline: fireAt, lateness, rank };
  }
}
