import type { Page } from "@playwright/test";
import type { CdpTransport } from "../../src/adapters/cdp-operation.js";
import { el, root, text } from "./dom-nodes.js";

/**
 * Fake-CDP für Adaptertests (LB-40e, OR-40d §3.1): ein Hauptframe `f`, Dokumente je `loaderId`, isolierte Welten,
 * `Runtime.evaluate` gegen einen dom-nodes-Baum. Jede Methode lässt sich über `behave` überschreiben (Fehlerinjektion).
 * Ereignisse laufen wie in Chromium: `Page.navigate` → `frameNavigated` + `init`, Antwort, danach `DOMContentLoaded`.
 */
export type Handler = (params: Record<string, unknown>, fake: FakeCdp) => Promise<unknown> | unknown;

export function groupsDocument({ prefix = "LVA", label = "anmelden", tag = "button" } = {}) {
  const submit = tag === "button"
    ? el("button", { type: "submit" }, [text(label)])
    : el("input", { type: "submit", value: label });
  const document = root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [el("form", { name: `${prefix}_9001` }, [submit])]),
  ])]));
  return { document, submit };
}

export const courseUrl = "http://127.0.0.1/kdcs/i/s/DLVO?SPP=1";

export class FakeCdp {
  readonly calls: string[] = [];
  readonly behave: Partial<Record<string, Handler>> = {};
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private loaders = 0;
  private contexts = 0;
  loaderId = "l0";
  url = "about:blank";
  /** Kontext-ID → Loader (zerstörte Kontexte fehlen). */
  readonly worlds = new Map<number, string>();
  /** DOMContentLoaded automatisch nach der Antwort von Page.navigate. */
  autoLoad = true;
  /** Nach einem Klick (submit.clicks steigt) neues Dokument laden. */
  navigateOnClick = true;
  /** R3: Die Klicknavigation meldet wie Chromium vorher ihren Dokument-POST (`Network.requestWillBeSent`). */
  postOnClick = true;
  nowMs = () => performance.now();
  closed = false;
  closeCalls = 0;
  /** Abgemeldete Handler werden gezählt (Invariante: nichts bleibt angemeldet). */
  get listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }

  /** Klicks auf frühere Dokumente (jedes neue Dokument hat einen frischen Baum ohne Token). */
  private earlierClicks = 0;
  dom: ReturnType<typeof groupsDocument>;

  constructor(private readonly options: Parameters<typeof groupsDocument>[0] = {}, url = courseUrl) {
    this.dom = groupsDocument(options);
    this.url = url;
  }

  /** Alle Klicks auf Absende-Knöpfe über alle Dokumente. */
  get clicks(): number {
    return this.earlierClicks + this.dom.submit.clicks;
  }

  transport(): CdpTransport {
    return {
      send: async (method, params = {}) => {
        this.calls.push(method);
        if (this.closed) throw new Error(`Protocol error (${method}): Session closed`);
        const custom = this.behave[method];
        if (custom) return custom(params as Record<string, unknown>, this);
        return this.standard(method, params as Record<string, unknown>);
      },
      on: (event, handler) => {
        const set = this.listeners.get(event) ?? new Set();
        set.add(handler);
        this.listeners.set(event, set);
        return () => { set.delete(handler); };
      },
      close: async () => {
        this.closeCalls += 1;
        const custom = this.behave.close;
        if (custom) await custom({}, this);
        this.closed = true;
      },
    };
  }

  standard(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "f", loaderId: this.loaderId, url: this.url } } };
      case "Page.navigate": {
        const loaderId = this.commit(String(params.url));
        if (this.autoLoad) queueMicrotask(() => this.loaded(loaderId));
        return { frameId: "f", loaderId };
      }
      case "Page.createIsolatedWorld": {
        const id = ++this.contexts;
        this.worlds.set(id, this.loaderId);
        return { executionContextId: id };
      }
      case "Runtime.evaluate":
        return this.evaluate(params);
      default:
        return {};
    }
  }

  evaluate(params: Record<string, unknown>): unknown {
    const contextId = params.contextId as number;
    if (this.worlds.get(contextId) !== this.loaderId) {
      throw new Error("Protocol error (Runtime.evaluate): Cannot find context with specified id");
    }
    const clicks = this.dom.submit.clicks;
    const value: unknown = Function("document", "performance", `return (${String(params.expression)});`)(this.dom.document, { now: this.nowMs });
    if (this.navigateOnClick && this.dom.submit.clicks > clicks) {
      // Wie ein echter Submit: neues Dokument nach der Antwort.
      setTimeout(() => {
        const loaderId = this.commit(this.url, this.postOnClick ? "POST" : undefined);
        this.loaded(loaderId);
      }, 0);
    }
    return { result: { value } };
  }

  /** Neues Dokument im Hauptframe (Kontexte des alten werden zerstört). */
  commit(url: string, method?: "POST" | "GET"): string {
    const loaderId = `l${++this.loaders}`;
    if (method) {
      this.emit("Network.requestWillBeSent", { loaderId, frameId: "f", type: "Document", request: { method, url } });
    }
    for (const [id, loader] of [...this.worlds]) {
      if (loader === this.loaderId) {
        this.worlds.delete(id);
        this.emit("Runtime.executionContextDestroyed", { executionContextId: id });
      }
    }
    this.loaderId = loaderId;
    this.url = url;
    this.earlierClicks += this.dom.submit.clicks;
    this.dom = groupsDocument(this.options);
    this.emit("Page.frameNavigated", { frame: { id: "f", loaderId, url } });
    this.emit("Page.lifecycleEvent", { frameId: "f", loaderId, name: "init" });
    return loaderId;
  }

  loaded(loaderId = this.loaderId): void {
    this.emit("Page.lifecycleEvent", { frameId: "f", loaderId, name: "DOMContentLoaded" });
  }

  emit(event: string, params: unknown): void {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(params);
  }
}

/** Minimale Fake-Page: Absturz- und Dialog-Ereignisse, `close` zählbar. */
export function fakePage() {
  const handlers = new Map<string, ((value?: unknown) => void)[]>();
  let closed = 0;
  const page = {
    on(event: string, handler: (value?: unknown) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    close: async () => { closed += 1; },
  } as unknown as Page;
  return { page, crash: () => { for (const handler of handlers.get("crash") ?? []) handler(); }, closed: () => closed };
}

/** Tab-Paar für den Adapter: ein Fake je Tab; Ersatz erzeugt einen neuen Tab mit neuem Fake. */
export function fakeTabs(setup: (fake: FakeCdp, index: number) => void = () => undefined) {
  const tabs: { page: Page; fake: FakeCdp; crash: () => void; closed: () => number }[] = [];
  const open = () => {
    const { page, crash, closed } = fakePage();
    const fake = new FakeCdp();
    setup(fake, tabs.length);
    tabs.push({ page, fake, crash, closed });
    return page;
  };
  const first = open();
  return {
    first,
    tabs,
    options: {
      transportFor: async (page: Page) => {
        const tab = tabs.find((entry) => entry.page === page);
        if (!tab) throw new Error("unbekannter Tab");
        return tab.fake.transport();
      },
      replaceTab: async () => open(),
    },
  };
}
