/**
 * Reine Logik der Oberfläche (UI-4), ohne React und ohne DOM, damit sie in Vitest prüfbar ist:
 * Zustand aus Ereignissen, Aussagen und Knöpfe je Auftragskarte, nächste Öffnung, Verlauf, Wiener Zeit.
 */
import type { JobPhase } from "../../core/engine/job-machine.js";
import {
  endReasonOf, type AppEvent, type AppSnapshot, type EndReason, type JobHint, type JobView, type NoticeLevel,
  type PowerCode,
} from "../../shared/app-bridge.js";
import { phaseLook, type Tone } from "./format.js";
import { arrivalOffsetIssue, type ArrivalOffsetIssue } from "../../core/clock/clock-math.js";

export const activePhases: readonly JobPhase[] = ["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC", "FIRING", "RECOVERING"];
export const armedPhases: readonly JobPhase[] = ["ARMED", "PREFLIGHT", "HOLDING", "FINAL_SYNC"];
export const terminalPhases: readonly JobPhase[] = ["REGISTERED", "WAITLISTED", "ALREADY_REGISTERED", "NEVER_OPENED", "GAVE_UP", "UNCLEAR"];
export const alarmPhases: readonly JobPhase[] = ["NEEDS_ATTENTION", "MISSED", "UNCLEAR"];

/** Wendet ein Ereignis des Hosts auf den Gesamtzustand an (unbekannte Aufträge werden ergänzt). */
export function applyEvent(snapshot: AppSnapshot, event: AppEvent): AppSnapshot {
  switch (event.type) {
    case "job.changed": {
      const exists = snapshot.jobs.some((job) => job.id === event.job.id);
      return { ...snapshot, jobs: exists ? snapshot.jobs.map((job) => job.id === event.job.id ? event.job : job) : [...snapshot.jobs, event.job] };
    }
    case "job.removed":
      return { ...snapshot, jobs: snapshot.jobs.filter((job) => job.id !== event.id) };
    case "limits.changed":
      return { ...snapshot, limits: event.limits };
    case "session.changed":
      return { ...snapshot, session: event.session };
    case "plan.updated":
      return { ...snapshot, plan: event.plan };
    case "clock.changed":
      return { ...snapshot, clock: { ...event.clock, serverOffset: event.serverOffset } };
    case "notify":
    case "job.finished":
    case "alarm.sound":
    case "power.changed":
      return snapshot;
  }
}

/**
 * Aktive Strom-/Netzhinweise (T5, AC-14). `network-back` ist ein einmaliger Hinweis: Er ersetzt `network-lost` und
 * verschwindet beim nächsten Netzhinweis oder nach Ablauf (die Oberfläche entfernt ihn mit `clear`).
 */
export function applyPower(codes: readonly PowerCode[], event: AppEvent): readonly PowerCode[] {
  if (event.type !== "power.changed") return codes;
  const network = event.code === "network-lost" || event.code === "network-back";
  const rest = codes.filter((code) => code !== event.code && !(network && (code === "network-lost" || code === "network-back")));
  return event.kind === "show" ? [...rest, event.code] : rest;
}

export type CardAction = "runNow" | "arm" | "openLogin" | "disarm" | "stop" | "result" | "details" | "edit" | "remove";

export interface CardNotice {
  readonly code: string;
  readonly tone: Tone;
  readonly alarm: boolean;
}

export interface CardView {
  /** Höchstens eine Meldung; ihr Ton folgt dem Zustand, nie „Erfolg“ für ein Misserfolgsergebnis (E-033). */
  readonly notice: CardNotice | null;
  readonly hints: readonly JobHint[];
  /** Reihenfolge = Anzeige; höchstens ein Hauptknopf (der erste, falls `primary`). */
  readonly actions: readonly CardAction[];
  readonly primary: CardAction | null;
}

export function attentionCode(reason: string): string {
  return reason === "unclear-start" || reason === "started-too-late" ? `job.${reason}` : `job.attention.${reason}`;
}

/** Hinweise, die dieselbe Aussage wie eine Meldung tragen; dann zeigt die Karte nur den Hinweis (E-033, eine Aussage). */
const sameStatement: Readonly<Partial<Record<JobHint, string>>> = { "opening-full": "job.opening-full" };

