/**
 * Logout-Beleg (OR-SESSION-C, D-264): die **einzige** Stelle, an der aus einer gescannten Antwort ein Beleg für
 * „logout-observed“ wird (P-004). Adapter scannen zuerst und rufen dann `classifyDocument`; der Runner bildet den Beleg
 * mit der Epoche der Anfrage nur über `logoutEvidence`. Nie ein Beleg: bloße Pfadabweichung, `session-changed`,
 * Netzfehler, Status ≠ 200, leere oder nicht klassifizierbare Seite, jeder Befund ohne Scan.
 *
 * Erkennungsmerkmale (Stand Fake, unbelegt bis zum Live-Lauf S-03): Navigation endet mit Status 200 auf einem Login-Ort
 * der festen Liste (Keycloak, Microsoft-Login), Anmeldeformular (Formular mit Passwort- und Benutzerfeld),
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

export interface ScannedResponse {
  /** Endadresse des Dokuments (nur zur Einordnung, nie im Ergebnis, P-003). */
  readonly url: string;
  /**
   * Weiterleitungskette bis `url` (ohne `url`), soweit der Adapter sie kennt. LB-34-AUDIT-N7: Ein Login-Ort darin zählt
   * vorerst weiter (Stand cbd9d35) – die Lesart „nur am Ende“ (GP43 F1) widerspricht im Fake-Modus „silent“ und mit dem
   * Netzfilter der Kurs-Tabs AC-11 (Rückgabe LB-34-AUDIT-N7, Entscheidung beim Orchestrator).
   */
  readonly chain?: readonly string[];
  /** Sitzungspräfix der Anfrage. */
  readonly expectedBase: string | null;
  /** HTTP-Status des Dokuments; nur 200 kann ein Beleg sein, unbekannt (`null`/fehlend) nie (GP43 F1). */
  readonly status?: number | null;
  readonly scan: CourseScan;
}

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
  const okStatus = response.status === 200;
  const loggedOut = (evidence: DocumentEvidence): PageSnapshot => ({ kind: "LOGGED_OUT", evidence });
  if (okStatus && [...(response.chain ?? []), response.url].some(isLoginLocation)) {
    return loggedOut("login-document");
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
