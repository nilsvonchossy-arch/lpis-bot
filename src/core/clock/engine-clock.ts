import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { Clock } from "../ports.js";

// Obergrenze des Node.js-Timers in Millisekunden.
const maxTimerDelay = 2 ** 31 - 1;

export class EngineClock implements Clock {
  private readonly origin: number;

  constructor(
    private readonly timeSource: Pick<typeof performance, "timeOrigin" | "now"> = performance,
    private readonly wait: (milliseconds: number) => Promise<void> = delay,
  ) {
    this.origin = timeSource.timeOrigin / 1000;
  }

  now(): number {
    return this.origin + this.timeSource.now() / 1000;
  }

  async sleepUntil(deadline: number): Promise<void> {
    if (!Number.isFinite(deadline)) {
      throw new RangeError("Invalid deadline");
    }

    for (let remaining = deadline - this.now(); remaining > 0; remaining = deadline - this.now()) {
      await this.wait(Math.min(Math.ceil(remaining * 1000), maxTimerDelay));
    }
  }
}