function noticeTone(level: NoticeLevel, phase: JobPhase): Tone {
  if (level === "alarm") return "danger";
  if (level === "result") return phaseLook[phase].tone;
  return "neutral";
}

/**
 * PR-44 M2 (PR-40 G1): GAVE_UP ist nur dann „Kein Platz“, wenn der Host eine Platzantwort festgestellt hat
 * (`endReason: "no-place"`). Sonst „Nicht angemeldet“ mit Grund; ohne Angabe des Hosts gilt die letzte Meldung,
 * ohne verwertbare Meldung `other`. Nie wird aus fehlender Information „Kein Platz“.
 */
export type GaveUpView = { readonly place: true } | { readonly place: false; readonly reason: Exclude<EndReason, "no-place"> };

export function gaveUpView(job: JobView): GaveUpView | null {
  if (job.phase !== "GAVE_UP") return null;
  const stated = job.outcome?.endReason ?? null;
  if (stated === "no-place") return { place: true };
  // Ohne Angabe des Hosts (Stopp ohne Ergebnis, älterer Stand) gibt es keine Platzantwort: nur die letzte Meldung zählt.
  const derived = stated ?? endReasonOf(undefined, job.lastNotice);
  return { place: false, reason: derived === "no-place" ? "other" : derived };
}

export function cardView(job: JobView): CardView {
  const source = job.lastNotice ?? (job.attention ? { level: "alarm" as const, code: attentionCode(job.attention.reason) } : null);
  const duplicate = source !== null && job.hints.some((hint) => sameStatement[hint] === source.code);
  // „Nicht angemeldet“: Der Grund steht als eigene Zeile; die letzte Meldung (oft „Kein Platz erhalten …“) entfällt.
  const notRegistered = gaveUpView(job)?.place === false;
  const notice = source === null || duplicate || notRegistered ? null : {
    code: source.code, tone: noticeTone(source.level, job.phase), alarm: source.level === "alarm",
  };
  const actions: CardAction[] = [];
  const canRunNow = job.phase === "MISSED" || (job.phase === "NEEDS_ATTENTION" && job.attention?.reason === "started-too-late");
  if (canRunNow) actions.push("runNow");
  if (job.phase === "READY" && !job.hints.includes("opening-full")) actions.push("arm");
  if (job.phase === "NEEDS_ATTENTION" && job.attention?.reason === "login") actions.push("openLogin");
  if (armedPhases.includes(job.phase)) actions.push("disarm");
  if (job.phase === "FIRING" || job.phase === "RECOVERING") actions.push("stop");
  if (terminalPhases.includes(job.phase)) actions.push("result");
  // „Details“ öffnet den Alarm; bei Endzuständen zeigt das Ergebnis dasselbe, also nur einer der beiden Knöpfe.
  if (alarmPhases.includes(job.phase) && !terminalPhases.includes(job.phase)) actions.push("details");
  if (job.phase === "DRAFT" || job.phase === "READY" || job.phase === "NEEDS_ATTENTION") actions.push("edit");
  if (!activePhases.includes(job.phase)) actions.push("remove");
  const first = actions[0] ?? null;
  const primary = first === "runNow" || first === "arm" || first === "openLogin" ? first : null;
  return { notice, hints: job.hints, actions, primary };
}

export interface NextOpening {
  readonly opensAt: number;
  readonly armed: number;
  readonly used: number;
  readonly max: number;
}

/** Nächste künftige Öffnung scharfer Aufträge; `now` in PC-Sekunden, verglichen in LPIS-Zeit (plus Offset). */
export function nextOpening(snapshot: AppSnapshot, now: number): NextOpening | null {
  const serverNow = now + (snapshot.clock.serverOffset ?? 0);
  const upcoming = snapshot.jobs
    .filter((job) => armedPhases.includes(job.phase) && job.opensAt !== null && job.opensAt > serverNow)
    .map((job) => job.opensAt as number);
  if (upcoming.length === 0) return null;
  const opensAt = Math.min(...upcoming);
  const armed = upcoming.filter((value) => value === opensAt).length;
  const used = snapshot.limits.openings.find((opening) => opening.opensAt === opensAt)?.jobs ?? armed;
  return { opensAt, armed, used, max: snapshot.limits.maxJobsPerOpening };
}

