import type { PageOpening } from "./opening.js";

/** Alle Button-Arten, die der Parser in einer Gruppenzeile erkennen kann. */
export type ButtonAction = "register" | "waitlist" | "unregister" | "leave-waitlist";

/** Nur diese Aktionen darf die Engine auslösen (L2: nie abmelden oder austragen). */
export type ClickAction = Extract<ButtonAction, "register" | "waitlist">;

export const clickActions: readonly ClickAction[] = ["register", "waitlist"];

export interface GroupRow {
  readonly lv: string;
  readonly free: number | null;
  readonly button: {
    readonly action: ButtonAction;
    readonly label: string;
    readonly enabled: boolean;
    readonly value?: string | null;
    readonly name?: string | null;
    readonly id?: string | null;
    readonly href?: string | null;
    /** Wirksames Formularziel, einschließlich eines formAction-Attributs am Button. */
    readonly formAction?: string | null;
    /** Name des zugehörigen Formulars, z. B. mit WLDEL-Präfix. */
    readonly formName?: string | null;
    /**
     * Präfix, Wert, Beschriftung und Ziel widersprechen sich (B1). `action` ist dann die verbotene Aktion, falls eine
     * Quelle eine nennt (deny wins); geklickt wird nie, die Feuer-Schleife meldet laut (L2, L5).
     */
    readonly ambiguous?: boolean;
  } | null;
}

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
  | { readonly kind: "LOGGED_OUT" }
  | { readonly kind: "BUSY" }
  | { readonly kind: "NO_TABLE" };

/** Ein Klickwunsch bezieht sich immer auf genau ein frisch geladenes Dokument (L1). */
export interface ClickTarget {
  readonly snapshotId: number;
  readonly lv: string;
  readonly action: ClickAction;
}
