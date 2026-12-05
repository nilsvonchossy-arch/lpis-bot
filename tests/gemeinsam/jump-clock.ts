import type { Clock } from "../../src/core/ports.js";

/** Uhr für synchrone Zeitsprünge. Abbrechbare Wecker laufen parallel und warten auf einen Sprung. */
export class JumpClock implements Clock {
  readonly sleeps: number[] = [];
  private readonly alarms = new Set<{ at: number; wake: () => void }>();

  constructor(public time = 1000, private readonly tick = 0.0001) {}
  now(): number {
    this.advance(this.tick);
    return this.time;
  }
  async sleepUntil(deadline: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isFinite(deadline)) {
      throw new RangeError("Invalid deadline");
    }
    this.sleeps.push(deadline);
    if (!signal) {
      this.advance(Math.max(0, deadline - this.time));
      return;
    }
    signal.throwIfAborted();
    if (deadline <= this.time) return;
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener("abort", cancel);
        this.alarms.delete(entry);
        resolve();
      };
      const cancel = () => {
        this.alarms.delete(entry);
        reject(signal.reason);
      };
      const entry = { at: deadline, wake };
      this.alarms.add(entry);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  advance(seconds: number): void {
    this.time += seconds;
    for (const alarm of this.alarms) {
      if (alarm.at <= this.time) alarm.wake();
    }
  }
}
