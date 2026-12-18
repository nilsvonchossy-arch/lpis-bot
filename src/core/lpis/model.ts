import type { PageOpening } from "./opening.js";

/** Alle Button-Arten, die der Parser in einer Gruppenzeile erkennen kann. */
export type ButtonAction = "register" | "waitlist" | "unregister" | "leave-waitlist";

/** Nur diese Aktionen darf die Engine auslösen (L2: nie abmelden oder austragen). */
export type ClickAction = Extract<ButtonAction, "register" | "waitlist">;

export const clickActions: readonly ClickAction[] = ["register", "waitlist"];

/** Ein Attribut als Paar [Name, Wert], in der Reihenfolge des DOM. */
export type AttributePair = readonly [string, string];

/**
 * Fakten eines Bedienelements aus dem einzigen Erhebungspunkt (`collect` in `element-facts.ts`, K1.1): alle Attribute
 * des Elements und seines Formulars, generisch erhoben, nie über eine Feldliste von Hand.
 */
export interface ElementFacts {
  readonly tag: string;
  /** `null`: Das Element ließ seine Attribute nicht aufzählen; das Urteil ist dann immer mehrdeutig. */
  readonly attrs: readonly AttributePair[] | null;
  readonly text: string;
  /** Attribute des zugeordneten Formulars; `null`: kein Formular. */
  readonly form: readonly AttributePair[] | null;
  readonly ancestorFormAttrs?: readonly AttributePair[];
  readonly formUnreadable?: true;
}

/**
 * Urteil einer Gruppenzeile über ihre Bedienung (deny wins, D-054):
 * - `allowed`: genau ein Absende-Element mit einer bekannten Klicksignatur.
 * - `forbidden`: eindeutige Abmelde-/Austrage-Bedienung; daraus folgt „angemeldet“/„auf der Warteliste“, nie ein Klick.
 * - `link`: Anmeldung nur über einen Link; nie geklickt.
 * - `ambiguous`: Widerspruch; nie geklickt, nie als Erfolg gewertet, laut abbrechen (L5).
 * - `refused`: Anmeldebedienung ohne bekannte Signatur.
 */
export interface RowControl {
  readonly verdict: "allowed" | "forbidden" | "link" | "ambiguous" | "refused";
  /** Erkannte Aktion; bei `ambiguous` nur ein Hinweis (eine verbotene Aktion, falls eine Quelle sie nennt). */
  readonly action: ButtonAction;
  readonly label: string;
  readonly enabled: boolean;
  /** Position des Elements in der Zeile (`lv/Index/Tag`), zusätzlich zur geprüften Knotenidentität (B8). */
  readonly path: string;
  readonly facts: ElementFacts;
  readonly reason?: string;
}

export interface GroupRow {
  readonly lv: string;
  readonly free: number | null;
  readonly button: RowControl | null;
  readonly ambiguous?: "duplicate-lv";
}

/** Reine Lesedaten für den Studienplan, ohne Bedienelemente oder Formularinhalte (D-361). */
export interface CourseGroup extends Pick<GroupRow, "lv" | "free"> {
  readonly capacity: number | null;
  readonly waitlist: number | null;
  readonly waitlistPosition: number | null;
}

export interface CourseGroups {
  /** „ab“ und „bis“ in Unix-Sekunden. Eine Frist belegt keine Öffnungszeit. */
  readonly opensAt: number | null;
  readonly closesAt: number | null;
  readonly groups: readonly CourseGroup[];
}

/** Art des positiv erkannten Dokuments hinter einem Logout-Beleg (OR-SESSION-C §1). */
export type DocumentEvidence = "login-document" | "logout-document";
/** Grobe Einordnung einer unerwarteten Seite, ohne URL-Werte (OR-SESSION-C §3, P-003). */
/**
 * Klasse einer unerwarteten Seite (nur Auswahlwerte, P-003). `session-suspect` (OR-SESSION-E): Abweisung wahrscheinlich,
 * aber nicht der zugelassenen Anfrage zuordenbar (kein Beleg) – der Runner fordert eine planmäßige Erneuerung an.
 */
export type PageClass = "lpis-info" | "lpis-error" | "lpis-other" | "foreign" | "session-suspect";

export type PageSnapshot =
  | {
    readonly kind: "GROUPS";
    /**
     * Kennung des geladenen Dokuments, je Tab streng steigend. Jede Navigation (Laden, Klick mit
     * neuer Seite) erzeugt eine neue Kennung; `scan()` auf demselben Dokument behält sie.
     */
    readonly snapshotId: number;
    /** Öffnung laut „ab …“-Zeitstempel, minutengenau; entsteht nur über den Parser (D-047). */
    readonly opensAt: PageOpening | null;
    /** Nicht minutengenauer „ab …“-Wert; die Engine meldet ihn laut statt ihn zu verwenden (D-047, L5). */
    readonly openingRejected?: string | null;
    readonly rowsByLv: Readonly<Partial<Record<string, GroupRow>>>;
    readonly alert: string | null;
  }
  /**
   * Ausgeloggt, nur mit positiv erkanntem Dokument (OR-SESSION-C §1). Entsteht ausschließlich in `classifyDocument`
   * (`session-evidence.ts`); eine bloße Pfadabweichung ist nie LOGGED_OUT, sondern `UNEXPECTED_PAGE`.
   */
  | {
    readonly kind: "LOGGED_OUT";
    readonly evidence: DocumentEvidence;
    /** OR-SESSION-D D4: Der Kurs-Tab hat nach der LPIS-Abweisung den Login-Host tatsächlich geladen (Filterfehler, laut). */
    readonly loginHostLoaded?: true;
    /** LB-OBS1 (D-284): Beleg aus der LPIS-Weiterleitungskette (D-269), nicht aus einem gelesenen Dokument. */
    readonly via?: "navigation";
  }
  /** Antwort außerhalb des Session-Präfixes ohne Beleg (OR-SESSION-C §3); Auswahlwert ohne URL (P-003). */
  | { readonly kind: "UNEXPECTED_PAGE"; readonly pageClass: PageClass }
  | { readonly kind: "BUSY" }
  | { readonly kind: "NO_TABLE" };

/** Ein Klickwunsch bezieht sich immer auf genau ein frisch geladenes Dokument (L1). */
export interface ClickTarget {
  readonly snapshotId: number;
  readonly lv: string;
  readonly action: ClickAction;
}
