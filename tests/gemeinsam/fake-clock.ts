import type { Clock } from "../../src/core/ports.js";

interface Waiter {
  readonly deadline: number;
  readonly resolve: () => void;
}

export class FakeClock implements Clock {
  private pending: Waiter[] = [];

  constructor(private time = 0) {
    if (!Number.isFinite(time)) {
      throw new RangeError("Invalid initial time");
    }
  }

  now(): number {
    return this.time;
  }

  async sleepUntil(deadline: number): Promise<void> {
    if (!Number.isFinite(deadline)) {
      throw new RangeError("Invalid deadline");
    }
    if (deadline > this.time) {
      await new Promise<void>((resolve) => this.pending.push({ deadline, resolve }));
    }
  }

  advanceBy(seconds: number): void {
    this.advanceTo(this.time + seconds);
  }

  /** Setzt die Zielzeit und löst alle bis dahin fälligen Wartezeiten aus. */
  advanceTo(time: number): void {
    if (!Number.isFinite(time) || time < this.time) {
      throw new RangeError("Invalid clock advance");
    }
    this.time = time;

    const due = this.pending.filter(({ deadline }) => deadline <= time);
    this.pending = this.pending.filter(({ deadline }) => deadline > time);
    due.sort((left, right) => left.deadline - right.deadline);
    for (const { resolve } of due) {
      resolve();
    }
  }
}
