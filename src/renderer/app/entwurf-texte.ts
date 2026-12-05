/**
 * Entwurfstexte des Klickdummys (UI-1, OR-UI1 §3 „Texte im Entwurf“). Befristete Ausnahme von P-004 nur für den
 * Entwurfszweig: UI-4 überführt diese Texte nach `src/renderer/texte.ts` und löscht die Datei. Vorhandene Schlüssel
 * aus `texte.ts` werden dort gelesen, nicht hier wiederholt.
 * UI-4: neue Texte des Baus stehen bis zum Merge von LB-40c-A-N4-TEXTE weiter hier; die Überführung ist ein eigener
 * letzter Commit nach Freigabe durch den Taskmanager.
 */
export const entwurfTexte = {
  brand: "Platzhirsch",
  draftBadge: "Demo-Daten",
  theme: { label: "Darstellung", system: "System", light: "Hell", dark: "Dunkel" },
  nav: {
    label: "Hauptnavigation", overview: "Übersicht", history: "Verlauf", settings: "Einstellungen",
    newJob: "Neuer Auftrag", back: "Zurück zur Übersicht",
  },
  plan: {
    load: "Studienplan laden",
    reload: "Studienplan neu laden",
    loading: "Studienplan wird geladen …",
    loaded: (count: number, at: string) => `Studienplan: ${count === 1 ? "1 Planpunkt" : `${count} Planpunkte`} · geladen ${at}`,
    none: "Studienplan noch nicht geladen",
    neededTitle: "Zuerst den Studienplan laden",
    neededText: "Platzhirsch liest deine Planpunkte und Gruppen aus LPIS. Dafür musst du bei der WU angemeldet sein.",
    hasJob: "hat schon einen Auftrag",
  },
  session: {
    LOGGED_IN: (since: string) => `Bei der WU angemeldet seit ${since}`,
    LOGGED_OUT: "Nicht bei der WU angemeldet",
    LOGGING_IN: "Anmeldung läuft …",
    INTERACTIVE_REQUIRED: "Anmeldung mit Bestätigung nötig",
    UNKNOWN: "Anmeldestatus unbekannt",
    openLogin: "Login-Fenster öffnen",
  },
  clock: {
    synced: (offset: string, at: string) => `Uhr abgeglichen · LPIS ${offset} · Messung ${at}`,
    unknown: "Uhr noch nicht abgeglichen",
    alarm: "Uhr unsicher",
    hiddenWarnings: (count: number) => count === 1 ? "1 Hinweis nur im Protokoll" : `${count} Hinweise nur im Protokoll`,
  },
  hero: {
    label: "Nächste Öffnung",
    none: "Keine Öffnung geplant",
    noneHint: "Lege einen Auftrag an und schalte ihn scharf. Platzhirsch meldet dich dann zur Sekunde an.",
    viennaTime: "Wiener Zeit",
    armed: (count: number) => count === 1 ? "1 Auftrag scharf" : `${count} Aufträge scharf`,
    limit: (used: number, max: number) => `${used} von ${max} Plätzen dieser Öffnung belegt`,
    limitReached: "Grenze erreicht: Mehr Aufträge kann Platzhirsch für diese Öffnung nicht sekundengenau auslösen.",
    hint: "LPIS während der Öffnung nicht parallel am Handy öffnen.",
    countdownLabel: (text: string) => `Noch ${text} bis zur Öffnung`,
  },
  attention: {
    title: (count: number) => count === 1 ? "1 Auftrag braucht dich" : `${count} Aufträge brauchen dich`,
    show: "Ansehen",
    details: "Details",
  },
  jobs: {
    title: "Aufträge",
    empty: "Noch keine Aufträge. Lade den Studienplan und lege für einen Planpunkt einen Auftrag an.",
    loadPlan: "Studienplan laden",
    groups: "Wunschgruppen",
    noGroups: "Noch keine Gruppe gewählt",
    waitlist: { firstChoice: "Warteliste: 1. Wahl", none: "Keine Warteliste" },
    opening: "Öffnung",
    openingUnknown: "Öffnung unbekannt",
    openingSource: { page: "aus LPIS", manual: "selbst eingetragen" },
    immediate: "Jetzt anmelden läuft",
    lpisSays: "LPIS sagt:",
    position: (position: number, total: number) => `Platz ${position} von ${total}`,
    lv: (lv: string) => `Gruppe ${lv}`,
    hints: {
      "too-close": "Weniger als 60 Sekunden bis zur Öffnung. Das ist knapp, lieber mehrere Minuten vorher starten.",
      "opening-full": "Diese Öffnung hat schon 5 scharfe Aufträge. Dieser Auftrag kann nicht scharf werden.",
    },
    removeConfirm: {
      label: "Löschen bestätigen",
      question: "Auftrag wirklich löschen?",
      yes: "Ja, löschen",
      no: "Behalten",
    },
    actions: {
      edit: "Bearbeiten",
      arm: "Scharf schalten",
      disarm: "Entschärfen",
      stop: "Stoppen",
      runNow: "Jetzt anmelden",
      result: "Ergebnis ansehen",
      remove: "Löschen",
    },
  },
  phases: {
    DRAFT: "Entwurf",
    READY: "Bereit",
    ARMED: "Scharf",
    PREFLIGHT: "Vorbereitung",
    HOLDING: "Wartet auf Öffnung",
    FINAL_SYNC: "Letzter Abgleich",
    FIRING: "Läuft",
    RECOVERING: "Wird fortgesetzt",
    NEEDS_ATTENTION: "Braucht dich",
    MISSED: "Verpasst",
    REGISTERED: "Fixplatz",
    WAITLISTED: "Warteliste",
    ALREADY_REGISTERED: "Bereits angemeldet",
    NEVER_OPENED: "Nicht geöffnet",
    GAVE_UP: "Kein Platz",
    UNCLEAR: "Unklar",
  },
  /** PR-44 M2: GAVE_UP ohne Platzantwort (Abzeichen und Grund auf Karte, Ergebnis, Verlauf, Alarm). */
  notRegistered: {
    label: "Nicht angemeldet",
    reasons: {
      stopped: "Grund: Du hast den Auftrag gestoppt.",
      "recovery-deadline": "Grund: Das Anmeldefenster ist abgelaufen, während die LPIS-Anmeldung erneuert wurde. Es gab keinen Klick.",
      "too-late-for-login": "Grund: Für die LPIS-Anmeldung war es zu spät. Es gab keinen Klick.",
      other: "Grund: Platzhirsch hat ohne Platzantwort von LPIS aufgehört. Bitte selbst in LPIS nachsehen.",
    },
  },
  editor: {
    titleNew: "Neuer Auftrag",
    titleEdit: "Auftrag bearbeiten",
    planPoint: "Planpunkt",
    choosePlanPoint: "Planpunkt wählen …",
    order: "Wunschreihenfolge",
    orderHint: "Die oberste Gruppe probiert Platzhirsch zuerst. Mit ↑ und ↓ sortieren.",
    up: (lv: string) => `Gruppe ${lv} nach oben`,
    down: (lv: string) => `Gruppe ${lv} nach unten`,
    removeGroup: (lv: string) => `Gruppe ${lv} entfernen`,
    addGroup: "Weitere Gruppe",
    free: (free: number | null, capacity: number | null) =>
      free === null || capacity === null ? "Plätze unbekannt" : free === 0 ? `0 von ${capacity} frei (voll)` : `${free} von ${capacity} frei`,
    waitlist: "Wenn alle meine Gruppen voll sind",
    waitlistFirst: "Auf die Warteliste meiner 1. Wahl",
    waitlistNone: "Keine Warteliste",
    opening: "Öffnungszeit",
    openingFromPage: (time: string) => `Aus LPIS: ${time}`,
    openingMissing: "LPIS zeigt für diesen Planpunkt keine Öffnungszeit.",
    openingManual: "Selbst eintragen (Wiener Zeit)",
    summaryTitle: "So läuft es ab",
    summaryNone: "Wähle einen Planpunkt und mindestens eine Gruppe.",
    summary: (time: string | null, groups: readonly string[], waitlist: "firstChoice" | "none") => {
      const [first, ...rest] = groups;
      const start = time ? `Um ${time} lade ich die Seite neu und melde dich bei ${first} an.` : `Sobald die Öffnungszeit feststeht, melde ich dich bei ${first} an.`;
      const fallback = rest.length > 0 ? ` Ist ${first} voll, nehme ich ${rest.join(", dann ")}.` : "";
      const end = waitlist === "firstChoice"
        ? ` Ist alles voll, trage ich dich auf die Warteliste von ${first} ein.`
        : " Ist alles voll, trage ich dich nirgends ein und melde es dir.";
      return start + fallback + end;
    },
    problems: {
      "plan-point-missing": "Diesen Planpunkt gibt es im Studienplan nicht. Bitte einen anderen wählen.",
      "no-groups": "Bitte mindestens eine Gruppe wählen, jede nur einmal.",
      "no-opening": "LPIS zeigt keine Öffnungszeit. Bitte die Zeit selbst eintragen.",
      "plan-point-conflict": "Für diesen Planpunkt gibt es schon einen Auftrag. Pro Planpunkt ist nur einer erlaubt.",
    },
    cancel: "Abbrechen",
    save: "Speichern",
    saveAndArm: "Speichern und scharf schalten",
  },
  result: {
    title: "Ergebnis",
    timeline: "Zeitstrahl",
    timelineNote: "Zeiten in LPIS-Zeit, relativ zur Öffnung.",
    opening: "Öffnung",
    check: "In LPIS gegenprüfen",
    checkNote: "Öffne LPIS selbst im Browser und sieh unter „Anmeldungen“ nach.",
    unclearAction: "Bitte jetzt selbst in LPIS prüfen, ob du angemeldet bist.",
    noTimeline: "Für diesen Auftrag gibt es keinen Zeitstrahl.",
    timelineMissing: "Den Zeitstrahl liefert Platzhirsch nach dem Anschluss an die Anmelde-Engine. Die Meldungen stehen im Verlauf.",
    notFinished: "Dieser Auftrag ist noch nicht abgeschlossen.",
  },
  history: {
    title: "Verlauf",
    results: "Abgeschlossene Aufträge",
    noResults: "Noch kein Auftrag abgeschlossen.",
    protocol: "Protokoll dieser Sitzung",
    protocolHint: "Alle Meldungen seit dem Start von Platzhirsch, neueste zuerst. Nach einem Neustart beginnt das Protokoll neu.",
    noProtocol: "Noch keine Meldungen.",
    general: "Allgemein",
    levels: { info: "Info", result: "Ergebnis", alarm: "Alarm" },
  },
  settings: {
    title: "Einstellungen",
    appearance: "Darstellung",
    appearanceHint: "Folgt sonst der Einstellung deines Systems. Die Wahl wird gemerkt.",
    dryRun: {
      title: "Trockenlauf mit Messexport",
      text: "Übt den kompletten Ablauf mit 5 erfundenen Aufträgen gegen einen Übungs-LPIS auf deinem eigenen Rechner (127.0.0.1). Es geht nichts an die WU. Platzhirsch misst 20 Läufe und speichert die Messdaten als Datei.",
      start: "Trockenlauf starten",
      running: (run: number, runs: number) => `Lauf ${run} von ${runs} …`,
      busy: "Ein Trockenlauf läuft schon.",
      unavailable: "Erst nach dem Anschluss an die Anmelde-Engine verfügbar. Bis dahin startet der Test die Messung (Anleitung „Messung S18“).",
      failed: "Der Trockenlauf ist abgebrochen. Es wurde nichts an LPIS gesendet. Bitte erneut starten.",
      passed: (within: number, runs: number) => `Bestanden: ${within} von ${runs} Läufen innerhalb von 10 ms.`,
      missed: (within: number, runs: number) => `Nicht bestanden: nur ${within} von ${runs} Läufen innerhalb von 10 ms.`,
      numbers: (median: string, max: string) => `Median ${median} · größter Wert ${max}`,
      saved: (file: string) => `Messdaten gespeichert als ${file}. Schick diese Datei an das Team.`,
      demoNote: "Im Klickdummy sind die Werte erfunden.",
    },
    testAlarm: {
      title: "Alarm testen",
      text: "Spielt den Alarm einmal ab: Benachrichtigung, Fenster nach vorn und Ton. So prüfst du vor einer Öffnung, ob du ihn hörst und siehst. Laufende Aufträge ändert der Test nicht.",
      start: "Alarm testen",
      sent: "Testalarm gesendet. Hast du den Ton gehört und die Benachrichtigung gesehen? Wenn nicht: Ton und Mitteilungen deines Systems für Platzhirsch prüfen.",
      failed: "Der Testalarm ging nicht. Bitte Platzhirsch neu starten und erneut testen.",
    },
  },
  alarm: {
    title: "Platzhirsch braucht dich",
    acknowledge: "Bestätigen",
  },
  /** Strom- und Netzhinweise (T5, AC-14, UI-5b); Symbol und Text, nie nur Farbe. */
  powerLabel: "Hinweise zu Strom und Netz",
  power: {
    "battery-low": "Akku unter 20 %. Bitte das Netzteil anschließen, damit der Rechner bis zur Öffnung wach bleibt.",
    "battery-unknown": "Der Rechner läuft auf Akku, den Akkustand kann Platzhirsch nicht lesen. Bitte das Netzteil anschließen.",
    "network-lost": "Keine Internetverbindung. Deine Aufträge bleiben scharf, aber ohne Verbindung kann Platzhirsch dich nicht anmelden.",
    "network-back": "Die Internetverbindung ist wieder da.",
  },
  /**
   * OS-Benachrichtigung (T5, AC-16, UI-5b): Der Host schlägt hier nach (`AlarmTexts`). Keine LPIS-Texte, keine Namen:
   * Die Benachrichtigung kann auf dem Sperrbildschirm stehen. „Kein Platz“ klingt nicht nach Erfolg (D-205).
   */
  osNotification: {
    title: "Platzhirsch",
    fallback: "Platzhirsch braucht dich. Bitte die App öffnen.",
    bodies: {
      "job.result.success": "Angemeldet: Fixplatz erhalten.",
      "job.result.waitlist": "Auf der Warteliste eingetragen.",
      "job.result.no-place": "Kein Platz erhalten. Details in der App.",
      // PR-44 M2: ohne Platzantwort nie „Kein Platz“, sondern „Nicht angemeldet“ mit Grund.
      "job.result.not-registered.stopped": "Nicht angemeldet: Du hast den Auftrag gestoppt.",
      "job.result.not-registered.recovery-deadline": "Nicht angemeldet: Das Anmeldefenster ist abgelaufen, während die LPIS-Anmeldung erneuert wurde.",
      "job.result.not-registered.too-late-for-login": "Nicht angemeldet: Für die LPIS-Anmeldung war es zu spät.",
      "job.result.not-registered.other": "Nicht angemeldet. Den Grund siehst du in der App.",
      "job.result.gave-up": "Die Gruppe wurde nicht geöffnet. Platzhirsch hat ohne Klick aufgehört.",
      "job.result.unclear": "Das Ergebnis ist unklar. Bitte selbst in LPIS nachsehen.",
      "job.result.missed": "Eine Öffnung ist verpasst. Bitte die App öffnen.",
      "settings.test-alarm": "Das ist ein Testalarm. Wenn du ihn siehst, funktionieren die Benachrichtigungen.",
    } as Readonly<Record<string, string>>,
  },
  errors: {
    "invalid-payload": "Die Eingabe war unvollständig. Bitte die Felder prüfen.",
    "unknown-job": "Diesen Auftrag gibt es nicht mehr. Die Übersicht wurde aktualisiert.",
    "invalid-transition": "Das geht in diesem Zustand nicht.",
    "guard-failed": "Der Auftrag ist noch nicht vollständig. Bitte die markierten Felder prüfen.",
    "opening-full": "Für diese Öffnung laufen schon 5 Aufträge. Entschärfe einen anderen oder wähle eine andere Öffnung.",
    unavailable: "LPIS ist gerade nicht erreichbar. Bitte die Anmeldung prüfen.",
    "opening-running": "Die Aufträge dieser Öffnung laufen schon. Ein weiterer kann jetzt nicht mehr dazukommen.",
    "opening-passed": "Diese Öffnung ist schon vorbei. Du kannst „Jetzt anmelden“ wählen.",
    "too-many-jobs": "Es laufen schon 10 Aufträge. Mehr gleichzeitig sind nicht möglich.",
  },
  /**
   * Vorgriff auf LB-40c-A (agent/worker-3-40c, `texts.notify`): Wortlaut unverändert von dort übernommen, damit der
   * Entwurf die neuen Codes zeigen kann. Nach dem Merge entfallen diese Einträge.
   */
  notifyVorgriff: {
    "job.network-warning": "Kurz keine Verbindung zu LPIS. Der Auftrag bleibt scharf und versucht es beim nächsten Takt erneut.",
    "job.started-too-late": "Der Auftrag wurde zu kurz vor der Öffnung gestartet und lädt nicht mehr. Ab der Öffnung kannst du ‚Jetzt anmelden‘ wählen.",
    "job.opening-full": "Für diese Öffnung laufen schon 5 Aufträge. Mehr gleichzeitig kann Platzhirsch nicht sekundengenau auslösen.",
  },
  demo: {
    timeline: {
      request: "Anfrage bei LPIS angekommen",
      page: "Seite geladen",
      click: (lv: string) => `Klick auf „anmelden“ bei ${lv}`,
      confirmed: "LPIS hat geantwortet",
    },
  },
} as const;
