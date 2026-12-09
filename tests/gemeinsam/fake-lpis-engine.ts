import { createServer } from "node:http";
import { createFakeLpis } from "../../fakelpis/server.js";
import type { Scenario } from "../../fakelpis/scenario.js";
import { clockProbeFor } from "../../src/core/clock/clock-probe.js";
import { ClockService } from "../../src/core/clock/clock-service.js";
import { SessionManager } from "../../src/core/engine/session-manager.js";
import { checkClick } from "../../src/core/lpis/click-guard.js";
import { courseReader } from "../../src/core/lpis/course-page.js";
import { classifyDocument, redirectStations, type RedirectHop } from "../../src/core/lpis/session-evidence.js";
import type { ClickTarget, PageSnapshot } from "../../src/core/lpis/model.js";
import { sessionBaseOf } from "../../src/core/lpis/session-path.js";
import type { EngineNotice, NavigationAdmission, PageAdapter, Result, SessionPort, TimeTransport } from "../../src/core/ports.js";
import { exchange, initialClientTime } from "./fake-lpis-http.js";
import { elements, parseHtml, type TreeElement } from "./html-tree.js";
import { JumpClock } from "./jump-clock.js";

export const origin = "http://127.0.0.1";
const pathOf = (url: string) => {
  const parsed = new URL(url, origin);
  return parsed.pathname + parsed.search;
};

/**
 * Fake-Uhr-Integration (LB-15): Fake-LPIS über HTTP-Speicherstreams, Engine-Uhr und Server-Uhr sind dieselbe
 * virtuelle Zeit. Der Seiten-Adapter folgt Redirects wie ein Browser (auch der stillen Login-Kette), löst echte
 * Formulare und Links aus und erzwingt `checkClick`, Dokument-Token und „ein Aufruf zur Zeit“ wie der
 * PlaywrightPageAdapter.
 */
