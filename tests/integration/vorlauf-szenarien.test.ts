import { describe, expect, test } from "vitest";
import { loadScenario, type MatrixScenario, type OpeningLoad } from "../../fakelpis/scenario.js";
import { engineConfig } from "../../src/core/config.js";
import { runJob, type JobSpec } from "../../src/core/engine/job-runner.js";
import { engineHarness } from "../gemeinsam/fake-lpis-engine.js";

/**
 * LB-VORLAUF (06 §2 S31–S33, 04 §4.4, D-346): ganze Aufträge (JobRunner mit PREFLIGHT, FINAL_SYNC, Feuer-Schleife) gegen
 * den Fake-LPIS mit Öffnungsschlange (`openingLoad`) auf der Fake-Uhr. Der Vorlauf kommt aus `JobSpec.arrivalOffset`
 * (durchgereicht bis fireAt). Seit D-348 laufen S31–S33 mit dem Standard −2 s (ohne Angabe); der Vergleich +20 ms
 * ist ausdrücklich gesetzt. Jeder Lauf schreibt eine Messzeile `VORLAUF {…}` für die Rückgabe-Tabelle.
 *
 * Hinweis: Die Szenario-Datei `fakelpis/scenarios/S31.json` gehört zu LB-26 (Zeile nur mit Link); die Vorlauf-Szenarien
 * aus 06 §2 stehen deshalb hier als Daten im Test.
 */
const acLoadLimit = 15;
const acGiveUpIfLocked = 30;
/** D-348 (Nils 09.12.2026): Standard −2 s; Vergleichswert +20 ms ausdrücklich (`exactArrival`). */
const standardArrival = -2;
const exactArrival = 0.02;
const latency = { normalMs: [20, 20], atOpeningMs: [20, 20], spikeSec: 0 };
const planPoints: MatrixScenario["planPoints"] = [{
  sppId: "900001", type: "PI", name: "Synthetischer Planpunkt",
  groups: [{ lv: "9001", capacity: 10, free: 10, fillCurve: [], waitlist: true }],
}];

