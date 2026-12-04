import type { OpeningLoad } from "./scenario.js";

interface Slot {
  readonly readyAtMs: number;
  readonly runForeign?: (processingAtMs: number) => void;
}

export function createOpeningQueue(
  load: OpeningLoad,
  opensAtMs: number,
  nowMs: () => number,
  sleep: (ms: number) => Promise<void>,
  random: () => number,
  addForeign: (arrivedAtMs: number, queuePosition: number) => (processingAtMs: number) => void,
) {
  const { fromMs, toMs, waitMs, decideAt, foreign } = load;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs ||
      (decideAt !== "processing" && decideAt !== "arrival")) {
    throw new RangeError("Invalid Fake-LPIS opening load window or decision mode");
  }
  if (!Array.isArray(waitMs) || waitMs.length !== 2 ||
      !Number.isFinite(waitMs[0]) || !Number.isFinite(waitMs[1]) ||
      waitMs[0] < 0 || waitMs[0] > waitMs[1] || waitMs[1] > 40_000) {
    throw new RangeError("Fake-LPIS openingLoad.waitMs requires 0 <= min <= max <= 40000 ms");
  }
  if (foreign && (!Number.isSafeInteger(foreign.count) || foreign.count < 0 ||
      !Number.isFinite(foreign.fromMs) || !Number.isFinite(foreign.toMs) || foreign.fromMs > foreign.toMs)) {
    throw new RangeError("Invalid Fake-LPIS foreign request schedule");
  }
  const draw = (min: number, max: number) => min === max ? min : min + (max - min) * random();
  const foreignArrivals = foreign ? Array.from({ length: foreign.count }, () =>
    opensAtMs + draw(foreign.fromMs, foreign.toMs)).sort((a, b) => a - b) : [];
  const slots: Slot[] = [];
  let nextForeign = 0;
  let finishedAtMs = -Infinity;
  let clientTail = Promise.resolve();

  function inWindow(arrivedAtMs: number): boolean {
    const relative = arrivedAtMs - opensAtMs;
    return relative >= fromMs && relative < toMs;
  }

  function enqueue(arrivedAtMs: number, runForeign?: Slot["runForeign"]): Slot {
    const wait = inWindow(arrivedAtMs) ? draw(...waitMs) : 0;
    const lastReadyAtMs = slots.at(-1)?.readyAtMs ?? finishedAtMs;
    const slot = { readyAtMs: Math.max(arrivedAtMs + wait, lastReadyAtMs), runForeign };
    slots.push(slot);
    return slot;
  }

  function drainForeign(throughMs: number): void {
    while (slots.length > 0) {
      const slot = slots[0];
      const { runForeign } = slot;
      const processingAtMs = Math.max(slot.readyAtMs, finishedAtMs);
      if (!runForeign || processingAtMs > throughMs) {
        return;
      }
      slots.shift();
      finishedAtMs = processingAtMs;
      runForeign(processingAtMs);
    }
  }

  // Synthetische Teilnehmer brauchen keine Timer. Der Zeitplan wird bis zur aktuellen Uhr nachgeführt.
  function advance(throughMs: number): void {
    while (nextForeign < foreignArrivals.length && foreignArrivals[nextForeign] <= throughMs) {
      const arrivedAtMs = foreignArrivals[nextForeign++];
      drainForeign(arrivedAtMs);
      enqueue(arrivedAtMs, addForeign(arrivedAtMs, slots.length + 1));
    }
    drainForeign(throughMs);
  }

  function process<T>(
    arrivedAtMs: number,
    setPosition: (queuePosition: number | null) => void,
    work: (processingAtMs: number) => Promise<T>,
  ): Promise<T> {
    advance(arrivedAtMs);
    const queued = inWindow(arrivedAtMs) || slots.length > 0;
    const slot = enqueue(arrivedAtMs);
    setPosition(queued ? slots.length : null);
    const result = clientTail.then(async () => {
      try {
        let remainingMs = slot.readyAtMs - nowMs();
        while (remainingMs > 0) {
          await sleep(Math.ceil(remainingMs));
          remainingMs = slot.readyAtMs - nowMs();
        }
        const processingAtMs = nowMs();
        advance(processingAtMs);
        return await work(processingAtMs);
      } finally {
        slots.splice(slots.indexOf(slot), 1);
        finishedAtMs = nowMs();
        advance(finishedAtMs);
      }
    });
    clientTail = result.then(() => undefined, () => undefined);
    return result;
  }

  return { advance, process };
}
