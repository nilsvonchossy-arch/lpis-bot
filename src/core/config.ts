/** Zeitparameter des Uhrabgleichs in Sekunden (04 §4). */
export const clockConfig = {
  defaultTrip: 0.05,
  ntpTolerance: 0.1,
  ntpUncertaintyMargin: 0.005,
  maxWebUncertainty: 0.5,
  localUncertainty: 0.5,
  /**
   * Wirksame Unsicherheit, ab der der Uhrabgleich laut gemeldet wird (U1, D-061 a). Den Alarm bestimmt das Ergebnis,
   * nicht die Quelle einer Warnung: darüber oder bei PC-Uhr Alarm, sonst nur sichtbarer Hinweis.
   */
  clockAlarmUncertainty: 0.15,
  /** Offset-Änderung zwischen zwei Messungen, ab der „PC-Uhr instabil“ gewarnt wird. */
  driftWarnThreshold: 0.25,
  /** Zuschlag auf die Mittelpunkt-Schätzung der Serveruhr für unsymmetrische Wege (D-037, Auflage 3). */
  webAsymmetryMargin: 0.005,
  /** HTTP-Date-Messung (K2): Grundstichproben und Abstand in Sekunden (04 §§4.2/10: 12–16 à ~60 ms). */
  httpSamples: 12,
  httpSpacing: 0.06,
  /** Sekundenkanten-Messung (04 §4.2 SOLL): höchstens so viele Zusatzstichproben, Ziel-Halbbreite. */
  edgeSamples: 8,
  edgeTargetHalfWidth: 0.002,
  /** Mindestvorlauf, mit dem eine Sekundenkanten-Stichprobe geplant wird. */
  edgeLead: 0.01,
  /** NTP-Versuche insgesamt (04 §4.2). */
  ntpAttempts: 4,
  /**
   * Ankunftsversatz (D-052 (2)(a), LB-20): Soll-Ankunft des ersten Fire-Loads relativ zur Öffnung in Sekunden.
   * Positiv = nach der Öffnung, negativ = Vorlauf (Hypothese H-A). D-348 (Nils 09.12.2026, Option a): Standard −2 s wie
   * von Hand; je Auftrag einstellbar von −openingSendLead (−3 s) bis `arrivalOffsetMax` (`JobSpec.arrivalOffset`,
   * `arrivalOffsetIssue`). Den Standard umzustellen ist Stufe 2; zuletzt entschieden von Nils in D-348 (ersetzt D-346).
   */
  arrivalOffset: -2,
  /**
   * D-348/D-349 (P-004, einzige Stelle dieser Zahl): späteste Ankunft je Auftrag (+20 ms wie AC-06/AC-25 und 04 §4.3)
   * und zugleich die Ankunft am Anker A: Dort kommt der zweite Versuch an (Anker + diese Konstante), wenn die
   * Vorlauf-Antwort vor A gesperrt zurückkam (D-347 A3). Ein Auftrag mit genau diesem Wert feuert bitgenau wie vor
   * LB-VORLAUF (D-347 A1).
   */
  arrivalOffsetMax: 0.02,
  /**
   * SAFETY_MARGIN (04 §4.3): fester Zuschlag auf fireAt, damit nie vor der Öffnung angekommen wird (D-037 Auflage 3).
   * D-349: derselbe Wert wie `arrivalOffsetMax` und deshalb von dort gelesen, keine zweite gleiche Zahl.
   */
  get safetyMargin(): number {
    return this.arrivalOffsetMax;
  },
  /**
   * Adaptiver Modus (D-052 (2)(b)), Standard aus: Liegt die gemessene Verarbeitungszeit (Ladezeit − RTT) über
   * `adaptiveThreshold`, gilt Vorlauf = min(adaptiveLeadShare × Ladezeit, adaptiveMaxLead, adaptiveSendLead), sonst
   * `arrivalOffset`.
   */
  adaptiveArrival: false,
  adaptiveThreshold: 1,
  adaptiveLeadShare: 0.5,
  adaptiveMaxLead: 2,
  /**
   * D-347 A1: Obergrenze des adaptiven Modus wie vor LB-VORLAUF (damals `openingSendLead` = 1 s). Bleibt fest, damit
   * `openingSendLead` 3 s den adaptiven Pfad nicht still ändert; ein größerer adaptiver Vorlauf wäre Stufe 2.
   */
  adaptiveSendLead: 1,
  /**
   * Präzises Warten: ab fireAt minus diesem Wert aktiv auf der monotonen Uhr warten (04 §4.3 Z. 137: Band 30–50 ms).
   * D-332 (OR-ESPEC2 Option A): unterer Rand 30 ms, weil Spin und die synchronen Sendeaufrufe der Freigabe im
   * Electron-Hauptprozess einen ununterbrochenen Task bilden (Feuerfenster). Unter 30 ms nur mit Messdaten (Stufe 2).
   */
  spinLead: 0.03,
  /**
   * Zeitgrenzen je Transport-Stichprobe (HTTP-Date-HEAD bzw. NTP) in Millisekunden, gelesen vom Host
   * (time-electron, PR-26 I1/PR-28 A1). Höchstens `transportTimeoutMaxMs`, damit FINAL_SYNC den Vorlauf behält.
   */
  httpTimeoutMs: 2_000,
  ntpTimeoutMs: 2_000,
  transportTimeoutMaxMs: 3_000,
  /** Ergebnisse jünger als dieser Wert dürfen wiederverwendet werden (04 §4.2). */
  maxSyncAge: 30,
} as const;