/** Gesäte Zufallsquelle (LCG), damit die Hand-Nutzer gestreut und trotzdem reproduzierbar ankommen. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function scenario(openingLoad: OpeningLoad | undefined): MatrixScenario {
  const base = loadScenario("S29");
  const { openingLoad: _drop, ...rest } = base;
  return { ...rest, opensInSec: 400, latency, planPoints, ...(openingLoad ? { openingLoad } : {}) };
}

async function run(name: string, arrivalOffset: number | undefined, openingLoad: OpeningLoad | undefined) {
  const h = engineHarness(scenario(openingLoad), undefined, { random: seeded(31) });
  const spec: JobSpec = {
    id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice",
    ...(arrivalOffset === undefined ? {} : { arrivalOffset }),
  };
  const report = await runJob(spec, { clock: h.clock, page: h.page, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger });
  const requests = h.fake.getRequests();
  const fireWindow = (entry: { relativeToOpeningMs: number }) => entry.relativeToOpeningMs >= -5_000 && entry.relativeToOpeningMs < 60_000;
  const own = requests.filter((entry) => !entry.foreign && entry.jobId === "job-1" && entry.path.includes("DLVO") && fireWindow(entry));
  const gets = own.filter((entry) => entry.method === "GET");
  const post = own.find((entry) => entry.method === "POST");
  const first = gets[0];
  const opened = gets.find((entry) => entry.decision === "open" || (entry.decision === undefined && entry.relativeToOpeningMs >= 0));
  const foreign = requests.filter((entry) => entry.foreign);
  const ms = (value: number | undefined | null) => (value === undefined || value === null ? null : Math.round(value * 10) / 10);
  const row = {
    name, arrivalOffsetMs: Math.round((arrivalOffset ?? standardArrival) * 1000),
    firstArrivalMs: ms(first?.relativeToOpeningMs), firstRank: first?.queuePosition ?? null, firstDecision: first?.decision ?? null,
    firstAnswerState: report.fire?.timing?.firstAnswerState ?? null,
    firstResponseMs: ms((report.fire?.timing?.firstResponseTime ?? Number.NaN) * 1000),
    openAnswerMs: ms(opened?.responseAtMs === undefined ? undefined : opened.responseAtMs - h.fake.opensAtMs),
    timeToClickMs: ms((report.fire?.timing?.timeToClick ?? Number.NaN) * 1000),
    postArrivalMs: ms(post?.relativeToOpeningMs), postRank: post?.queuePosition ?? null, placement: post?.placement ?? null,
    foreignAhead: first ? foreign.filter((entry) => entry.arrivedAtMs < first.arrivedAtMs).length : null,
    foreignSeated: foreign.filter((entry) => entry.placement === "seat").length,
    gets: gets.length, posts: own.filter((entry) => entry.method === "POST").length,
    loadsFirst10s: Math.max(...h.fake.getGentleness().map((entry) => entry.jobPageLoadsFirst10s)),
    // AC-08 ab dem ersten Fire-Load (mit Vorlauf vor der Öffnung): Seitenaufrufe und Klicks in [Senden, Senden + 10 s).
    // D-347 A3: Requests dieses Auftrags vor der Öffnung im Feuerfenster (höchstens der eine Vorlauf-Request).
    beforeOpening: own.filter((entry) => entry.relativeToOpeningMs < 0).length,
    navsFirst10sFromSend: first ? own.filter((entry) => entry.relativeToOpeningMs >= first.relativeToOpeningMs && entry.relativeToOpeningMs < first.relativeToOpeningMs + 10_000).length : 0,
    phase: report.state.phase,
  };
  console.log(`VORLAUF ${JSON.stringify(row)}`);
  return { h, report, row, gets, first, post };
}

/** Sanftheit (L3, AC-08) je Auftrag laut Fake-Zähler: ≤ 15 Seitenaufrufe in 10 s, nie zwei Requests gleichzeitig. */
function expectGentle(h: ReturnType<typeof engineHarness>, row?: { readonly navsFirst10sFromSend: number; readonly beforeOpening: number }) {
  if (row) {
    expect(row.navsFirst10sFromSend).toBeLessThanOrEqual(acLoadLimit);
    expect(row.beforeOpening).toBeLessThanOrEqual(1);
  }
  const report = h.fake.getGentleness();
  expect(report.length).toBeGreaterThan(0);
  for (const entry of report) {
    expect(entry.jobPageLoadsFirst10s).toBeLessThanOrEqual(acLoadLimit);
    expect(entry.maxConcurrentRequests).toBeLessThanOrEqual(1);
    expect(entry.passed).toBe(true);
  }
}

describe("S31 · Vorlauf 2 s unter H-A, hohe Last (06 §2, 04 §4.4)", () => {
  // 20 Hand-Nutzer laden zwischen T−2 s und T−1,5 s neu; jede Ankunft von T−3 s bis T+4 s wartet 8 s in der FIFO-Schlange,
  // „offen?“ entscheidet der Server erst bei der Verarbeitung (H-A). 10 Plätze.
  const load: OpeningLoad = {
    fromMs: -3_000, toMs: 4_000, waitMs: [8_000, 8_000], decideAt: "processing",
    foreign: { count: 20, fromMs: -2_000, toMs: -1_500, sppId: "900001", lv: "9001" },
  };

  test("−2 s: Bot-Request nicht hinter den Hand-Nutzern, Antwort offen, Klick ≤ 40 ms; Vergleich mit +20 ms (Rang, Ergebnis)", async () => {
    const lead = await run("S31 Standard −2 s", undefined, load);
    const exact = await run("S31 +20 ms", exactArrival, load);
    // Vorlauf: vor allen Hand-Nutzern eingereiht (Rang 1), offen verarbeitet, Klick unmittelbar nach der Antwort.
    expect(lead.first?.relativeToOpeningMs).toBeLessThan(-1_900);
    expect(lead.row.foreignAhead).toBe(0);
    expect(lead.first?.queuePosition).toBe(1);
    expect(lead.first?.decision).toBe("open");
    expect(lead.row.firstAnswerState).toBe("open");
    expect(lead.report.fire?.timing?.timeToClick).toBeLessThanOrEqual(0.04);
    expect(lead.report.fire?.timing?.arrivalOffset).toBe(-2);
    // +20 ms im selben Szenario: hinter allen 20 Hand-Nutzern, offene Seite und Klick 2 s später.
    expect(exact.first?.relativeToOpeningMs).toBeGreaterThanOrEqual(0);
    expect(exact.row.foreignAhead).toBe(20);
    expect(exact.first?.queuePosition).toBeGreaterThan(20);
    expect(lead.first!.queuePosition!).toBeLessThan(exact.first!.queuePosition!);
    expect(exact.post!.relativeToOpeningMs - lead.post!.relativeToOpeningMs).toBeGreaterThan(1_900);
    // Ergebnis nur gemessen (Messtabelle): Die synthetischen Hand-Nutzer belegen ihren Platz schon mit dem Reload, der
    // Klick des Bots (POST) reiht sich unter H-A erneut in die FIFO-Schlange; mit 10 Plätzen und 20 Hand-Nutzern
    // bleibt beiden Varianten nur die Warteliste. Ein Endzustand muss es in jedem Fall geben (L5).
    for (const result of [lead, exact]) expect(["REGISTERED", "WAITLISTED"]).toContain(result.report.state.phase);
    expectGentle(lead.h, lead.row);
    expectGentle(exact.h, exact.row);
  });
});

