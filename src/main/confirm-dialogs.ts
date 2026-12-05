/**
 * Bestätigungen aus dem Hauptprozess (GP24 G2 Löschen, D-250 / OR-ANSCHLUSS F5 synthetische Signatur): native Dialoge,
 * modal zum Hauptfenster, Standard und `cancelId` = der sichere Knopf („Behalten“ bzw. „Abbrechen“). Der Renderer
 * kann nur anfragen, nie bestätigen. Einzige Stelle mit `showMessageBox` für Aufträge (statischer Test A7).
 * Inhalt: nur Texte aus `texte.ts` und der Titel des Planpunkts aus dem eigenen Store, keine weiteren Auftragsdaten.
 */
import type { BrowserWindow } from "electron";
import { texts } from "../renderer/texte.js";

export interface MessageBoxOptions {
  readonly type: "question" | "warning";
  readonly buttons: string[];
  readonly defaultId: number;
  readonly cancelId: number;
  readonly title: string;
  readonly message: string;
  readonly detail?: string;
  readonly noLink: true;
}

export interface DialogLike {
  showMessageBox(window: BrowserWindow, options: MessageBoxOptions): Promise<{ readonly response: number }>;
}

/** Löschen: Knöpfe [Behalten, Ja, löschen]; Standard und Abbruch = Behalten. */
export function deleteDialogOptions(title: string): MessageBoxOptions {
  const confirm = texts.app.jobs.removeConfirm;
  return {
    type: "question", buttons: [confirm.no, confirm.yes], defaultId: 0, cancelId: 0, title: confirm.label,
    message: `${confirm.question}\n${title}`, noLink: true,
  };
}

/** Synthetische Signatur: Knöpfe [Abbrechen, Trotzdem scharf schalten]; Standard und Abbruch = Abbrechen. */
export function syntheticDialogOptions(title: string): MessageBoxOptions {
  const confirm = texts.app.jobs.syntheticConfirm;
  return {
    type: "warning", buttons: [confirm.cancel, confirm.confirm], defaultId: 0, cancelId: 0, title: confirm.title,
    message: confirm.title, detail: `${title}\n\n${confirm.body}`, noLink: true,
  };
}

/** Bestätigt nur Knopf 1; ohne offenes Hauptfenster oder bei jedem Fehler: nicht bestätigt. */
export function mainDialogs(dialog: DialogLike, window: () => BrowserWindow | null) {
  const ask = async (options: MessageBoxOptions) => {
    const target = window();
    if (!target || target.isDestroyed()) return false;
    try {
      return (await dialog.showMessageBox(target, options)).response === 1;
    } catch {
      return false;
    }
  };
  return {
    confirmDelete: (title: string) => ask(deleteDialogOptions(title)),
    confirmSynthetic: (title: string) => ask(syntheticDialogOptions(title)),
  };
}