export const maxSessionTtl = 1800;

/**
 * Takte des App-Hosts im Hauptprozess (UI-3-ANSCHLUSS, P-004). `onlinePollMs`: Abfrage des Online-Status
 * (`net.isOnline()`), weil Electron dafür im Hauptprozess kein Ereignis hat (UI-5b).
 */
export const appHostConfig = {
  onlinePollMs: 5_000,
  /**
   * LB-OBS1 (D-284): Engine-Log als JSON-Zeilen unter `userData/logs/`, eine Datei je Start. Höchstens `logMaxFiles`
   * Dateien bleiben (die älteste fällt beim Start weg), je Datei höchstens `logMaxBytes`, danach eine Schlusszeile.
   */
  logMaxFiles: 5,
  logMaxBytes: 5_000_000,
} as const;

/**
 * Ablaufmodell der LPIS-Session (D-098 Punkt 1/5): `absolute` = Ablauf ab Login (Standard bis S-03 belegt),
 * `sliding` = Ablauf ab letzter bestätigter Aktivität. Umstellen nur mit Beleg aus S-03 (Stufe 1, Orchestrator).
 */
export type SessionTtlMode = "absolute" | "sliding";

/** Die zentrale Konfiguration wird beim Laden validiert (D-235). */
export function configuredSessionTtl(seconds: unknown): number {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || seconds > maxSessionTtl) {
    throw new RangeError(`Session-TTL muss größer als 0 und höchstens ${maxSessionTtl} s sein`);
  }
  return seconds;
}