describe("S32 · Vorlauf 2 s unter H-B (06 §2, 04 §4.4)", () => {
  // H-B: „offen?“ bei Ankunft. Ankünfte T−3 s … T+4 s warten 31 s: Die Antwort auf den Reload bei T−2 s kommt erst
  // ≈ T+29 s gesperrt zurück, also mehr als 30 s nach fireAt (Gegenprobe Bezug fireAt → NEVER_OPENED).
  const load: OpeningLoad = { fromMs: -3_000, toMs: 4_000, waitMs: [31_000, 31_000], decideAt: "arrival" };

  test("erste Antwort gesperrt → sofort neu laden, nicht vor 30 s ab der ersten gesperrten Antwort aufgeben, ≤ 15 Aufrufe in 10 s", async () => {
    const lead = await run("S32 Standard −2 s", undefined, load);
    expect(lead.first?.relativeToOpeningMs).toBeLessThan(0);
    expect(lead.first?.decision).toBe("locked");
    expect(lead.row.firstAnswerState).toBe("locked");
    const firstAnswer = lead.report.fire?.timing?.firstAnswerAt ?? Number.NaN;
    expect(lead.gets.length).toBeGreaterThanOrEqual(2);
    // Der nächste Reload folgt unmittelbar (Backoff ab der letzten Navigation längst verstrichen) und sieht die Öffnung.
    expect(lead.gets[1]!.relativeToOpeningMs - lead.first!.relativeToOpeningMs).toBeGreaterThan(30_000);
    expect(lead.gets[1]?.decision).toBe("open");
    expect(lead.report.state.phase).toBe("REGISTERED");
    expect(lead.report.state.phase).not.toBe("NEVER_OPENED");
    expect(Number.isFinite(firstAnswer)).toBe(true);
    expect(lead.row.gets).toBeLessThanOrEqual(acLoadLimit);
    expectGentle(lead.h, lead.row);
    // Referenz im selben Szenario: +20 ms kommt nach 31 s offen zurück.
    const exact = await run("S32 +20 ms", exactArrival, load);
    expect(exact.report.state.phase).toBe("REGISTERED");
    expect(acGiveUpIfLocked).toBe(30);
  });
});

