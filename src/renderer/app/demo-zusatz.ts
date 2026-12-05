/**
 * Zusätze nur für den Klickdummy (UI-1), über `demo-bridge` gelegt, ohne sie zu ändern:
 * - ein Auftrag mit Netzwarnung (Code `job.network-warning` aus LB-40c-A),
 * - Demo-Zeitstrahlen für die Ergebnisansicht (05 §3.7),
 * - der break-ui-Modus mit sehr langen Kursnamen und großen Zahlen.
 * Alle Werte sind erfunden (P-003).
 */
import type { AppBridge, AppCommands, AppCommandType, AppEvent, AppReply, AppSnapshot, JobView } from "../../shared/app-bridge.js";
import { createDemoBridge, demoNow, type DemoScenario } from "../demo-bridge.js";

export interface TimelineStep {
  readonly at: number;
  readonly kind: "request" | "page" | "click" | "confirmed";
  readonly lv?: string;
}

/** Zeitstrahl je Demo-Auftrag, Sekunden relativ zur Öffnung. */
export const demoTimelines: Readonly<Record<string, readonly TimelineStep[]>> = {
  "demo-registered": [
    { at: 0.021, kind: "request" }, { at: 1.802, kind: "page" }, { at: 1.836, kind: "click", lv: "9201" }, { at: 4.712, kind: "confirmed" },
  ],
  "demo-waitlisted": [
    { at: 0.034, kind: "request" }, { at: 2.410, kind: "page" }, { at: 2.447, kind: "click", lv: "9211" }, { at: 5.120, kind: "confirmed" },
  ],
  "demo-unclear": [
    { at: 0.019, kind: "request" }, { at: 1.655, kind: "page" }, { at: 1.690, kind: "click", lv: "9221" }, { at: 8.034, kind: "confirmed" },
  ],
  "demo-gave-up": [{ at: 0.027, kind: "request" }, { at: 1.930, kind: "page" }],
};

const networkJob: JobView = {
  id: "demo-network", sppId: "900299", title: "Demo-Kurs U · Netzwarnung", groups: ["9299"], waitlist: "firstChoice",
  opensAt: demoNow + 20 * 3600 + 12 * 60 + 41, opensAtSource: "page", phase: "HOLDING", immediate: false, attention: null, outcome: null,
  lastNotice: { level: "info", code: "job.network-warning" }, hints: [],
};

const longTitle = "Demo-Kurs mit einem außergewöhnlich langen Namen: Interdisziplinäre Vertiefung in Wirtschaftsinformatik, Datenschutzrecht und quantitative Methoden der Sozialforschung (Sonderveranstaltung)";

function stressed(job: JobView, index: number): JobView {
  return index % 3 === 0 ? { ...job, title: `${longTitle} ${index}`, groups: [...job.groups, "9901", "9902", "9903", "9904", "9905"] } : job;
}

export interface ZusatzOptions {
  readonly scenario?: DemoScenario;
  readonly stress?: boolean;
  /** Start ohne geladenen Studienplan (Studienplan-Import im Foto). */
  readonly noPlan?: boolean;
}

/** Legt die Zusätze über die Demo-Bridge; Befehle gehen unverändert an sie durch. */
export function createEntwurfBridge(options: ZusatzOptions = {}): AppBridge {
  const inner = createDemoBridge({ scenario: options.scenario ?? "alle-zustaende" });
  const extra = options.scenario === "leer" ? [] : [networkJob];
  const adjust = (snapshot: AppSnapshot): AppSnapshot => {
    const jobs = [...snapshot.jobs, ...extra];
    if (options.noPlan) {
      return { ...snapshot, jobs, plan: null };
    }
    if (!options.stress) {
      return { ...snapshot, jobs };
    }
    return {
      ...snapshot,
      jobs: jobs.map(stressed),
      plan: snapshot.plan && {
        ...snapshot.plan,
        planPoints: snapshot.plan.planPoints.map((point, index) => index === 0 ? { ...point, title: longTitle } : point),
      },
      limits: { ...snapshot.limits, openings: snapshot.limits.openings.map((opening) => ({ ...opening })) },
    };
  };
  return {
    async invoke<C extends AppCommandType>(type: C, payload: AppCommands[C]["payload"]): Promise<AppReply<C>> {
      const reply = await inner.invoke(type, payload);
      if (type === "app.snapshot" && reply.ok) {
        return { ok: true, value: adjust(reply.value as AppSnapshot) } as AppReply<C>;
      }
      return reply;
    },
    subscribe(listener: (event: AppEvent) => void): () => void {
      return inner.subscribe(listener);
    },
  };
}
