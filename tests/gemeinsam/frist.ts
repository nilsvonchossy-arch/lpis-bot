import type { Clock, Deadline, OperationLimit } from "../../src/core/ports.js";

/**
 * LB-40c-A-N5 (OR-GP18 §2): Fristen sind Pflichtargumente. Tests, deren Gegenstand keine Frist ist, geben ausdrücklich
 * „keine Frist“ an (`OPEN`, `OPEN_LIMIT`) bzw. eine Zahl als Frist (`until`).
 */
export const OPEN: Deadline = { at: Number.POSITIVE_INFINITY, reason: "caller" };
export const OPEN_LIMIT: OperationLimit = { budgetMs: Number.POSITIVE_INFINITY, reason: "caller" };
export const until = (at: number): Deadline => ({ at, reason: "caller" });
/** Uhr für `SessionManager.ensure` mit `OPEN` (die Zeit spielt dann keine Rolle). */
export const ANY_TIME: Pick<Clock, "now"> = { now: () => 0 };