describe("S33 · Vorlauf bei wenig Last (06 §2, 04 §4.4)", () => {
  // Wenig Last: 1,2 s Wartezeit je Anfrage um die Öffnung (statt 10–35 s), H-A.
  const load: OpeningLoad = { fromMs: -3_000, toMs: 4_000, waitMs: [1_200, 1_200], decideAt: "processing" };

  test("Antwort vor der Öffnung gesperrt, der nächste Reload sieht die Öffnung, Verlust gegenüber +20 ms ≤ eine Antwortzeit", async () => {
    const lead = await run("S33 Standard −2 s", undefined, load);
    const exact = await run("S33 +20 ms", exactArrival, load);
    const timing = lead.report.fire?.timing;
    expect(timing?.firstAnswerState).toBe("locked");
    expect(lead.first?.responseAtMs).toBeLessThan(lead.h.fake.opensAtMs);
    expect(lead.gets[1]?.decision).toBe("open");
    expect(lead.report.state.phase).toBe("REGISTERED");
    expect(exact.report.state.phase).toBe("REGISTERED");
    const responseTime = timing?.firstResponseTime ?? Number.NaN;
    // Verlust = späterer Klick des Vorlaufs gegenüber +20 ms (Klickzeiten in LPIS-Zeit).
    const loss = (lead.report.fire?.timing?.clickLpis ?? Number.NaN) - (exact.report.fire?.timing?.clickLpis ?? Number.NaN);
    console.log(`VORLAUF ${JSON.stringify({ name: "S33 Verlust", lossMs: Math.round(loss * 1000), responseMs: Math.round(responseTime * 1000) })}`);
    expect(loss).toBeLessThanOrEqual(responseTime);
    expectGentle(lead.h, lead.row);
    expectGentle(exact.h, exact.row);
  });

  test.each([undefined, -3])("D-347 A3 ohne Schlange (nur 20 ms RTT), Vorlauf %s s (undefined = Standard −2 s): Antwort sofort gesperrt → 1 Request vor T, nächster am Anker, Verlust ≤ eine Antwortzeit", async (offset) => {
    const lead = await run(`S33-RTT ${offset ?? "Standard −2"} s`, offset, undefined);
    const exact = await run("S33-RTT +20 ms", exactArrival, undefined);
    expect(lead.report.state.phase).toBe("REGISTERED");
    expect(exact.report.state.phase).toBe("REGISTERED");
    expect(lead.report.fire?.timing).toMatchObject({ firstAnswerState: "locked", firstAnswerBeforeAnchor: true });
    expect(lead.row.beforeOpening).toBe(1);
    // Der zweite Reload kommt wie der Standard an (+20 ms nach der Öffnung, RTT/2 dazu), nicht schon im Burst davor.
    expect(lead.gets[1]!.relativeToOpeningMs).toBeCloseTo(exact.gets[0]!.relativeToOpeningMs, 0);
    const loss = (lead.report.fire?.timing?.clickLpis ?? Number.NaN) - (exact.report.fire?.timing?.clickLpis ?? Number.NaN);
    const responseTime = lead.report.fire?.timing?.firstResponseTime ?? Number.NaN;
    console.log(`VORLAUF ${JSON.stringify({ name: `S33-RTT ${offset ?? "Standard −2"} s Verlust`, lossMs: Math.round(loss * 1000), responseMs: Math.round(responseTime * 1000) })}`);
    expect(loss).toBeLessThanOrEqual(responseTime);
    expect(lead.row.navsFirst10sFromSend).toBeLessThanOrEqual(acLoadLimit);
    expectGentle(lead.h, lead.row);
    expectGentle(exact.h, exact.row);
  });
});

