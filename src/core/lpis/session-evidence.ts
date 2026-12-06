/**
 * Logout-Beleg (OR-SESSION-C, D-264): die **einzige** Stelle, an der aus einer gescannten Antwort ein Beleg für
 * „logout-observed“ wird (P-004). Adapter scannen zuerst und rufen dann `classifyDocument`; der Runner bildet den Beleg
 * mit der Epoche der Anfrage nur über `logoutEvidence`. Nie ein Beleg: bloße Pfadabweichung, `session-changed`,
 * Netzfehler, Status ≠ 200, leere oder nicht klassifizierbare Seite, jeder Befund ohne Scan.
 *
 * Erkennungsmerkmale (Stand Fake, unbelegt bis zum Live-Lauf S-03): LPIS weist die Hauptrahmen-Anfrage per 3xx auf einen
 * Login-Host der festen Liste ab (OR-SESSION-D, ersetzt D-264 (a)), Anmeldeformular (Formular mit Passwort- und Benutzerfeld),
 * Abmelde-/„Sitzung abgelaufen“-Satz in Überschrift oder Statusbereich.
 */
import type { CourseScan } from "./course-page.js";
import { snapshotFromScan } from "./course-page.js";
import type { DocumentEvidence, PageClass, PageSnapshot } from "./model.js";
import { leftSession } from "./session-path.js";

/** Beleg mit der Epoche der Anfrage, mit der `admit` die Navigation zugelassen hat (OR-SESSION-C §1). */
export interface LogoutEvidence {
  readonly epoch: number;
  readonly evidence: DocumentEvidence;
}

const loginHosts = new Set(["bach-id.wu.ac.at", "login.microsoftonline.com", "login.microsoft.com", "login.live.com"]);
/**
 * Testumgebung: Das Fake-LPIS bildet Keycloak und Microsoft auf demselben Host unter `/login/` ab. Die Regel gilt nur
 * für Hosts, die nie LPIS sind (Loopback, `*.fake.test`); in der App lässt der Netzfilter der Kurs-Tabs ohnehin nur
 * den LPIS-Ursprung zu.
 */
const fakeHost = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host.endsWith(".fake.test");

/** Login-Ort der festen Liste (OR-SESSION-C §1 a). */
export function isLoginLocation(value: string): boolean {
  const url = URL.parse(value);
  if (url === null) return false;
  if (url.protocol === "https:" && loginHosts.has(url.hostname)) return true;
  return fakeHost(url.hostname) && url.pathname.startsWith("/login/");
}

/** Host-Klasse einer Adresse relativ zum LPIS-Ursprung der Anfrage (nur Klassen, nie Werte, P-003). */
export type HostClass = "lpis" | "login" | "other";
/** OR-SESSION-D: eine Weiterleitungsstation des Hauptrahmens – Ursprungsklasse, Status, Zielhostklasse. */
export interface RedirectStation {
  readonly from: HostClass;
  readonly status: number;
  readonly to: HostClass;
}
/** Rohstation aus den Antwort-Metadaten (nur im Adapterspeicher, wird sofort in Klassen umgewandelt). */
export interface RedirectHop {
  readonly from: string;
  readonly status: number;
  readonly to: string;
}

function lpisOrigin(expectedBase: string | null): string | null {
  return expectedBase === null ? null : URL.parse(expectedBase)?.origin ?? null;
}

export function hostClass(url: string, expectedBase: string | null): HostClass {
  if (isLoginLocation(url)) return "login";
  const lpis = lpisOrigin(expectedBase);
  return lpis !== null && URL.parse(url)?.origin === lpis ? "lpis" : "other";
}

/** Wandelt Rohstationen in Klassen (einzige Stelle, P-004); die Adressen verlassen den Adapter nicht. */
export function redirectStations(hops: readonly RedirectHop[], expectedBase: string | null): RedirectStation[] {
  return hops.map((hop) => ({ from: hostClass(hop.from, expectedBase), status: hop.status, to: hostClass(hop.to, expectedBase) }));
}

/**
 * OR-SESSION-D (a): LPIS selbst weist die Session ab – alle Stationen bis zum ersten Verlassen des LPIS-Ursprungs sind
 * 3xx-Antworten des LPIS-Ursprungs, und das erste Ziel außerhalb ist ein Login-Host der festen Liste. Was danach
 * geschieht (Filterabbruch, Fehlerseite ohne Status), ist egal.
 */
export function lpisRejectedSession(stations: readonly RedirectStation[]): boolean {
  for (const station of stations) {
    if (station.from !== "lpis" || station.status < 300 || station.status > 399) return false;
    if (station.to === "lpis") continue;
    return station.to === "login";
  }
  return false;
}

