/**
 * Entwurfstexte des Klickdummys (UI-1, OR-UI1 §3 „Texte im Entwurf“). Befristete Ausnahme von P-004 nur für den
 * Entwurfszweig: UI-4 überführt diese Texte nach `src/renderer/texte.ts` und löscht die Datei. Vorhandene Schlüssel
 * aus `texte.ts` werden dort gelesen, nicht hier wiederholt.
 */
export const entwurfTexte = {
  brand: "Platzhirsch",
  draftBadge: "Entwurf · Demo-Daten",
  theme: { label: "Darstellung", system: "System", light: "Hell", dark: "Dunkel" },
  nav: { overview: "Übersicht", newJob: "Neuer Auftrag", back: "Zurück zur Übersicht" },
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
    checkNote: "Im Entwurf ohne Funktion.",
    unclearAction: "Bitte jetzt selbst in LPIS prüfen, ob du angemeldet bist.",
    noTimeline: "Für diesen Auftrag gibt es keinen Zeitstrahl.",
  },
  alarm: {
    title: "Platzhirsch braucht dich",
    acknowledge: "Verstanden",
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