export function engineHarness(scenario: Scenario, job = { id: "job-1", tab: "tab-1" }, options: { readonly random?: () => number } = {}) {
  const clock = new JumpClock(initialClientTime / 1000, 0.0001);
  const fake = createFakeLpis({
    scenario,
    // LB-VORLAUF: S31 streut synthetische Hand-Nutzer mit einer festen, gesäten Zufallsquelle; Standard bleibt 0,5.
    random: options.random ?? (() => 0.5),
    nowMs: () => clock.time * 1000,
    sleep: async (ms) => clock.sleepUntil(clock.time + ms / 1000),
  });
  const server = createServer(fake.handleRequest);
  const notices: EngineNotice[] = [];
  const events: string[] = [];
  /**
   * LB-40c-A A3: Der Runner protokolliert `job.keepalive` direkt vor dem Keepalive-Load; der nächste Load dieses Auftrags
   * trägt dann `x-fake-purpose: keepalive`, damit der Fake-Sanftheitszähler Keepalive-Abstände misst (≥ 120 s).
   */
  const keepaliveDue = new Set<string>();
  const logger = {
    log: (event: string, fields?: Readonly<Record<string, unknown>>) => {
      events.push(event);
      if (event === "job.keepalive" && typeof fields?.job === "string") keepaliveDue.add(fields.job);
    },
  };

  /** Folgt Redirects (303/302) und liefert Endadresse, Status und Text. */
  async function navigate(target: string, method = "GET", body = "", headers: Record<string, string> = {}) {
    let url = new URL(target, origin).href;
    let verb = method;
    let payload = body;
    const hops: RedirectHop[] = [];
    for (let hop = 0; hop < 10; hop++) {
      // A3: Der Zweck gilt nur für den ersten Request, nicht für Redirect-Folgen (sonst Abstand 0 im Zähler).
      const { "x-fake-purpose": purpose, ...rest } = headers;
      const response = await exchange(server, pathOf(url), verb, payload, hop === 0 && purpose !== undefined ? headers : rest);
      const location = response.headers.location;
      if (response.status >= 300 && response.status < 400 && location) {
        const next = new URL(location, url).href;
        hops.push({ from: url, status: response.status, to: next });
        url = next;
        verb = "GET";
        payload = "";
        continue;
      }
      return { url, hops, status: response.status, body: response.body, date: response.headers.date };
    }
    throw new Error("Zu viele Redirects");
  }

  const reader = courseReader("fake");
  let beforeClick: (() => Promise<void>) | null = null;

  class HttpPage implements PageAdapter {
    private busy = false;
    private nextId = 1;
    private url = "";
    private base: string | null = null;
    private root: ReturnType<typeof parseHtml> | null = null;
    private token: string | null = null;
    private hops: readonly RedirectHop[] = [];
    private status: number | null = null;
    private current: PageSnapshot | null = null;
    private lastClicked: number | null = null;

    constructor(private readonly headers: Record<string, string>) {}

    loadAndScan(url: string, admit: NavigationAdmission) {
      return this.exclusive(async () => {
        // D-128: wie der echte Adapter Zulassung und Buchung unmittelbar vor der Navigation.
        const admitted = admit();
        if (!admitted.ok) {
          // GP15 F4: Markierung bleibt für den tatsächlich gestarteten Keepalive (z. B. nach Neuauflösung der URL).
          return { ok: false, error: admitted.error } as const;
        }
        // A3: Markierung erst mit dem zugelassenen Load verbrauchen.
        const keepalive = keepaliveDue.delete(this.headers["x-fake-job"] ?? "");
        admitted.value.start();
        this.base = sessionBaseOf(url);
        await this.show(url, "GET", "", keepalive ? { "x-fake-purpose": "keepalive" } : {});
        return this.read();
      });
    }

    scan() {
      return this.exclusive(async () => this.read());
    }

    clickAndWait(target: ClickTarget, admit: NavigationAdmission) {
      return this.exclusive(async () => {
        const allowed = checkClick(this.current, this.lastClicked, target);
        if (!allowed.ok) {
          return allowed;
        }
        const hook = beforeClick;
        beforeClick = null;
        await hook?.();
        const root = this.root;
        if (!root || this.token === null) {
          return { ok: false, error: { code: "invalid-state", details: "stale-snapshot" } } as const;
        }
        const admitted = admit();
        if (!admitted.ok) {
          return { ok: false, error: admitted.error } as const;
        }
        this.lastClicked = target.snapshotId;
        const button = allowed.value.button;
        const { outcome } = reader.click(root, target.lv, target.action, this.token, button?.path ?? "", button?.facts ?? null);
        const clicked = [...elements(root)].find((element) => element.clicked);
        if (outcome !== "clicked" || !clicked) {
          return { ok: false, error: { code: "invalid-state", details: outcome === "changed" ? "button-changed" : outcome } } as const;
        }
        admitted.value.start();
        if (clicked.localName === "a") {
          await this.show(new URL(clicked.getAttribute("href") ?? "", this.url).href);
        } else {
          let form: TreeElement | null = clicked.parent;
          while (form && form.localName !== "form") {
            form = form.parent;
          }
          if (!form) {
            return { ok: false, error: { code: "invalid-state", details: "no-form" } } as const;
          }
          const fields = new URLSearchParams();
          for (const input of elements(form)) {
            if (input.localName === "input" && input.getAttribute("type") === "hidden" && input.hasAttribute("name")) {
              fields.append(input.getAttribute("name") ?? "", input.getAttribute("value") ?? "");
            }
          }
          if (clicked.hasAttribute("name")) {
            fields.append(clicked.getAttribute("name") ?? "", clicked.getAttribute("value") ?? "");
          }
          const action = clicked.getAttribute("formaction") ?? form.getAttribute("action") ?? this.url;
          await this.show(new URL(action, this.url).href, form.getAttribute("method")?.toUpperCase() ?? "GET", fields.toString());
        }
        return this.read();
      });
    }

    private async show(url: string, method = "GET", body = "", extra: Record<string, string> = {}) {
      const response = await navigate(url, method, body, { ...this.headers, ...extra });
      this.url = response.url;
      this.hops = response.hops;
      this.status = response.status;
      this.root = parseHtml(response.body);
      this.token = null;
    }

    private read(): Result<PageSnapshot> {
      if (!this.root) {
        return { ok: false, error: { code: "invalid-state", details: "no-document" } };
      }
      // OR-SESSION-C §2 (wie die echten Adapter): erst scannen, dann einordnen (`classifyDocument`). Der Fake kennt keine
      // Selbstnavigation: das gelesene Dokument ist immer das der letzten zugelassenen Anfrage (GP45 R1).
      const candidate = `doc-${this.nextId}`;
      const token = reader.stamp(this.root, candidate);
      const id = token === this.token && this.current?.kind === "GROUPS" ? this.current.snapshotId : this.nextId++;
      this.token = token;
      const scan = reader.scan(this.root);
      const snapshot: PageSnapshot = classifyDocument({ url: this.url, stations: redirectStations(this.hops, this.base), status: this.status, expectedBase: this.base, scan, admitted: true }, id);
      this.current = snapshot;
      return { ok: true, value: snapshot };
    }

    private async exclusive(run: () => Promise<Result<PageSnapshot>>): Promise<Result<PageSnapshot>> {
      if (this.busy) {
        return { ok: false, error: { code: "busy" } };
      }
      this.busy = true;
      try {
        return await run();
      } finally {
        this.busy = false;
      }
    }
  }

  const sessionPort: SessionPort = {
    async check() {
      return { ok: true, value: { kind: "UNKNOWN" } };
    },
    async silentLogin() {
      const landed = await navigate("/lpis");
      const base = sessionBaseOf(landed.url);
      if (base) {
        return { ok: true, value: { kind: "LOGGED_IN", baseUrl: base, since: clock.now() } };
      }
      return landed.status === 200 && pathOf(landed.url).startsWith("/login/")
        ? { ok: true, value: { kind: "INTERACTIVE_REQUIRED" } }
        : { ok: false, error: { code: "unavailable", details: String(landed.status) } };
    },
  };

  const transport: TimeTransport = {
    async measureHttpDate(probe, limit) {
      const t0 = clock.now();
      const response = await exchange(server, probe.path, probe.method, "", {});
      const t1 = clock.now();
      const date = response.headers.date;
      return date ? { ok: true, value: { limit, t0, t1, server: Date.parse(date) / 1000 } } : { ok: false, error: { code: "io" } };
    },
    async measureNtp() {
      return { ok: false, error: { code: "unavailable" } };
    },
  };

  const sink = { report: (notice: EngineNotice) => notices.push(notice) };
  const session = new SessionManager(sessionPort, sink, logger);
  const clockService = new ClockService(clock, transport, clockProbeFor(`${origin}/`), [], logger, sink);
  const page = new HttpPage({ "x-fake-job": job.id, "x-fake-tab": job.tab });
  let tabs = 0;

  return {
    clock, fake, page, session, clockService, notices, events, logger, sink, navigate,
    /** Neuer Tab für einen Auftrag (eigene Kennungen für den Sanftheitszähler). */
    newPage(jobId: string): PageAdapter {
      tabs += 1;
      return new HttpPage({ "x-fake-job": jobId, "x-fake-tab": `${jobId}-tab-${tabs}` });
    },
    /** Einmaliger Eingriff unmittelbar vor dem nächsten Klick (z. B. Fremd-Login, S16). */
    beforeNextClick(hook: () => Promise<void>) {
      beforeClick = hook;
    },
    /** Der Nutzer meldet sich im sichtbaren Fenster an (interaktiv, S15); liefert den neuen Session-Pfad. */
    async userLogin(): Promise<string | null> {
      const landed = await navigate("/login/microsoft", "POST");
      return sessionBaseOf(landed.url);
    },
  };
}
