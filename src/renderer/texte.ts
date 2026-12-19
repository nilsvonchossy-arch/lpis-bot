import { clockConfig, engineConfig } from "../core/config.js";

/** PR-28 G8 (P-004): Grenze je Öffnung aus der zentralen Konfiguration, nicht als feste Zahl im Text. */
const perOpening = engineConfig.maxJobsPerOpening;
// LB-VORLAUF (D-347 A2): Grenzen des Vorlaufs nur aus der Konfiguration, hier nur als Text formatiert.
const decimal = (value: number) => String(value).replace(".", ",");
const maxLead = decimal(engineConfig.openingSendLead);
/** D-348: Standard-Vorlauf (−arrivalOffset, 2 s) und späteste Ankunft (arrivalOffsetMax, +20 ms). */
const defaultLead = decimal(-clockConfig.arrivalOffset);
const latestArrivalMs = Math.round(clockConfig.arrivalOffsetMax * 1000);
const minLead = decimal(-clockConfig.arrivalOffsetMax).replace("-", "−");
/** OR-HOST §4: Höchstzahl gleichzeitiger Aufträge, ebenfalls aus der Konfiguration. */
const parallelJobs = engineConfig.maxParallelJobs;

/** Meldungen aus Auftrag und Session (LB-15, EngineNotice `notify`), Schlüssel = Code. */
const notify = {
  "job.disarmed": "Der Auftrag ist nicht mehr scharf.",
  "job.session-changed": "Die LPIS-Anmeldung wurde während des Wartens erneuert. Platzhirsch prüft die Kursseite neu und setzt den Auftrag fort.",
  // UI-G3 (PR-65 G-3, D-305): ohne Übernahme des sichtbaren Logins setzt nur die stille Neuanmeldung den Auftrag fort.
  "job.attention.login": "Die LPIS-Anmeldung ist abgelaufen. Platzhirsch versucht eine neue Anmeldung ohne Eingabe. Gelingt das nicht oder verlangt LPIS eine Eingabe, endet dieser Auftrag. Dann bitte über „Login-Fenster öffnen“ anmelden und den Auftrag neu starten.",
  "job.attention.lv-missing": "Eine gewählte Lehrveranstaltung ist auf der Kursseite nicht mehr zu finden. Bitte den Auftrag prüfen.",
  "job.attention.layout": "Die Kursseite sieht anders aus als erwartet. Bitte selbst in LPIS nachsehen.",
  "job.attention.opening-changed": "Die Öffnungszeit in LPIS hat sich geändert. Bitte den Auftrag prüfen.",
  "job.attention.lpis-status": "LPIS meldet ein Problem mit dieser Anmeldung. Bitte den LPIS-Text lesen.",
  "job.attention.clock": "Die Uhr ist instabil. Bitte den Uhrstatus prüfen.",
  "job.attention.network": "Keine Verbindung zu LPIS. Bitte das Netzwerk prüfen.",
  "job.network-warning": "Kurz keine Verbindung zu LPIS. Der Auftrag bleibt scharf und versucht es beim nächsten Takt erneut.",
  "job.network-alarm": "LPIS ist wiederholt nicht erreichbar. Der Auftrag bleibt scharf; bitte das Netzwerk prüfen.",
  // Entwurf, Übernahme worker-3 vor main (LB-34-AUDIT-N6, OR-SESSION-C §3; worker-3 wegen Konto-2-Grenze gesperrt).
  // Entwurf, Übernahme worker-3 vor main (LB-34-AUDIT-N8, OR-SESSION-D D4).
  "course-tab.login-host-loaded": "Ein Kurs-Tab hat die Anmeldeseite geladen, obwohl das gesperrt sein sollte. Platzhirsch meldet sich neu an; bitte den Vorfall melden.",
  "job.unexpected-page": "LPIS hat eine unerwartete Seite gezeigt. Der Auftrag bleibt scharf und lädt beim nächsten Takt neu; die Anmeldung bleibt bestehen.",
  "job.started-too-late": "Der Auftrag wurde zu kurz vor der Öffnung gestartet und lädt nicht mehr. Ab der Öffnung kannst du ‚Jetzt anmelden‘ wählen.",
  "job.unclear-start": "Platzhirsch kann nicht sicher sagen, ob eine Seite geladen wurde. Der Auftrag ist angehalten; bitte in LPIS nachsehen.",
  "job.session-ttl-capped": "Die konfigurierte Session-Dauer ist ungültig. Platzhirsch verwendet eine Dauer von höchstens 30 Minuten.",
  "job.early-session-renewal-failed": "Die frühe WU-Anmeldung war nicht erfolgreich. Platzhirsch prüft die Anmeldung vor der Öffnung erneut.",
  "job.clock-measure-truncated": "Die Uhrmessung konnte nicht rechtzeitig abgeschlossen werden. Platzhirsch verwendet verfügbare Messwerte oder die PC-Uhr. Die Auslösung kann ungenauer sein.",
  "job.opening-full": `Für diese Öffnung laufen schon ${perOpening} Aufträge. Mehr gleichzeitig kann Platzhirsch nicht sekundengenau auslösen. Entschärfe einen anderen Auftrag oder wähle eine andere Öffnung.`,
  "opening.window-widened": "Die Uhrmessung hat sich verschoben. Platzhirsch zählt die Seitenaufrufe um die Öffnung vorsichtshalber über ein längeres Fenster.",
  "opening.anchor-estimated": "Die Öffnungszeit ist nur geschätzt, weil keine frische Uhrmessung vorlag. Der Auftrag läuft weiter.",
  "job.attention.load-brake": "Platzhirsch hat die Anmeldungen dieser Öffnung angehalten, weil ungewöhnlich viele Seitenaufrufe entstanden sind. Bitte selbst in LPIS nachsehen.",
  "job.attention.exception": "Bei diesem Auftrag ist ein unerwarteter Fehler aufgetreten. Andere Aufträge laufen weiter. Bitte selbst in LPIS nachsehen.",
  "job.tab-recreated": "Der Tab dieses Auftrags wurde neu geöffnet. Der Auftrag läuft weiter.",
  "job.outcome.REGISTERED": "Angemeldet: Fixplatz erhalten.",
  "job.outcome.WAITLISTED": "Auf der Warteliste eingetragen.",
  "job.outcome.ALREADY_REGISTERED": "Du warst bereits angemeldet.",
  "job.outcome.NEVER_OPENED": "Die Anmeldung hat sich nicht geöffnet. Bitte die Öffnungszeit in LPIS prüfen.",
  "job.outcome.GAVE_UP": "Der Auftrag ist ohne Anmeldung beendet. Bitte prüfe das Ergebnis.",
  "job.fire.network": "Die Kursseite konnte zuletzt nicht geladen werden. Bitte prüfe deine Verbindung zu LPIS.",
  "job.fire.button-changed": "Die Schaltfläche für die Anmeldung hat sich vor dem Klick geändert. Bitte prüfe die Kursseite in LPIS.",
  "job.outcome.UNCLEAR": "Das Ergebnis ist unklar. Bitte selbst in LPIS nachsehen.",
  "job.stopped-by-user": "Du hast den Auftrag gestoppt. Platzhirsch sendet für ihn nichts mehr an LPIS.",
  "job.rearmed-after-restart": "Nach dem Neustart wieder scharf.",
  "job.missed": "Die Öffnung ist verpasst. Du kannst jetzt selbst „Jetzt anmelden“ wählen.",
  "job.interrupted-while-firing": "Platzhirsch wurde während der Anmeldung beendet. Bitte in LPIS prüfen, ob die Anmeldung geklappt hat.",
  "job.invalid-transition": "Interner Ablauffehler bei diesem Auftrag. Bitte selbst in LPIS nachsehen.",
  "job.guard-failed": "Der Auftrag kann so nicht starten (Planpunkt, Gruppen, Öffnungszeit oder ein zweiter Auftrag zum selben Planpunkt). Bitte den Auftrag prüfen.",
  "job.session-unavailable": "Keine LPIS-Anmeldung möglich. Dieser Auftrag ist beendet. Bitte über „Login-Fenster öffnen“ anmelden und den Auftrag neu starten.",
  "job.opening-rejected": "Die Öffnungszeit auf der Kursseite hat ein unerwartetes Format. Bitte die Öffnungszeit selbst eintragen.",
  "job.click-refused": "Platzhirsch konnte den Anmeldebutton nicht sicher prüfen. Bitte selbst in LPIS nachsehen.",
  "job.synthetic-signature-live": "Für diese Aktion fehlt eine in LPIS bestätigte Schaltfläche. Der automatische Klick ist gesperrt. Bitte führe die Aktion selbst in LPIS aus.",
  "job.click-synthetic-signature": "Platzhirsch kennt diesen Anmeldebutton bisher nur aus dem Testsystem. Bitte melde dich selbst in LPIS an.",
  // D-250 F5: Rückfrage im Hauptprozess abgebrochen oder Auftrag inzwischen geändert (Entwurfstext, Übernahme durch worker-3).
  "job.arm-cancelled": "Nicht scharf geschaltet: Die Rückfrage wurde abgebrochen oder der Auftrag hat sich inzwischen geändert. Bitte den Auftrag prüfen und bei Bedarf erneut scharf schalten.",
  "fire.late-join": "Dieser Auftrag kam zu spät zum gemeinsamen Startpunkt der Öffnung und startet einzeln. Die Reihenfolge der Aufträge ist dadurch nicht garantiert.",
  // LB-VORLAUF (D-346): Vorlauf je Auftrag; alle Aufträge einer Öffnung starten gemeinsam.
  "job.arrival-mismatch": "Für diese Öffnung läuft schon ein Auftrag mit anderem Vorlauf. Alle Aufträge einer Öffnung starten gemeinsam; bitte denselben Vorlauf wählen.",
  "fire.arrival-kept": "Ein anderer Auftrag dieser Öffnung hat einen anderen Vorlauf. Dieser Auftrag startet gemeinsam mit ihm, nicht mit seinem eigenen Vorlauf.",
  "fire.gate-error": "Der gemeinsame Startpunkt der Öffnung ist fehlgeschlagen. Dieser Auftrag hat nichts gesendet. Bitte selbst in LPIS nachsehen.",
  "job.final-sync-unchecked": "Die letzte Prüfung vor der Öffnung kam nicht rechtzeitig zurück. Der Auftrag bleibt scharf und prüft die Seite beim ersten Laden zur Öffnung.",
  "job.too-late-for-login": "Die LPIS-Anmeldung hätte erst nach dem Ende des Anmeldefensters stattfinden können. Der Auftrag wurde aufgegeben. Bitte selbst in LPIS nachsehen.",
  "job.recovery-deadline": "Das Anmeldefenster ist abgelaufen, während die LPIS-Anmeldung erneuert wurde. Es ist kein Klick erfolgt. Bitte selbst in LPIS nachsehen.",
  "job.click-outcome-unknown": "Nach dem Klick kam keine sichere Antwort (z. B. Absturz, Verbindungsfehler oder Abmeldung). Bitte in LPIS prüfen, ob du angemeldet bist.",
  "session.expired": "Die LPIS-Anmeldung ist abgelaufen. Melde dich bei Bedarf über „Login-Fenster öffnen“ neu an.",
  // UI-G3: Aufträge, die auf eine Anmeldung warten, laufen nach einer Anmeldung im Login-Fenster nicht von selbst weiter.
  "session.login-failed": "Die automatische LPIS-Anmeldung ist fehlgeschlagen. Aufträge, die darauf gewartet haben, sind beendet. Bitte über „Login-Fenster öffnen“ anmelden.",
  "session.interactive-required": "LPIS verlangt eine Anmeldung mit Passwort oder Bestätigung. Bitte über „Login-Fenster öffnen“ anmelden. Aufträge, die darauf warten, laufen danach nicht von selbst weiter.",
  // UI-G3: Die App öffnet das Fenster nicht selbst, nur über den Knopf.
  // LB-HOST1-N7 (OR-HOST-D F1, D-307): Erneuerung verlangt Eingabe, bestehende Session gilt weiter (Auftrag läuft).
  // LB-HOST1-N8 (GP74 F1/F2, D-308).
  "session.app-login-deferred": "Die Anmeldung ist angekommen, Platzhirsch kann sie gerade aber nicht übernehmen, weil ein Auftrag sein Anmeldefenster schützt. Bitte nach dieser Öffnung erneut über „Login-Fenster öffnen“ anmelden.",
  "session.login-busy": "Platzhirsch meldet sich gerade selbst an. Das Login-Fenster öffnet sich erst danach. Bitte kurz warten und dann erneut versuchen.",
  // PR-65h G-13 (LB-HOST1-F2V): zweiter Klick, während das sichtbare Login-Fenster schon offen ist.
  "session.login-window-open": "Das Login-Fenster ist schon offen. Bitte dort anmelden und es danach schließen.",
  "session.renewal-interactive-required": "Die Anmeldung läuft ab und kann nicht automatisch verlängert werden. Bitte jetzt in der App anmelden.",
  "session.show-login-window": "Für die LPIS-Anmeldung ist das Login-Fenster nötig. Es öffnet sich über „Login-Fenster öffnen“.",
  "session.hide-login-window": "Bei LPIS angemeldet.",
  "session.data-cleared": "Die gespeicherten Anmeldedaten wurden gelöscht.",
  "session.invalid-transition": "Interner Ablauffehler bei der LPIS-Anmeldung. Bitte starte Platzhirsch neu und melde dich erneut an.",
  // D-197 (OR-POST §2): gesperrtes Absenden in einem Kurs-Tab; in FIRING meldet der Host zusätzlich „Klick verhindert“.
  "session.submit-blocked": "Platzhirsch hat ein Absenden in LPIS gesperrt, das nicht von einem freigegebenen Klick kam. Es wurde nichts gesendet. Melde dich bei Bedarf selbst in LPIS an.",
} as const;

