import { engineConfig } from "../config.js";
import type { GroupRow, PageSnapshot } from "../lpis/model.js";
import type { Clock, Logger, PageAdapter } from "../ports.js";

export interface FireJob {
  readonly url: string;
  /** Wunschgruppen (LV-Nummern) in Reihenfolge. */
  readonly groups: readonly string[];
  readonly fireAt: number;
  readonly waitlist: "firstChoice" | "none";
}

export type FireResult =
  | { readonly kind: "REGISTERED" | "WAITLISTED"; readonly lv: string }
  | { readonly kind: "NEVER_OPENED" | "GAVE_UP" | "LAYOUT" | "LOGGED_OUT" }
  /** Die Klicksperre (oder der In-Page-Klick) hat verweigert: sofort und laut abbrechen, nie wiederholen (L2, L5). */
  | { readonly kind: "CLICK_REFUSED"; readonly lv: string; readonly reason: string };

export interface FireReport {
  readonly result: FireResult;
  readonly loads: number;
  readonly clicks: number;
  /** Tatsächlicher Start des ersten Reloads relativ zu fireAt (Sekunden). */
  readonly firstLoadLate: number | null;
}

/** Backoff nach Zeit seit fireAt (L3, AC-08); nie unter `minRetryPause`. */
export function retryPause(sinceFire: number): number {
  const step = engineConfig.retryPauses.find(({ until }) => sinceFire < until);
  return Math.max(step?.pause ?? engineConfig.minRetryPause, engineConfig.minRetryPause);
}

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

function settled(rows: Groups["rowsByLv"], groups: readonly string[]): FireResult | null {
  for (const lv of groups) {
    const action = rows[lv]?.button?.action;
    if (action === "unregister") {
      return { kind: "REGISTERED", lv };
    }
    if (action === "leave-waitlist") {
      return { kind: "WAITLISTED", lv };
    }
  }
  return null;
}

/** Gruppenwahl (04 §7, vereinfacht): erste Wunschgruppe mit Platz, sonst Warteliste der Erstwahl. */
export function chooseTarget(
  job: Pick<FireJob, "groups" | "waitlist">,
  rows: Groups["rowsByLv"],
  tries: ReadonlyMap<string, number>,
): { readonly lv: string; readonly action: "register" | "waitlist" } | null {
  const candidates = job.groups.filter((lv) => {
    const row = rows[lv];
    return row?.button?.enabled === true && (tries.get(lv) ?? 0) < engineConfig.triesPerGroup;
  });
  const seat = candidates.find((lv) => {
    const row = rows[lv] as GroupRow;
    return row.button?.action === "register" && (row.free === null || row.free > 0);
  });
  if (seat) {
    return { lv: seat, action: "register" };
  }
  const first = job.groups[0];
  if (job.waitlist === "firstChoice" && first !== undefined && candidates.includes(first) &&
    rows[first]?.button?.action === "waitlist") {
    return { lv: first, action: "waitlist" };
  }
  return null;
}

function allLocked(rows: Groups["rowsByLv"], groups: readonly string[]): boolean {
  return groups.every((lv) => rows[lv]?.button?.enabled !== true);
}

/**
 * Feuer-Schleife eines Auftrags (04 §6, vereinfacht): wartet bis fireAt, lädt die Seite frisch, klickt über den
 * Adapter (der `checkClick` erzwingt, L1/L2) und wartet sanft (L3). Ein Aufruf nach dem anderen, nie parallel.
 */
export async function runFireLoop(
  job: FireJob,
  page: PageAdapter,
  clock: Clock,
  waitUntil: (deadline: number) => Promise<unknown> = (deadline) => clock.sleepUntil(deadline),
  logger?: Logger,
): Promise<FireReport> {
  await waitUntil(job.fireAt);
  const tries = new Map<string, number>();
  const deadline = job.fireAt + engineConfig.giveUpAfter;
  let loads = 0;
  let clicks = 0;
  let firstLoadLate: number | null = null;
  const report = (result: FireResult): FireReport => {
    logger?.log("fire.finished", { kind: result.kind, loads, clicks });
    return { result, loads, clicks, firstLoadLate };
  };

  while (clock.now() < deadline) {
    const started = clock.now();
    firstLoadLate ??= started - job.fireAt;
    const loaded = await page.loadAndScan(job.url);
    loads += 1;
    logger?.log("fire.load", { dt: clock.now() - started, ok: loaded.ok, kind: loaded.ok ? loaded.value.kind : loaded.error.code });

    if (loaded.ok) {
      const snapshot = loaded.value;
      if (snapshot.kind === "LOGGED_OUT") {
        return report({ kind: "LOGGED_OUT" });
      }
      if (snapshot.kind === "NO_TABLE") {
        return report({ kind: "LAYOUT" });
      }
      if (snapshot.kind === "GROUPS") {
        // B1/L5: Ein mehrdeutiger Button einer Wunschgruppe ist weder Erfolg noch Klickziel; laut abbrechen.
        const unclear = job.groups.find((lv) => snapshot.rowsByLv[lv]?.button?.ambiguous === true);
        if (unclear !== undefined) {
          logger?.log("fire.ambiguous", { lv: unclear });
          return report({ kind: "CLICK_REFUSED", lv: unclear, reason: "ambiguous-button" });
        }
        const done = settled(snapshot.rowsByLv, job.groups);
        if (done) {
          return report(done);
        }
        const target = chooseTarget(job, snapshot.rowsByLv, tries);
        if (target) {
          tries.set(target.lv, (tries.get(target.lv) ?? 0) + 1);
          const after = await page.clickAndWait({ snapshotId: snapshot.snapshotId, ...target });
          if (!after.ok && after.error.code === "invalid-state" && after.error.details === "stale-snapshot") {
            // Das Dokument hat sich seit dem Scan geändert, es wurde nicht geklickt (B2): neu laden, Versuch zählt nicht.
            tries.set(target.lv, (tries.get(target.lv) ?? 1) - 1);
            logger?.log("fire.click-stale", { lv: target.lv });
          } else if (!after.ok && after.error.code === "invalid-state") {
            const reason = after.error.details ?? "invalid-state";
            logger?.log("fire.click-refused", { lv: target.lv, action: target.action, reason });
            return report({ kind: "CLICK_REFUSED", lv: target.lv, reason });
          } else {
            clicks += 1;
            logger?.log("fire.click", { lv: target.lv, action: target.action, ok: after.ok });
            if (after.ok && after.value.kind === "GROUPS") {
              const result = settled(after.value.rowsByLv, job.groups);
              if (result) {
                return report(result);
              }
            }
          }
        } else if (allLocked(snapshot.rowsByLv, job.groups) && clock.now() > job.fireAt + engineConfig.giveUpIfLocked) {
          return report({ kind: "NEVER_OPENED" });
        }
      }
    }
    await clock.sleepUntil(started + retryPause(clock.now() - job.fireAt));
  }
  return report({ kind: "GAVE_UP" });
}
