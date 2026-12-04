import type { Clock } from "../../src/core/ports.js";

/** Uhr, die beim Schlafen sofort springt und bei jedem Ablesen um `tick` weiterläuft (Spin endet). */
export class JumpClock implements Clock {
  readonly sleeps: number[] = [];
  constructor(public time = 1000, private readonly tick = 0.0001) {}
  now(): number {
    this.time += this.tick;
    return this.time;
  }
  async sleepUntil(deadline: number): Promise<void> {
    if (!Number.isFinite(deadline)) {
      throw new RangeError("Invalid deadline");
    }
    this.sleeps.push(deadline);
    this.time = Math.max(this.time, deadline);
  }
  advance(seconds: number): void {
    this.time += seconds;
  }
}
