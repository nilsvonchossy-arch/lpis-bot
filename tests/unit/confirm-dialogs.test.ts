import { describe, expect, test } from "vitest";
import { deleteDialogOptions, mainDialogs, syntheticDialogOptions, type MessageBoxOptions } from "../../src/main/confirm-dialogs.js";
import { texts } from "../../src/renderer/texte.js";

/** D-250 F5 (OR-ANSCHLUSS): nativer Dialog im Hauptprozess, Belege der Dialogoptionen statt Fotos. */
describe("Bestätigungsdialoge des Hauptprozesses", () => {
  test("synthetische Signatur: Knöpfe [Abbrechen, Trotzdem scharf schalten], Standard und cancelId = Abbrechen, Text aus texte.ts, nur der Titel als Auftragsdatum", () => {
    const options = syntheticDialogOptions("Demo-Planpunkt");
    const c = texts.app.jobs.syntheticConfirm;
    expect(options.buttons).toEqual(["Abbrechen", "Trotzdem scharf schalten"]);
    expect(options.buttons).toEqual([c.cancel, c.confirm]);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);
    expect(options.noLink).toBe(true);
    expect(options.title).toBe(c.title);
    expect(options.detail).toBe(`Demo-Planpunkt\n\n${c.body}`);
  });

  test("Löschen unverändert: Standard und cancelId = Behalten", () => {
    const options = deleteDialogOptions("Demo-Planpunkt");
    expect(options.buttons).toEqual([texts.app.jobs.removeConfirm.no, texts.app.jobs.removeConfirm.yes]);
    expect([options.defaultId, options.cancelId]).toEqual([0, 0]);
  });

  test("modal zum Hauptfenster; bestätigt nur Knopf 1; ohne Fenster, geschlossenes Fenster oder Fehler → nicht bestätigt", async () => {
    const window = { isDestroyed: () => false };
    const seen: { target: unknown; options: MessageBoxOptions }[] = [];
    let response = 1;
    const dialog = { showMessageBox: async (target: never, options: MessageBoxOptions) => { seen.push({ target, options }); return { response }; } };
    const dialogs = mainDialogs(dialog, () => window as never);
    expect(await dialogs.confirmSynthetic("Demo")).toBe(true);
    expect(seen[0]?.target).toBe(window);
    response = 0;
    expect(await dialogs.confirmSynthetic("Demo")).toBe(false);
    response = 7;
    expect(await dialogs.confirmSynthetic("Demo")).toBe(false);
    expect(await mainDialogs(dialog, () => null).confirmSynthetic("Demo")).toBe(false);
    expect(await mainDialogs(dialog, () => ({ isDestroyed: () => true }) as never).confirmSynthetic("Demo")).toBe(false);
    expect(await mainDialogs({ showMessageBox: async () => { throw new Error("weg"); } }, () => window as never).confirmSynthetic("Demo")).toBe(false);
  });
});
