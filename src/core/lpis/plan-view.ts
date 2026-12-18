import { planLimits, type PlanPoint, type PlanView } from "../../shared/app-bridge.js";
import { isPlanView } from "../../shared/ipc-contract.js";
import type { Result } from "../ports.js";
import type { CourseGroups } from "./model.js";
import type { StudyPlan } from "./study-plan-page.js";

export interface PlanViewError {
  readonly code: "duplicate-id" | "course-mismatch" | "invalid-time" | "conflicting-counts" | "invalid-plan";
}

/**
 * Vollständiger Plan in Tabellenreihenfolge (D-361). Der Aufrufer liefert den Abrufzeitpunkt in
 * Unix-Sekunden und genau eine gelesene LV-Seite je SPP. Eine explizit leere Tabelle ist zulässig.
 */
export function buildPlanView(
  plan: StudyPlan,
  courses: ReadonlyMap<string, CourseGroups>,
  fetchedAt: number,
): Result<PlanView, PlanViewError> {
  const fail = (code: PlanViewError["code"]) => ({ ok: false, error: { code } } as const);
  if (!plan.planPoints.length || plan.planPoints.length > planLimits.planPoints) return fail("invalid-plan");
  const planPoints: PlanPoint[] = [];
  const seenPoints = new Set<string>();
  const seenGroups = new Set<string>();
  for (const { sppId, name } of plan.planPoints) {
    if (seenPoints.has(sppId)) return fail("duplicate-id");
    seenPoints.add(sppId);
    const course = courses.get(sppId);
    if (!course) return fail("course-mismatch");
    const { opensAt, closesAt, groups } = course;
    if (!name.trim() || groups.length > planLimits.groupsPerPoint) return fail("invalid-plan");
    for (const time of [opensAt, closesAt]) {
      if (time !== null && (time % 60 !== 0 || time < 0 || time > planLimits.maxInstantSec)) return fail("invalid-time");
    }
    if (opensAt !== null && closesAt !== null && opensAt >= closesAt) return fail("invalid-time");
    for (const { lv, free, capacity, waitlist, waitlistPosition } of groups) {
      if (seenGroups.has(lv)) return fail("duplicate-id");
      seenGroups.add(lv);
      if (free !== null && capacity !== null && free > capacity) return fail("conflicting-counts");
      if (waitlistPosition !== null && (!Number.isSafeInteger(waitlistPosition) || waitlistPosition < 1 ||
        (waitlist !== null && waitlistPosition > waitlist))) return fail("conflicting-counts");
    }
    // Nur die Felder des IPC-Vertrags. Insbesondere keine eigene Position, Frist oder LV-Links.
    planPoints.push({
      sppId, title: name, opensAt,
      groups: groups.map(({ lv, free, capacity, waitlist }) => ({ lv, free, capacity, waitlist })),
    });
  }
  if (courses.size !== seenPoints.size) return fail("course-mismatch");
  const view = { fetchedAt, planPoints };
  return isPlanView(view) ? { ok: true, value: view } : fail("invalid-plan");
}