export interface ScannedResponse {
  /** Endadresse des Dokuments (nur zur Einordnung, nie im Ergebnis, P-003). */
  readonly url: string;
  /** Weiterleitungsstationen der Hauptrahmen-Anfrage in Klassen (OR-SESSION-D), soweit der Adapter sie kennt. */
  readonly stations?: readonly RedirectStation[];
  /** Sitzungspräfix der Anfrage. */
  readonly expectedBase: string | null;
  /** HTTP-Status des Dokuments; nur 200 kann für (b) und `logout-document` ein Beleg sein, unbekannt nie (GP43 F1). */
  readonly status?: number | null;
  readonly scan: CourseScan;
  /**
   * GP45 R1: Das Dokument gehört zum zugelassenen Loader (Navigation bzw. Klick-POST, für den `admit` galt). Nur dann
   * kann es belegen; ein anderer Loader (Selbstnavigation nach Warteseite) erbt die Anfrage-Epoche nicht.
   */
  readonly admitted: boolean;
}

/**
 * OR-SESSION-D (a) ohne Dokument (GP45 R2): Liegen für den zugelassenen Loader schon Stationen vor, belegen sie auch,
 * wenn die Navigation danach scheitert (Filterabbruch mit `errorText`, kein Commit, Zeitüberschreitung). Sonst `null`.
 */
export function evidenceFromRedirects(stations: readonly RedirectStation[], admitted: boolean): PageSnapshot | null {
  if (!admitted || !lpisRejectedSession(stations)) return null;
  return stations.some((station) => station.from === "login")
    ? { kind: "LOGGED_OUT", evidence: "login-document", loginHostLoaded: true, via: "navigation" }
    : { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" };
}

/** LB-OBS1 (D-284): Klasse des Belegs fürs Protokoll, nur der Auswahlwert (P-003). */
export type EvidenceClass = DocumentEvidence | "navigation";
export function evidenceClass(snapshot: PageSnapshot): EvidenceClass | null {
  if (snapshot.kind !== "LOGGED_OUT") return null;
  return snapshot.via === "navigation" ? "navigation" : snapshot.evidence;
}

/** OR-SESSION-E: Abweisung wahrscheinlich, Zuordnung zur zugelassenen Anfrage nicht bestätigt. */
export const sessionSuspect: PageSnapshot = { kind: "UNEXPECTED_PAGE", pageClass: "session-suspect" };

function pageClassOf(response: ScannedResponse): PageClass {
  const lpis = response.expectedBase === null ? null : URL.parse(response.expectedBase)?.origin ?? null;
  if (lpis === null || URL.parse(response.url)?.origin !== lpis) return "foreign";
  if (response.status !== undefined && response.status !== null && response.status !== 200) return "lpis-error";
  if (response.scan.kind === "NO_TABLE" && response.scan.page === "error") return "lpis-error";
  if (response.scan.kind === "NO_TABLE" && response.scan.page === "info") return "lpis-info";
  return "lpis-other";
}

/** Einordnung einer gescannten Antwort; einzige Quelle von `LOGGED_OUT` (mit Beleg) und `UNEXPECTED_PAGE`. */
export function classifyDocument(response: ScannedResponse, snapshotId: number): PageSnapshot {
  const snapshot = classifyScanned(response, snapshotId);
  // GP45 R1, OR-SESSION-E: Ein Beleg ohne zugelassenen Loader ist keiner – `session-suspect` (Folgezähler D-113,
  // Erholung nur planmäßig über die Lease), kein Ausnahme-Login.
  return snapshot.kind === "LOGGED_OUT" && !response.admitted ? sessionSuspect : snapshot;
}

function classifyScanned(response: ScannedResponse, snapshotId: number): PageSnapshot {
  const okStatus = response.status === 200;
  const loggedOut = (evidence: DocumentEvidence): PageSnapshot => ({ kind: "LOGGED_OUT", evidence });
  const stations = response.stations ?? [];
  if (lpisRejectedSession(stations)) {
    // D4: Der Login-Host hat selbst geantwortet (Station ab dem Login-Host oder geladenes Dokument dort) – im Kurs-Tab
    // ein Filterfehler, laut beim Runner.
    const loaded = stations.some((station) => station.from === "login") || (response.status !== undefined && response.status !== null && hostClass(response.url, response.expectedBase) === "login");
    return loaded
      ? { kind: "LOGGED_OUT", evidence: "login-document", loginHostLoaded: true, via: "navigation" }
      : { kind: "LOGGED_OUT", evidence: "login-document", via: "navigation" };
  }
  const lpis = response.expectedBase === null ? null : URL.parse(response.expectedBase)?.origin ?? null;
  const onLpis = lpis !== null && URL.parse(response.url)?.origin === lpis;
  if (okStatus && onLpis && response.scan.kind === "LOGIN_FORM") return loggedOut("login-document");
  if (okStatus && onLpis && response.scan.kind === "LOGOUT_PAGE") return loggedOut("logout-document");
  if (leftSession(response.url, response.expectedBase)) {
    return { kind: "UNEXPECTED_PAGE", pageClass: pageClassOf(response) };
  }
  return snapshotFromScan(response.scan, snapshotId);
}

/** Beleg aus einem Snapshot mit der Epoche der Anfrage; ohne positiv erkanntes Dokument kein Beleg. */
export function logoutEvidence(snapshot: PageSnapshot | null, requestEpoch: number): LogoutEvidence | null {
  return snapshot?.kind === "LOGGED_OUT" ? { epoch: requestEpoch, evidence: snapshot.evidence } : null;
}
