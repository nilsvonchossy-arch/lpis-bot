import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadScenario } from "../../../fakelpis/scenario.js";
import { createFakeLpis } from "../../../fakelpis/server.js";

/**
 * LB-ESPEC2 (D-269 D1, GP45 R2): Fake-LPIS (unverändert, Szenario S23 „Anmeldung bereits offen“) auf 127.0.0.1 hinter
 * einer kleinen Vorschaltung. Die Vorschaltung bildet den Session-Ablauf so ab, wie OR-SESSION-D ihn annimmt: Jede
 * Kurs-Anfrage (`…/DLVO`) der **ersten** Session beantwortet sie mit `302` auf einen Login-Host der festen Liste
 * (`https://bach-id.wu.ac.at/…`, ⚠ Annahme bis S-03). Alle übrigen Anfragen (Login-Kette des Fakes, Uhr-Stichprobe,
 * Kurs-Anfragen der zweiten Session) gehen unverändert an das Fake.
 *
 * Es gibt keine Verbindung zu bach-id: Der Kurs-Tab-Filter im Electron-Testhauptprozess bricht die Weiterleitung vor
 * dem Senden ab, und dessen Host-Regeln lösen außer 127.0.0.1 keinen Namen auf (P-001).
 */
export const loginHostLocation = "https://bach-id.wu.ac.at/realms/wu/protocol/openid-connect/auth?client_id=espec2";

const sessionOf = (path: string): string | null => /^\/kdcs\/fake\/([^/]+)\//.exec(path)?.[1] ?? null;

export interface AblaufZaehler {
  /** Kurs-Anfragen der ersten Session, die mit 302 auf den Login-Host beantwortet wurden. */
  readonly expiredRedirects: number;
  /** Kurs-Anfragen (GET/POST auf DLVO) je Session in Reihenfolge des ersten Auftretens: [erste, zweite, …]. */
  readonly courseRequestsPerSession: readonly number[];
  /** Anfragen mit Session-Pfad, die nicht `DLVO` oder die Session-Wurzel betreffen (sollte 0 sein). */
  readonly otherSessionRequests: number;
}

export async function startExpiringFake() {
  const fake = createFakeLpis({
    scenario: { ...loadScenario("S23"), latency: { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 } },
  });
  const order: string[] = [];
  const perSession = new Map<string, number>();
  let expiredRedirects = 0;
  let otherSessionRequests = 0;
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const session = sessionOf(path);
    if (session !== null) {
      if (!order.includes(session)) order.push(session);
      if (path.endsWith("/DLVO")) {
        perSession.set(session, (perSession.get(session) ?? 0) + 1);
        if (session === order[0]) {
          expiredRedirects += 1;
          request.resume();
          response.writeHead(302, { Location: loginHostLocation, "Cache-Control": "no-store", "Content-Length": "0" });
          response.end();
          return;
        }
      } else if (path !== `/kdcs/fake/${session}/`) {
        otherSessionRequests += 1;
      }
    }
    fake.handleRequest(request, response);
  };
  const server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Fake ohne TCP-Adresse");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    counters: (): AblaufZaehler => ({
      expiredRedirects,
      courseRequestsPerSession: order.map((id) => perSession.get(id) ?? 0),
      otherSessionRequests,
    }),
    getRequests: fake.getRequests,
    getGentleness: fake.getGentleness,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
