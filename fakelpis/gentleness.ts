const openingWindowMs = 10_000;
const pageLoadLimit = 15;
const keepaliveMinimumMs = 120_000;

interface Activity {
  readonly sessionId: string;
  readonly jobId: string;
  readonly tabId: string;
  readonly arrivedAtMs: number;
  readonly relativeToOpeningMs: number;
  readonly pageLoad: boolean;
  readonly keepalive: boolean;
}

export interface RequestTiming {
  inFlightAtArrival: number | null;
  completedAtMs: number | null;
}

interface Budget {
  pageLoadsFirst10s: number;
  lastKeepaliveMs: number | null;
  minKeepaliveGapMs: number | null;
}

interface Totals extends Budget {
  readonly sessionId: string;
  readonly jobId: string;
  maxConcurrentRequests: number;
}

function emptyBudget(): Budget {
  return { pageLoadsFirst10s: 0, lastKeepaliveMs: null, minKeepaliveGapMs: null };
}

export function createGentlenessCounter() {
  const totals = new Map<string, Totals>();
  const jobs = new Map<string, Budget>();
  const tabs = new Map<string, Map<symbol, Totals>>();

  function start(activity: Activity, timing: RequestTiming = { inFlightAtArrival: null, completedAtMs: null }): (completedAtMs?: number) => void {
    const { sessionId, jobId, tabId, arrivedAtMs, relativeToOpeningMs } = activity;
    const key = JSON.stringify([sessionId, jobId]);
    let group = totals.get(key);
    if (!group) {
      group = { sessionId, jobId, ...emptyBudget(), maxConcurrentRequests: 0 };
      totals.set(key, group);
    }
    const job = jobs.get(jobId) ?? emptyBudget();
    jobs.set(jobId, job);
    const countAsOpeningLoad = activity.pageLoad && relativeToOpeningMs >= 0 && relativeToOpeningMs < openingWindowMs;
    for (const budget of [group, job]) {
      if (countAsOpeningLoad) {
        budget.pageLoadsFirst10s++;
      }
      if (activity.keepalive) {
        if (budget.lastKeepaliveMs !== null) {
          budget.minKeepaliveGapMs = Math.min(budget.minKeepaliveGapMs ?? Infinity, arrivedAtMs - budget.lastKeepaliveMs);
        }
        budget.lastKeepaliveMs = arrivedAtMs;
      }
    }

    const active = tabs.get(tabId) ?? new Map<symbol, Totals>();
    const request = Symbol();
    active.set(request, group);
    tabs.set(tabId, active);
    timing.inFlightAtArrival = active.size;
    for (const affected of active.values()) {
      affected.maxConcurrentRequests = Math.max(affected.maxConcurrentRequests, timing.inFlightAtArrival);
    }

    return (completedAtMs = arrivedAtMs) => {
      if (!active.delete(request)) {
        return;
      }
      timing.completedAtMs = completedAtMs;
      if (active.size === 0) {
        tabs.delete(tabId);
      }
    };
  }

  function report() {
    return [...totals.values()].map(({ lastKeepaliveMs: _last, ...group }) => {
      const job = jobs.get(group.jobId)!;
      return {
        ...group,
        jobPageLoadsFirst10s: job.pageLoadsFirst10s,
        jobMinKeepaliveGapMs: job.minKeepaliveGapMs,
        passed: job.pageLoadsFirst10s <= pageLoadLimit && group.maxConcurrentRequests <= 1 &&
          (job.minKeepaliveGapMs === null || job.minKeepaliveGapMs >= keepaliveMinimumMs),
      };
    });
  }

  return { start, report };
}