/** Abgeschlossene Aufträge, neueste Öffnung zuerst (Verlauf). */
export function historyJobs(jobs: readonly JobView[]): JobView[] {
  return jobs.filter((job) => terminalPhases.includes(job.phase)).sort((a, b) => (b.opensAt ?? 0) - (a.opensAt ?? 0));
}

export interface ProtocolEntry {
  readonly at: number;
  readonly jobId: string | null;
  readonly level: NoticeLevel;
  readonly code: string;
}

export const protocolLimit = 200;

/** Live-Protokoll dieser Sitzung (AC-15): nur Meldungsschlüssel, neueste zuerst, begrenzt. */
export function appendProtocol(entries: readonly ProtocolEntry[], event: AppEvent, at: number): readonly ProtocolEntry[] {
  if (event.type !== "notify") return entries;
  const entry: ProtocolEntry = { at, jobId: event.notice.jobId ?? null, level: event.notice.level, code: event.notice.code };
  return [entry, ...entries].slice(0, protocolLimit);
}

/** Auftrag, für den ein Alarm-Ereignis den Alarm öffnen soll (AC-09/AC-16), sonst `null`. */
export function alarmTarget(snapshot: AppSnapshot, event: AppEvent): string | null {
  if (event.type !== "notify" || event.notice.level !== "alarm") return null;
  const id = event.notice.jobId ?? null;
  return id !== null && snapshot.jobs.some((job) => job.id === id) ? id : null;
}

/** Planpunkte, für die es schon einen Auftrag gibt (ein Auftrag je Planpunkt, AC-05); `except` = gerade bearbeitet. */
export function usedPlanPoints(jobs: readonly JobView[], except: string | null): ReadonlySet<string> {
  return new Set(jobs.filter((job) => job.id !== except).map((job) => job.sppId));
}

/** Verschiebt ein Element; außerhalb der Grenzen bleibt die Liste gleich. */
export function moveItem<T>(items: readonly T[], index: number, delta: number): readonly T[] {
  const target = index + delta;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return items;
  const next = [...items];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item as T);
  return next;
}

/** Wiener Ortszeit „JJJJ-MM-TTTHH:MM[:SS]“ → Unix-Sekunden (P-009); ungültig → `null`. */
export function viennaToUnix(local: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!match) return null;
  const [y, mo, d, h, mi, s] = match.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
  const offsetAt = (unix: number) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(unix * 1000));
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
    return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second")) / 1000 - unix;
  };
  const first = guess - offsetAt(guess);
  // Zweiter Schritt für Tage mit Zeitumstellung: Offset am gefundenen Zeitpunkt statt am Schätzwert.
  return guess - offsetAt(first);
}

/** Eingabe „Vorlauf (s)“ im Editor (LB-VORLAUF, D-348): leer = Standard (−2 s), sonst Ankunftsversatz = −Vorlauf. */
export type LeadInput =
  | { readonly ok: true; readonly arrivalOffset: number | null }
  | { readonly ok: false; readonly issue: ArrivalOffsetIssue };

/**
 * Liest „Vorlauf (s)“: positive Sekunden = so viel vor der Öffnung neu laden (2 = wie von Hand), Komma oder Punkt.
 * Leer = Standard (`clockConfig.arrivalOffset`, 2 s vor der Öffnung). Grenzen prüft der Kern (`arrivalOffsetIssue`), damit es eine Stelle gibt.
 * PR-70 H3: Das typografische Minus (U+2212) aus dem Hinweistext gilt wie ASCII „-“ (kopierter Wert „−0,02“).
 */
export function parseLead(text: string): LeadInput {
  const normalized = text.trim().replace("\u2212", "-").replace(",", ".");
  if (normalized === "") {
    return { ok: true, arrivalOffset: null };
  }
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized)) {
    return { ok: false, issue: "invalid" };
  }
  const lead = Number(normalized);
  const arrivalOffset = lead === 0 ? 0 : -lead;
  const issue = arrivalOffsetIssue(arrivalOffset);
  return issue === null ? { ok: true, arrivalOffset } : { ok: false, issue };
}

/** Anzeige eines gespeicherten Ankunftsversatzes als „Vorlauf (s)“; Standard = leeres Feld. */
export function leadText(arrivalOffset: number | null | undefined): string {
  if (arrivalOffset === null || arrivalOffset === undefined) {
    return "";
  }
  const lead = arrivalOffset === 0 ? 0 : -arrivalOffset;
  return String(lead).replace(".", ",");
}