describe("§4.4 Punkt 7: Session hält bis T+120 s, auch wenn der erste Reload bei T−3 s geht", () => {
  test.each([
    ["Standard-Session (30 min)", 1800],
    ["kurze Session (450 s): ohne Erneuerung liefe sie bei T+50 s ab", 450],
  ] as const)("%s: alle Fire-Requests in einer Session, deren Ablauf ≥ T+120 s liegt; kein Logout im Feuern", async (_name, ttlSec) => {
    const base = scenario(undefined);
    const h = engineHarness({ ...base, session: { ...base.session, ttlSec } });
    const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", arrivalOffset: -3 };
    const report = await runJob(spec, {
      clock: h.clock, page: h.page, session: h.session, clockService: h.clockService, sink: h.sink, logger: h.logger,
      timeline: { preflightBefore: engineConfig.preflightBefore, keepaliveEvery: engineConfig.keepaliveEvery, finalSyncBefore: engineConfig.finalSyncBefore, sessionTtl: ttlSec },
    });
    expect(report.state.phase).toBe("REGISTERED");
    const requests = h.fake.getRequests();
    const fire = requests.filter((entry) => entry.jobId === "job-1" && entry.path.includes("DLVO") && entry.relativeToOpeningMs >= -3_100);
    expect(fire[0]!.relativeToOpeningMs).toBeLessThan(-2_900);
    const sessions = new Set(fire.map((entry) => entry.sessionId));
    expect(sessions.size).toBe(1);
    // Login dieser Session: letzter Login-Einstieg vor ihrem ersten Request (untere Schranke für den Sessionbeginn).
    const firstSeen = requests.find((entry) => entry.sessionId === fire[0]!.sessionId)!;
    const login = requests.filter((entry) => entry.path === "/lpis" && entry.arrivedAtMs <= firstSeen.arrivedAtMs).at(-1)!;
    expect(login.arrivedAtMs + ttlSec * 1000 - h.fake.opensAtMs).toBeGreaterThanOrEqual(engineConfig.giveUpAfter * 1000);
    // Die kurze Session wurde vor dem Feuern erneuert (sonst liefe die erste bei T+50 s ab).
    const allSessions = new Set(requests.map((entry) => entry.sessionId).filter(Boolean));
    expect(allSessions.size).toBeGreaterThanOrEqual(ttlSec < 600 ? 2 : 1);
    expect(h.events).not.toContain("job.recover");
    expect(report.fire?.result.kind).toBe("REGISTERED");
  });
});

describe("D-347/D-348 A1 im ganzen Auftrag: Anker = fireAt mit +0,02 s, unabhängig vom Vorlauf", () => {
  async function arrivalOf(arrivalOffset: number | undefined) {
    const h = engineHarness(scenario(undefined));
    const fields: Record<string, unknown>[] = [];
    const logger = { log: (event: string, data?: Readonly<Record<string, unknown>>) => { if (event === "fire.arrival" && data) fields.push({ ...data }); h.logger.log(event, data as never); } };
    const spec: JobSpec = { id: "job-1", sppId: "900001", groups: ["9001"], waitlist: "firstChoice", ...(arrivalOffset === undefined ? {} : { arrivalOffset }) };
    const report = await runJob(spec, { clock: h.clock, page: h.page, session: h.session, clockService: h.clockService, sink: h.sink, logger });
    expect(report.state.phase).toBe("REGISTERED");
    expect(fields).toHaveLength(1);
    return { report, arrival: fields[0]! as { fireAt: number; anchor: number; start: number; arrivalOffset: number } };
  }

  test("ausdrücklich +0,02 s: fireAt === anchor === start (Object.is), erster Fire-Load am Anker", async () => {
    const { report, arrival } = await arrivalOf(exactArrival);
    expect(Object.is(arrival.fireAt, arrival.anchor)).toBe(true);
    expect(Object.is(arrival.start, arrival.anchor)).toBe(true);
    expect(arrival.arrivalOffset).toBe(exactArrival);
    expect(report.fire?.timing?.firstSendAt).toBeGreaterThanOrEqual(arrival.anchor);
    expect(report.fire?.timing?.firstAnswerBeforeAnchor).toBe(false);
    expect(report.fire?.timing?.anchorAt).toBe(arrival.anchor);
  });

  test("ohne Angabe: Standard −2 s, derselbe Anker (bitgenau), erster Reload 2,02 s davor", async () => {
    const exact = await arrivalOf(exactArrival);
    const { report, arrival } = await arrivalOf(undefined);
    expect(arrival.arrivalOffset).toBe(standardArrival);
    expect(Object.is(arrival.anchor, exact.arrival.anchor)).toBe(true);
    expect(arrival.start).toBeCloseTo(arrival.anchor + standardArrival - exactArrival, 9);
    expect(report.fire?.timing?.arrivalOffset).toBe(standardArrival);
    expect(report.fire?.timing?.firstSendAt).toBeCloseTo(arrival.start, 2);
    expect(report.fire?.timing?.firstAnswerBeforeAnchor).toBe(true);
  });
});
