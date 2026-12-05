import { engineConfig } from "../config.js";
import { classify, type Classification } from "../lpis/classify.js";
import type { CourseRow } from "../lpis/course-page.js";
import type { ClickAction, GroupRow, PageClass, PageSnapshot } from "../lpis/model.js";

/** Wo das Dokument herkommt (Skizze §2, D-061 f). Die Regeln sind in allen Kontexten dieselben. */
export type DocumentContext = "initial" | "click-response" | "after-busy" | "recovering";

type Groups = Extract<PageSnapshot, { kind: "GROUPS" }>;

export interface DocumentJob {
  /** Wunschgruppen (LV-Nummern) in Reihenfolge. */
  readonly groups: readonly string[];
  readonly waitlist: "firstChoice" | "none";
}

export type DocumentVerdict =
  | { readonly kind: "busy" | "logged-out" | "layout" }
  /** OR-SESSION-C §3: Antwort außerhalb des Session-Präfixes ohne Beleg; kein Logout, kein Login (laut und weiter). */
  | { readonly kind: "unexpected"; readonly pageClass: PageClass }
  /** Eine Wunschzeile zeigt eindeutig Fixplatz bzw. Warteliste; die Einstufung der Zielzeile ist beigefügt (AC-09). */
  | { readonly kind: "settled"; readonly lv: string; readonly row: "REGISTERED" | "WAITLISTED"; readonly classification: Classification }
  /** Laut abbrechen, nie klicken, nie Erfolg melden (L2, L5). */
  | { readonly kind: "refused"; readonly lv: string; readonly reason: "ambiguous-button" | "link-only" | "unknown-signature" }
  | { readonly kind: "target"; readonly lv: string; readonly action: ClickAction }
  /** Nichts zu tun; `allLocked`: keine Wunschzeile hat eine aktive, erlaubte Bedienung. */
  | { readonly kind: "none"; readonly allLocked: boolean };

/** Gruppenwahl (04 §7, vereinfacht): erste Wunschgruppe mit Platz, sonst Warteliste der Erstwahl. Nur `allowed`. */
export function chooseTarget(
  job: DocumentJob,
  rows: Groups["rowsByLv"],
  tries: ReadonlyMap<string, number>,
): { readonly lv: string; readonly action: ClickAction } | null {
  const candidates = job.groups.filter((lv) => {
    const button = rows[lv]?.button;
    return button?.verdict === "allowed" && button.enabled && (tries.get(lv) ?? 0) < engineConfig.triesPerGroup;
  });
  const seat = candidates.find((lv) => {
    const row = rows[lv] as GroupRow;
    return row.button?.action === "register" && (row.free === null || row.free > 0);
  });
  if (seat) {
    return { lv: seat, action: "register" };
  }
  const first = job.groups[0];
  if (job.waitlist === "firstChoice" && first !== undefined && candidates.includes(first) && rows[first]?.button?.action === "waitlist") {
    return { lv: first, action: "waitlist" };
  }
  return null;
}

/**
 * Die einzige Auswertung eines Dokuments (K1.2): Erstseite, Klickantwort, Seite nach BUSY und Seite nach der Erholung
 * laufen alle hier durch; die Feuer-Schleife hat keinen eigenen Weg zu einem Endzustand. Reihenfolge fest:
 * 1. Mehrdeutigkeit einer Wunschzeile → `refused` (deny wins, vor jedem Erfolg);
 * 2. eindeutiger Fixplatz/Warteliste einer Wunschzeile → `settled` mit Einstufung (`classify`, AC-09);
 * 3. Klickziel (nur `allowed`);
 * 4. Ohne Klickziel auf unbekannte Anmeldebedienung oder Link prüfen und mit `refused` melden;
 * 5. sonst `none`.
 * `clickedBefore`: In diesem Lauf wurde schon geklickt (auch vor einer Erholung); dann gilt die Seite als geändert.
 */
export function evaluateDocument(
  snapshot: PageSnapshot,
  job: DocumentJob,
  tries: ReadonlyMap<string, number>,
  context: DocumentContext,
  clickedBefore = false,
): DocumentVerdict {
  if (snapshot.kind === "BUSY") {
    return { kind: "busy" };
  }
  if (snapshot.kind === "LOGGED_OUT") {
    return { kind: "logged-out" };
  }
  if (snapshot.kind === "UNEXPECTED_PAGE") {
    return { kind: "unexpected", pageClass: snapshot.pageClass };
  }
  if (snapshot.kind === "NO_TABLE") {
    return { kind: "layout" };
  }
  const rows = snapshot.rowsByLv;
  const unclear = job.groups.find((lv) => rows[lv]?.ambiguous || rows[lv]?.button?.verdict === "ambiguous");
  if (unclear !== undefined) {
    return { kind: "refused", lv: unclear, reason: "ambiguous-button" };
  }
  for (const lv of job.groups) {
    const row: CourseRow | undefined = rows[lv];
    const button = row?.button;
    if (button?.verdict !== "forbidden") {
      continue;
    }
    const classification = classify({
      alert: snapshot.alert,
      button: { action: button.action, enabled: button.enabled },
      status: row?.status ?? null,
      waitlistPositionText: row?.waitlistPositionText,
      waitlistPositionTitle: row?.waitlistPositionTitle,
      pageChanged: context === "click-response" || clickedBefore,
    });
    return { kind: "settled", lv, row: button.action === "unregister" ? "REGISTERED" : "WAITLISTED", classification };
  }
  const target = chooseTarget(job, rows, tries);
  if (target) {
    return { kind: "target", ...target };
  }
  const unknown = job.groups.find((lv) => rows[lv]?.button?.verdict === "refused");
  if (unknown !== undefined) {
    return { kind: "refused", lv: unknown, reason: "unknown-signature" };
  }
  const linkOnly = job.groups.find((lv) => rows[lv]?.button?.verdict === "link");
  if (linkOnly !== undefined) {
    return { kind: "refused", lv: linkOnly, reason: "link-only" };
  }
  return { kind: "none", allLocked: job.groups.every((lv) => rows[lv]?.button?.verdict !== "allowed" || rows[lv]?.button?.enabled !== true) };
}