/** Auftragsliste (LB-40c-A): Anzeige der Wartelistenposition und Hinweise beim Anlegen bzw. Starten. */
const jobList = {
  waitlistPosition: (position: number, total: number) => `Warteliste Platz ${position} von ${total}`,
  waitlist: "Warteliste",
  tooClose: "Die Öffnung ist weniger als 60 Sekunden entfernt. Das ist zu knapp, lieber mehrere Minuten vorher starten.",
  openingFull: `Für diese Öffnung sind schon ${perOpening} Aufträge angelegt. Mehr gleichzeitig kann Platzhirsch nicht sekundengenau auslösen. Entschärfe einen anderen Auftrag oder wähle eine andere Öffnung.`,
  /** OR-HOST §4 (LB-40c-A-N4): Ablehnungen beim Anlegen bzw. Starten, nach Fehlercode des Hosts. */
  errors: {
    "opening-running": "Die Aufträge für diese Öffnung laufen schon. Ein neuer Auftrag kann jetzt nicht mehr dazukommen. Lege ihn für eine spätere Öffnung an oder melde dich selbst in LPIS an.",
    "opening-passed": "Diese Öffnung ist schon vorbei. Möglich ist nur noch „Jetzt anmelden“.",
    "too-many-jobs": `Es laufen schon ${parallelJobs} Aufträge. Mehr gleichzeitig kann Platzhirsch nicht sicher auslösen. Entschärfe einen anderen Auftrag oder warte, bis einer fertig ist.`,
  },
} as const;

