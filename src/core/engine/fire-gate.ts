import { clockConfig } from "../config.js";
import type { Opening } from "../lpis/opening.js";
import type { Clock, Logger } from "../ports.js";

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
  readonly logger?: Logger;
}

interface Waiter {
  readonly rank: number;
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
  private wake: (() => void) | null = null;

  private started = false;

  constructor(private readonly deps: FireGateDeps, private readonly opensAt: Opening, fireAt: number) {
    this.deadline = fireAt;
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
    const release = new Promise<FireRelease>((resolve, reject) => {
      const at = this.waiters.findIndex((waiter) => waiter.rank > rank);
      this.waiters.splice(at < 0 ? this.waiters.length : at, 0, { rank, resolve, reject });
    });
    if (fireAt < this.deadline) {
      // Kleinere Frist: Schlaf neu ansetzen (der laufende Schlaf wird über `wake` abgebrochen).
      this.deadline = fireAt;
      this.wake?.();
    }
    return release;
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
        // Niemand rechtzeitig angemeldet: kein Spin ohne Teilnehmer (Beitritte danach feuern einzeln).
        return;
      }
      const order = this.waiters.map((waiter) => waiter.rank);
      this.deps.logger?.log("fire.gate-closed", { opensAt: this.opensAt, deadline: this.deadline, participants: order.length, order: order.join(",") });
      const lateness = await this.deps.waitPrecisely(this.deadline);
      // Freigabe im selben Tick, in der Reihenfolge der Plätze.
      for (const waiter of this.waiters) {
        waiter.resolve({ shared: true, deadline: this.deadline, lateness, rank: waiter.rank });
      }
      this.deps.logger?.log("fire.gate-released", { opensAt: this.opensAt, lateness, participants: order.length });
    } catch (error) {
      this.closed = true;
      for (const waiter of this.waiters) {
        waiter.reject(error);
      }
    }
  }
}

/**
 * Wartepunkte je Öffnung einer Session (Scheduler). Schlüssel ist der Öffnungszeitpunkt `opensAt`, nicht der
 * gestaffelte oder gerundete Feuerzeitpunkt. Ein Auftrag tritt nach FINAL_SYNC mit seinem fireAt bei. Ist die
 * Anmeldung schon geschlossen oder der Wartepunkt schon gefeuert, feuert er einzeln mit eigenem präzisem Warten und
 * Log `fire.late-join` (laut, L5). Ein Auftrag, der nie beitritt, hält niemanden auf (AC-10).
 */
export class FireGates {
  private readonly gates = new Map<number, OpeningGate>();

  constructor(private readonly deps: FireGateDeps) {}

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
    this.deps.logger?.log("fire.late-join", { opensAt, rank, fireAt, now: this.deps.clock.now() });
    const lateness = await this.deps.waitPrecisely(fireAt);
    return { shared: false, deadline: fireAt, lateness, rank };
  }
}