/** Lauf- und Retry-Parameter der Engine in Sekunden (04 §10). Nur hier ändern (P-004). */
export const engineConfig = {
  preflightBefore: 600,
  sessionHealthcheckBefore: 1800,
  keepaliveEvery: 120,
  /**
   * OR-FS §3.1 (D-192): finalSyncBefore ≥ finalSyncMeasureBudgetMs/1000 + navTimeout + openingUncertainty, damit Messung
   * und FINAL_SYNC-Reload vor Z.start fertig sind (Test in tests/unit/config.test.ts). LB-VORLAUF (D-346): mit ε = 4,1 s
   * mindestens 12 + 60 + 4,1 = 76,1 s, also 77 s (vorher 75 s bei ε = 3 s).
   */
  finalSyncBefore: 77,
  /** OR-FS §3.2: Reserve vor Z.start für den Tab-Ersatz nach einem abgebrochenen FINAL_SYNC-Reload (Sekunden). */
  tabReplaceReserve: 2,
  navTimeout: 60,
  settleTimeout: 5,
  busyTimeout: 90,
  /** Backoff nach Zeit seit fireAt (L3): bis `until` gilt `pause`. */
  retryPauses: [
    { until: 2, pause: 0.15 },
    { until: 10, pause: 0.5 },
    { until: Infinity, pause: 2 },
  ],
  /** Höchstens so viele Seitenaufrufe je Auftrag in den ersten `openingWindow` Sekunden nach fireAt (AC-08). */
  openingLoadBudget: 15,
  openingWindow: 10,
  /** Vom Budget für die Zeit nach dem Burst (2–10 s) zurückgehaltene Aufrufe (B3, Stufe-1-Wahl). */
  openingLoadReserve: 3,
  /**
   * ε des Zählfensters Z = [E − ε, E + ε + openingWindow) (LB-51, OR-N3 §1.2). Invariante (`openingUncertaintyProblems`):
   * ε ≥ größte Abweichung des Ankers von der Öffnung (2 × Uhrunsicherheit + safetyMargin) + `openingSendLead` + spinLead.
   * LB-VORLAUF (D-346, D-347 A3): 2 × 0,5 + 0,02 + 3 + 0,02 (Abstand Vorlauf-Request → Anker über `arrivalOffsetMax`)
   * + 0,03 = 4,07 s, aufgerundet 4,1 s (vorher 3 s bei 1 s Sendevorlauf; gleiche Rechnung wie `openingUncertaintyProblems`).
   * So liegt auch ein Fire-Load mit 3 s Vorlauf bei größtem Uhrfehler in Z; Budget (AC-08) und Burst zählen weiter in Z.
   */
  openingUncertainty: 4.1,
  /**
   * Größter zulässiger Sendevorlauf eines Fire-Loads vor der Öffnung (LB-20, `arrivalOffset`); Teil der Invariante.
   * LB-VORLAUF (D-346): 3 s statt 1 s, weil Nils' Handablauf etwa 2 s vor der Öffnung neu lädt (D-051, 04 §4.4) und
   * ein Auftrag dafür bis −3 s einstellbar sein soll (1 s Reserve über dem Handwert für Uhrfehler und Netz). Mehr
   * Vorlauf brächte bei 10–35 s Ladezeit kaum Rang, verbrauchte aber Burst-Budget vor der Öffnung (L3 unverändert).
   */
  openingSendLead: 3,
  /** Warteseite: Abstand der erneuten DOM-Lesung desselben Dokuments, ohne Netzaufruf (B4, S12). */
  busyPoll: 0.25,
  /** Angenommene Lebensdauer einer LPIS-Session (04 §5: 30 min) und Erneuerungsmarge bei FINAL_SYNC (D-048). */
  sessionTtl: configuredSessionTtl(1800),
  sessionTtlMode: "absolute" as SessionTtlMode,
  earlyRenewLead: 300,
  sessionRenewMargin: 60,
  /**
   * LB-34-AUDIT-N3 (OR-SESSION §3.2, D-260): harte Höchstdauer eines stillen Logins in Sekunden (eine Stelle, P-004).
   * Ein planmäßiger Login nimmt die Lease [Start, Start + loginMaxDuration] und startet nur, wenn sie ganz frei ist; der
   * Host (`appSession.hiddenTimeoutMs`) leitet seine Fensterfrist daraus ab. Ersetzt `scheduledRenewalMinBudget` (N2).
   */
  loginMaxDuration: 30,
  /**
   * LB-HOST1 (D-294, PR-62m B-1): Abstand ε zwischen Lease-Ende und der frühesten fremden Grenze (Sekunden). Eine Lease
   * startet nur bei `boundary ≥ now + loginMaxDuration + leaseBoundaryMargin`; Gleichheit mit der Grenze reicht nicht.
   */
  leaseBoundaryMargin: 1,
  /**
   * LB-HOST1-N4 (OR-HOST-B, D-303): Gnade in Sekunden nach der Frist des Login-Vorgangs, auf den ein Auftrag wartet.
   * `waitDeadline = min(notAfter der Bindung, Vorgangsfrist + loginWaitGrace)`: still loginMaxDuration + 5 s = 35 s,
   * ohne laufenden Vorgang wie still. Sichtbar gibt es im Kandidaten nicht (OR-HOST-C, D-306: INTERACTIVE_REQUIRED
   * beendet das Warten sofort).
   */
  loginWaitGrace: 5,
  /** Höchstzahl gleichzeitiger Aufträge in einer Session (04 §12, AC-10). */
  maxParallelJobs: 10,
  maxJobsPerOpening: 5,
  finalSyncMeasureBudgetMs: 12_000,
  /** Auslöseversatz je Platz bei gleicher Öffnung: 1 ms × Reihenfolge, höchstens 9 ms bei 10 Aufträgen (AC-10). */
  fireStagger: 0.001,
  /** Untergrenze jeder Retry-Pause (AC-08). */
  minRetryPause: 0.15,
  triesPerGroup: 3,
  giveUpIfLocked: 30,
  giveUpAfter: 120,
  watchAfterFull: 120,
} as const;