export const texts = {
  title: "Platzhirsch",
  clock: {
    warnings: {
      "local-fallback": "Uhrabgleich fehlgeschlagen: Es gilt die PC-Uhr. Die Anmeldung kann bis zu einer halben Sekunde daneben liegen. Bitte prüfe das Netzwerk.",
      "web-inconsistent": "Die LPIS-Serverzeit war widersprüchlich. Der Abgleich ist unsicher, bitte Netzwerk prüfen.",
      "web-imprecise": "Die LPIS-Serverzeit ließ sich nur ungenau bestimmen. Der Klick kann zu früh kommen. Bitte prüfe das Netzwerk.",
      "clock-drift": "Die PC-Uhr ist instabil: Sie hat sich zwischen zwei Messungen deutlich verstellt. Bitte gleiche die Systemuhr ab.",
      "web-clamped": "Die Schätzung der LPIS-Serverzeit lag außerhalb der sicheren Grenzen und wurde angepasst. Der Klick kommt eher etwas später.",
      "web-outliers": "Einzelne Zeitmessungen bei LPIS wichen ab und wurden verworfen.",
      "trip-default": "Die Laufzeit zu LPIS ließ sich nicht messen. Es gilt ein Schätzwert, der Klick kann etwas früher oder später ankommen.",
      "ntp-imprecise": "Der Zeitserver antwortete zu langsam für eine genaue Messung und wurde nicht verwendet.",
      "ntp-rejected": "Der Zeitserver widerspricht der LPIS-Serverzeit. Es gilt die LPIS-Serverzeit.",
      "web-unavailable": "LPIS-Serverzeit nicht messbar, es gilt der Zeitserver.",
      "ntp-clamped": "Zeitserver-Wert an die LPIS-Serverzeit angeglichen.",
    },
  },
  notify,
  jobList,
  /** Sichtbares Login-Fenster der App (UI-3-H2 §4 Punkt 3); ohne Adressen und ohne Session-Pfad. */
  login: {
    title: "Platzhirsch · Bei LPIS anmelden",
    halted: "Anmeldung angehalten",
    blocked: "Die Anmeldung wollte auf eine Seite außerhalb von WU und Microsoft-Login wechseln. Platzhirsch hat das gestoppt. Bitte schließe das Fenster und versuche es noch einmal.",
    idle: "Im Login-Fenster ist lange nichts passiert. Platzhirsch hat die Anmeldung angehalten. Bitte schließe das Fenster und starte die Anmeldung neu.",
    // UI-3-ANSCHLUSS: geladene OIDC-Fehlerantwort im sichtbaren Login-Fenster (LoginTexts, LB-ERK3-INT).
    oidcError: "Der WU-Login hat eine Fehlermeldung zurückgegeben. Bitte schließe das Fenster und starte die Anmeldung neu.",
    ok: "OK",
    failed: "Platzhirsch · Login-Seite konnte nicht geladen werden",
  },
  greeting: "Hallo, Platzhirsch!",
  /**
   * Hilfe-Inhalte (AC-22) als reine Daten; die Ansicht folgt nach der Sichtabnahme. Nur Aussagen, die die App heute
   * wirklich einhält (docs/plan/01 §4 und §7, docs/fortschritt.md); Zahlen aus der Konfiguration.
   */
  help: {
    faq: [
      {
        frage: "Sieht Platzhirsch mein Passwort?",
        antwort: "Nein. Du meldest dich selbst im Login-Fenster der WU an. Platzhirsch liest nie ein Passwort und tippt auch keines ein.",
      },
      {
        frage: "Meldet Platzhirsch mich auch von Lehrveranstaltungen ab?",
        antwort: "Nein. Platzhirsch meldet dich nie ab und trägt dich nirgends aus. Abmelden kannst du dich nur selbst in LPIS.",
      },
      {
        frage: "Meldet Platzhirsch mich auch zu Prüfungen an?",
        antwort: "Nein. Platzhirsch meldet nur zu Lehrveranstaltungen an. Prüfungen meldest du selbst in LPIS an.",
      },
      {
        frage: "Wann klickt Platzhirsch wirklich in LPIS?",
        antwort: "Nur für Lehrveranstaltungen, die du wirklich willst: Du legst dafür einen Auftrag an und schaltest ihn scharf, oder du wählst „Jetzt anmelden“. Solange Platzhirsch den Anmeldebutton in LPIS noch nicht bestätigt kennt, bleibt der automatische Klick gesperrt. Platzhirsch wartet dann trotzdem auf die Öffnung und alarmiert dich, damit du dich selbst anmeldest.",
      },
      {
        frage: "Wie lege ich einen Auftrag an?",
        antwort: "Lade zuerst den Studienplan. Wähle dann „Neuer Auftrag“, einen Planpunkt und deine Gruppen in der Reihenfolge, in der du sie willst. Lege fest, ob du bei vollen Gruppen auf die Warteliste willst, und prüfe die Öffnungszeit. Speichere den Auftrag und schalte ihn scharf.",
      },
      {
        frage: "Was muss bis zur Öffnung laufen?",
        antwort: "Dein Rechner muss eingeschaltet sein und Platzhirsch muss offen bleiben. Du musst bei der WU angemeldet sein und der Rechner braucht Internet. Schließe am besten das Netzteil an. Öffne LPIS während der Öffnung nicht parallel am Handy.",
      },
      {
        frage: "Kann ich üben, ohne dass etwas an die WU geht?",
        antwort: "Ja. In den Einstellungen übt der Trockenlauf den ganzen Ablauf gegen einen Übungs-LPIS auf deinem eigenen Rechner. Mit „Alarm testen“ prüfst du, ob du den Alarm hörst und siehst.",
      },
      {
        frage: "Was passiert, wenn kein Platz frei ist?",
        antwort: "Das hängt von deiner Wartelistenregel ab: Platzhirsch trägt dich auf die Warteliste deiner 1. Wahl ein oder nirgends. Das Ergebnis sagt dir ehrlich, was passiert ist. „Kein Platz“ gilt nie als Erfolg. Prüfe das Ergebnis bei Bedarf in LPIS gegen.",
      },
    ],
    troubleshooting: [
      {
        problem: "Die LPIS-Anmeldung ist abgelaufen.",
        loesung: "Wähle „Login-Fenster öffnen“, melde dich an und schließe das Fenster. Aufträge, die auf die Anmeldung gewartet haben, sind beendet. Starte sie danach neu.",
      },
      {
        problem: "Das Login-Fenster hängt oder wurde angehalten.",
        loesung: "Schließe das Fenster und öffne es über „Login-Fenster öffnen“ noch einmal. Platzhirsch hält die Anmeldung an, wenn sie die Seiten von WU und Microsoft verlassen will oder lange nichts passiert.",
      },
      {
        problem: "Keine Verbindung zu LPIS.",
        loesung: "Prüfe dein Netzwerk. Ein scharfer Auftrag bleibt scharf und versucht es beim nächsten Takt erneut. Ist LPIS selbst nicht erreichbar, hilft nur Warten.",
      },
      {
        problem: "Die Uhr ist unsicher oder der Uhrabgleich ist fehlgeschlagen.",
        loesung: "Prüfe dein Netzwerk und gleiche die Systemuhr ab. Ohne Abgleich gilt die PC-Uhr, dann kann die Anmeldung bis zu einer halben Sekunde daneben liegen.",
      },
      {
        problem: "Die Kursseite sieht anders aus als erwartet oder eine Gruppe fehlt.",
        loesung: "Sieh selbst in LPIS nach und melde dich bei Bedarf von Hand an. Prüfe danach deinen Auftrag und wähle die Gruppen neu.",
      },
      {
        problem: "Das Ergebnis ist unklar.",
        loesung: "Öffne LPIS selbst im Browser und sieh unter „Anmeldungen“ nach, ob du angemeldet bist.",
      },
    ],
    glossary: [
      {
        begriff: "Planpunkt",
        erklaerung: "Ein Eintrag in deinem Studienplan, für den du dich anmeldest. Zu einem Planpunkt gehören eine oder mehrere Gruppen. Pro Planpunkt ist nur ein Auftrag erlaubt.",
      },
      {
        begriff: "Gruppe",
        erklaerung: "Eine Lehrveranstaltung mit eigener LV-Nummer und eigener Platzzahl, bei der du dich anmeldest.",
      },
      {
        begriff: "Auftrag",
        erklaerung: "Deine Anweisung an Platzhirsch: für welchen Planpunkt, in welcher Reihenfolge der Gruppen, mit welcher Wartelistenregel und zu welcher Öffnungszeit.",
      },
      {
        begriff: "Scharf",
        erklaerung: "Ein scharfer Auftrag wartet auf die Öffnung und meldet dich dann an. Mit „Entschärfen“ nimmst du ihn zurück.",
      },
      {
        begriff: "Wartelistenregel",
        erklaerung: "Sie legt fest, was Platzhirsch tut, wenn alle deine Gruppen voll sind: auf die Warteliste deiner 1. Wahl oder keine Warteliste.",
      },
      {
        begriff: "Öffnungszeit",
        erklaerung: "Der Zeitpunkt, ab dem LPIS die Anmeldung für einen Planpunkt freigibt, in Wiener Zeit. Platzhirsch liest sie aus LPIS. Fehlt sie, trägst du sie selbst ein.",
      },
      {
        begriff: "Vorlauf",
        erklaerung: `Die Sekunden vor der Öffnung, zu denen Platzhirsch die Seite neu lädt. Leer heißt: Standard von ${defaultLead} Sekunden, wie von Hand. Alle Aufträge einer Öffnung brauchen denselben Vorlauf.`,
      },
      {
        begriff: "Session",
        erklaerung: "Deine Anmeldung bei LPIS. Sie läuft nach etwa 30 Minuten ab. Platzhirsch versucht vor der Öffnung, sie still zu erneuern. Verlangt LPIS eine Eingabe, meldest du dich über „Login-Fenster öffnen“ an.",
      },
      {
        begriff: "Übungs-LPIS",
        erklaerung: "Ein Nachbau von LPIS, der nur auf deinem eigenen Rechner (127.0.0.1) läuft. Hier übt der Trockenlauf. Es geht nichts an die WU.",
      },
      {
        begriff: "Trockenlauf",
        erklaerung: "Ein Übungslauf mit erfundenen Aufträgen gegen den Übungs-LPIS. Du startest ihn in den Einstellungen.",
      },
      {
        begriff: "Prüflauf",
        erklaerung: "Ein Test gegen das echte LPIS, bei dem Platzhirsch nie klickt. In dieser Fassung gibt es ihn in der App noch nicht.",
      },
    ],
  },
  exploration: {
    title: "LPIS-Erkundung",
    description: "Die App liest Studienplan, LV- und Prüfungsseiten. Den Login führst du selbst durch.",
    loginTitle: "Platzhirsch · WU-Login",
    loginFailed: "Platzhirsch · Login-Seite konnte nicht geladen werden",
    // OR-ERK1 §3 (L5): Hinweise im Login-Fenster, nie mit Adresse.
    loginHalted: "Login angehalten",
    loginBlocked: "Die Weiterleitung wurde blockiert. Schließe dieses Fenster und wähle danach „Bericht speichern“. Der Bericht zeigt, wo der Login hing.",
    loginIdle: "Hier geht es seit einigen Minuten nicht weiter. Musst du nichts mehr eingeben, schließe dieses Fenster und wähle danach „Bericht speichern“.",
    loginOidcError: "Der WU-Login hat eine Fehlermeldung zurückgegeben. Schließe dieses Fenster und wähle danach „Bericht speichern“.",
    loginHintOk: "Verstanden",
    // F5 (LB-45b): Testnetzriegel aktiv (PLATZHIRSCH_TESTNETZ=sperren), im Fenstertitel.
    testNetworkActive: "TESTNETZ AKTIV – keine Verbindung zu LPIS möglich",
    names: "Sichtbare Namen zur Anonymisierung (optional, ein Name je Zeile)",
    login: "Login öffnen und Rundgang starten",
    restart: "Neustart prüfen",
    silent: "Still erneut anmelden",
    idle: "Session nach 35 Minuten prüfen",
    idleDue: "Sitzungsprüfung möglich in",
    sessionPathChanged: "Sitzungspfad gewechselt",
    export: "Bericht speichern",
    fileType: "JSON-Bericht",
    working: "Erkundung läuft …",
    results: {
      error: "Der Schritt ist fehlgeschlagen. Bitte versuche es noch einmal.",
      "login-closed": "Login-Fenster geschlossen. Beobachtete Hosts wurden erfasst.",
      saved: "Bericht gespeichert.",
      "not-ready": "Diese Prüfung ist noch nicht verfügbar.",
    },
    pages: { plan: "Studienplan", course: "LV-Seite", exam: "Prüfungsseite", "number-entry": "Nummerneingabe" },
    pageResults: {
      captured: "erfasst",
      "not-found": "kein Ansichtslink gefunden",
      blocked: "Ansichtslink gesperrt",
      unavailable: "Seite nicht auswertbar",
    },
    notices: {
      "checkpoint-discarded": "Alter Zwischenstand verworfen und gelöscht. Bitte den Rundgang neu starten.",
    },
    probeResults: {
      direct: "Session aktiv",
      silent: "stiller Re-Login erfolgreich",
      "manual-required": "manueller Login erforderlich",
      expired: "Session abgelaufen",
      unavailable: "Ergebnis offen",
    },
  },
  /**
   * Oberfläche der App (UI-4, UI-5b; LB-UI-INT): überführt aus dem Entwurf (`entwurf-texte.ts`, gelöscht). Doppelte
   * Aussagen verweisen auf `notify`/`jobList`, statt sie zu wiederholen (P-004, eine Quelle). „Kein Platz“ wirkt nie
   * wie Erfolg (D-205, E-033).
   */
  app: {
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
      lv: (lv: string) => `Gruppe ${lv}`,
      // Eine Quelle: Hinweise und Wartelistenposition aus `jobList` (LB-40c-A-N4-TEXTE).
      hints: {
        "too-close": jobList.tooClose, "opening-full": jobList.openingFull,
        // D-191 / GP32 F5: dauerhaft auf der Karte statt Vollbild-Alarm; derselbe Wortlaut wie die Meldung des Kerns.
        "synthetic-signature": notify["job.synthetic-signature-live"],
      },
      // D-191 / D-250 F5: nativer Dialog des Hauptprozesses vor jedem Scharfschalten im Live-Modus (Entwurfstext).
      syntheticConfirm: {
        title: "Anmeldebutton noch nicht in LPIS bestätigt",
        body: "Platzhirsch kennt den Anmeldebutton bisher nur aus dem Testsystem. Der automatische Klick bleibt deshalb gesperrt. Platzhirsch wartet trotzdem auf die Öffnung, lädt die Seite und alarmiert dich, damit du dich selbst in LPIS anmeldest.",
        confirm: "Trotzdem scharf schalten",
        cancel: "Abbrechen",
      },
      position: jobList.waitlistPosition,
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
      // Grund = Wortlaut der Kernmeldung, soweit ein bestimmter Grund vorliegt.
      reasons: {
        stopped: `Grund: ${notify["job.stopped-by-user"]}`,
        "recovery-deadline": `Grund: ${notify["job.recovery-deadline"]}`,
        "too-late-for-login": `Grund: ${notify["job.too-late-for-login"]}`,
        network: `Grund: ${notify["job.fire.network"]}`,
        "button-changed": `Grund: ${notify["job.fire.button-changed"]}`,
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
      // LB-VORLAUF (D-348): Vorlauf je Auftrag, leer = Standard 2 s vor der Öffnung (wie von Hand).
      advanced: "Erweitert",
      lead: "Vorlauf (s)",
      leadPlaceholder: defaultLead,
      leadHint: `Leer lassen für den Standard: Platzhirsch lädt ${defaultLead} Sekunden vor der Öffnung neu, wie von Hand. Erlaubt sind bis ${maxLead} Sekunden; ${minLead} heißt: Die Seite kommt ${latestArrivalMs} ms nach der Öffnung bei LPIS an. Kommt die frühe Antwort noch gesperrt zurück, lädt Platzhirsch erst zur Öffnung wieder. Alle Aufträge einer Öffnung brauchen denselben Vorlauf.`,
      leadProblems: {
        invalid: "Bitte eine Zahl in Sekunden eintragen, zum Beispiel 2 oder 1,5. Leer lassen für den Standard.",
        "too-early": `Höchstens ${maxLead} Sekunden Vorlauf. Mehr lässt Platzhirsch nicht zu, damit die Seitenaufrufe sanft bleiben.`,
        "too-late": `Ein negativer Vorlauf ist höchstens ${minLead} s (${latestArrivalMs} ms nach der Öffnung). Leer lassen für den Standard.`,
      },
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
      originTime: "0 ms",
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
        text: `Übt den kompletten Ablauf mit ${perOpening} erfundenen Aufträgen gegen einen Übungs-LPIS auf deinem eigenen Rechner (127.0.0.1). Es geht nichts an die WU. Platzhirsch misst 20 Läufe und speichert die Messdaten als Datei.`,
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
      // ENTWURF, Text durch worker-3 (LB-OBS1, D-284).
      logFolder: {
        title: "Protokolldateien",
        text: "Platzhirsch schreibt bei jedem Start eine Protokolldatei, nur mit Ereignisnamen und Kennzahlen, ohne Adressen oder persönliche Daten. Die letzten fünf Dateien bleiben erhalten.",
        open: "Log-Ordner öffnen",
        failed: "Der Log-Ordner ließ sich nicht öffnen. Bitte versuche es noch einmal.",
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
        "job.result.success": notify["job.outcome.REGISTERED"],
        "job.result.waitlist": notify["job.outcome.WAITLISTED"],
        "job.result.no-place": "Kein Platz erhalten. Details in der App.",
        // PR-44 M2: ohne Platzantwort nie „Kein Platz“, sondern „Nicht angemeldet“ mit Grund.
        "job.result.not-registered.stopped": "Nicht angemeldet: Du hast den Auftrag gestoppt.",
        "job.result.not-registered.recovery-deadline": "Nicht angemeldet: Das Anmeldefenster ist abgelaufen, während die LPIS-Anmeldung erneuert wurde. Bitte in LPIS nachsehen.",
        "job.result.not-registered.too-late-for-login": "Nicht angemeldet: Für die LPIS-Anmeldung war es zu spät. Bitte in LPIS nachsehen.",
      // UI-REASON: Wortlaut der Kernmeldung (eine Quelle), ohne LPIS-Inhalte (Sperrbildschirm).
      "job.result.not-registered.network": `Nicht angemeldet. ${notify["job.fire.network"]}`,
      "job.result.not-registered.button-changed": `Nicht angemeldet. ${notify["job.fire.button-changed"]}`,
        "job.result.not-registered.other": "Nicht angemeldet. Den Grund siehst du in der App.",
        "job.result.gave-up": "Die Gruppe wurde nicht geöffnet. Platzhirsch hat ohne Klick aufgehört. Bitte in LPIS nachsehen.",
        "job.result.unclear": notify["job.outcome.UNCLEAR"],
        "job.result.missed": "Eine Öffnung ist verpasst. Bitte die App öffnen.",
        "settings.test-alarm": "Das ist ein Testalarm. Wenn du ihn siehst, funktionieren die Benachrichtigungen.",
      } as Readonly<Record<string, string>>,
    },
    errors: {
      "invalid-payload": "Die Eingabe war unvollständig. Bitte die Felder prüfen.",
      "unknown-job": "Diesen Auftrag gibt es nicht mehr. Die Übersicht wurde aktualisiert.",
      "invalid-transition": "Das geht in diesem Zustand nicht. Bitte prüfe den Zustand des Auftrags.",
      "guard-failed": "Der Auftrag ist noch nicht vollständig. Bitte die markierten Felder prüfen.",
      "opening-full": `Für diese Öffnung laufen schon ${perOpening} Aufträge. Entschärfe einen anderen oder wähle eine andere Öffnung.`,
      unavailable: "LPIS ist gerade nicht erreichbar. Bitte die Anmeldung prüfen.",
      // GP24 G2: Rückfrage des Hauptprozesses mit „Behalten“ beantwortet.
      cancelled: "Nichts geändert: Der Auftrag bleibt.",
      // GP32 F3: Während der Rückfrage geändert; gelöscht wird nur die bestätigte Fassung.
      // GP32 F3 / D-250: gilt für Löschen und Scharfschalten (Fassung während der Rückfrage geändert).
      stale: "Nicht ausgeführt: Der Auftrag wurde inzwischen geändert. Bitte prüfe ihn und versuche es bei Bedarf erneut.",
      // Eine Quelle: Ablehnungen des Hosts aus `jobList.errors` (OR-HOST §4).
      ...jobList.errors,
    },
    demo: {
      timeline: {
        request: "Anfrage bei LPIS angekommen",
        page: "Seite geladen",
        click: (lv: string) => `Klick auf „anmelden“ bei ${lv}`,
        confirmed: "LPIS hat geantwortet",
      },
    },
  },
} as const;
