import type { ElectronDebugger, ElectronTab, ElectronTabs, SubmitPermission } from "../../src/adapters/electron-page-adapter.js";
import type { SubmitPermitter } from "../../src/shared/submit-permit.js";
import type { Result } from "../../src/core/ports.js";
import { FakeCdp } from "./fake-cdp.js";

/**
 * Fake für `webContents.debugger` (UI-3-H1, Electron nur in CI, P-008): `sendCommand` geht an einen `FakeCdp`, jedes
 * CDP-Ereignis des Fakes kommt als `message` (wie in Electron), `detach` schließt die Session.
 */
export class FakeDebugger implements ElectronDebugger {
  attached = false;
  attachCalls = 0;
  detachCalls = 0;
  private readonly messages = new Set<(event: unknown, method: string, params: unknown) => void>();
  private readonly detaches = new Set<(event: unknown, reason: string) => void>();
  private readonly send: (method: string, params?: Readonly<Record<string, unknown>>) => Promise<unknown>;
  /**
   * LB-ESPEC3: Hat das WebContents noch kein Dokument geladen (kein Renderer), beantwortet echtes Electron die
   * CDP-Befehle nicht; sie warten, bis ein Dokument da ist. Der Fake bildet das nach: bis `live` bleiben sie offen.
   */
  private live: boolean;
  private readonly waiting: (() => void)[] = [];

  constructor(readonly fake: FakeCdp, live = false) {
    this.live = live;
    this.send = fake.transport().send;
    const emit = fake.emit.bind(fake);
    fake.emit = (event, params) => {
      emit(event, params);
      for (const listener of [...this.messages]) listener({}, event, params);
    };
  }

  get listenerCount(): number {
    return this.messages.size + this.detaches.size;
  }

  attach(): void {
    if (this.attached) throw new Error("Debugger is already attached to the target");
    this.attached = true;
    this.attachCalls += 1;
  }

  isAttached(): boolean {
    return this.attached;
  }

  detach(): void {
    this.detachCalls += 1;
    this.attached = false;
    this.fake.closed = true;
    for (const listener of [...this.detaches]) listener({}, "target closed");
  }

  /** Erstes Dokument geladen: wartende Befehle laufen weiter. */
  documentLoaded(): void {
    this.live = true;
    for (const resume of this.waiting.splice(0)) resume();
  }

  /** Befehle, die auf ein erstes Dokument warten. */
  get pendingCommands(): number {
    return this.waiting.length;
  }

  sendCommand(method: string, params?: object): Promise<unknown> {
    if (!this.attached) return Promise.reject(new Error("No target available"));
    if (!this.live) {
      return new Promise<void>((resolve) => { this.waiting.push(resolve); })
        .then(() => this.send(method, params as Readonly<Record<string, unknown>>));
    }
    return this.send(method, params as Readonly<Record<string, unknown>>);
  }

  on(event: "message" | "detach", listener: (...args: never[]) => void): this {
    (event === "message" ? this.messages : this.detaches).add(listener as never);
    return this;
  }

  removeListener(event: "message" | "detach", listener: (...args: never[]) => void): this {
    (event === "message" ? this.messages : this.detaches).delete(listener as never);
    return this;
  }
}

let nextContentsId = 1;

/**
 * Fake-WebContents: Debugger, `render-process-gone`, zerstörbar. Wie ein frisches `BrowserWindow` ohne Dokument
 * (`getURL() === ""`), bis `loadURL` aufgerufen wird (`loaded: true` = schon geladen). `loads` zählt die Aufrufe.
 */
export function fakeContents(fake = new FakeCdp(), options: { readonly loaded?: boolean } = {}) {
  const gone: ((event: unknown, details: { reason: string }) => void)[] = [];
  let destroyed = false;
  let url = options.loaded ? "about:blank" : "";
  const loads: string[] = [];
  const dbg = new FakeDebugger(fake, options.loaded ?? false);
  const contents: ElectronTab = {
    id: nextContentsId++,
    debugger: dbg,
    on: (_event, listener) => { gone.push(listener); return contents; },
    isDestroyed: () => destroyed,
    getURL: () => url,
    loadURL: async (next) => {
      loads.push(next);
      url = next;
      dbg.documentLoaded();
    },
  };
  return {
    contents,
    dbg,
    fake,
    loads,
    crash: (reason = "crashed") => { for (const listener of gone) listener({}, { reason }); },
    destroy: () => { destroyed = true; },
  };
}

/** Fenster je Auftrag als Fakes: Ersatz erzeugt neue WebContents mit neuem FakeCdp. */
export function electronFakeTabs(setup: (fake: FakeCdp, index: number) => void = () => undefined, permitter = new FakePermitter()) {
  const entries: (ReturnType<typeof fakeContents> & { closed: number })[] = [];
  const open = () => {
    const fake = new FakeCdp();
    setup(fake, entries.length);
    const entry = { ...fakeContents(fake), closed: 0 };
    permitter.watch(fake, entry.contents.id);
    entries.push(entry);
    return entry.contents;
  };
  const first = open();
  const tabs: ElectronTabs = {
    replace: async () => open(),
    close: async (tab) => {
      const entry = entries.find((candidate) => candidate.contents === tab);
      if (entry) {
        entry.closed += 1;
        entry.destroy();
      }
    },
  };
  return { first, tabs, entries, permitter };
}

/**
 * Fake des Netzfilters mit Klick-Erlaubnis (OR-POST §2, D-198): monotone Zeit, je Tab höchstens eine offene Erlaubnis
 * (eine zweite → `busy`), Gültigkeit min(jetzt + 3 s, untilMonoMs), `revokeSubmit` schließt sie. Ein Klick im FakeCdp
 * gilt nur mit gültiger Erlaubnis als POST am Server (verbraucht sie), sonst als gesperrt.
 */
export class FakePermitter implements SubmitPermitter {
  readonly calls: { webContentsId: number; untilMonoMs: number }[] = [];
  readonly revokes: number[] = [];
  private readonly open = new Map<number, number>();
  posts = 0;
  blocked = 0;
  /** Monotone Uhr des Filters (ms). */
  now = 50_000;
  /** Feuerfrist der Bindung (monotone ms), die der Host dem Adapter gibt. */
  deadline = 60_000;

  get permission(): SubmitPermission {
    return { permitter: this, untilMonoMs: () => this.deadline };
  }

  permitSubmit(webContentsId: number, untilMonoMs: number): Result<void> {
    this.calls.push({ webContentsId, untilMonoMs });
    if (!Number.isFinite(untilMonoMs) || untilMonoMs <= this.now) return { ok: false, error: { code: "invalid-state", details: "expired" } };
    if (this.open.has(webContentsId)) return { ok: false, error: { code: "busy", details: "permit-open" } };
    this.open.set(webContentsId, Math.min(this.now + 3_000, untilMonoMs));
    return { ok: true, value: undefined };
  }

  revokeSubmit(webContentsId: number): void {
    this.revokes.push(webContentsId);
    this.open.delete(webContentsId);
  }

  isOpen(webContentsId: number): boolean {
    return this.open.has(webContentsId);
  }

  /** Server-Seite: jeder Klick im Fake wird hier als POST geprüft. */
  watch(fake: FakeCdp, webContentsId: number): void {
    const evaluate = fake.evaluate.bind(fake);
    fake.evaluate = (params) => {
      const before = fake.clicks;
      const value = evaluate(params);
      for (let click = before; click < fake.clicks; click++) {
        const until = this.open.get(webContentsId);
        if (until !== undefined && this.now <= until) {
          this.open.delete(webContentsId);
          this.posts += 1;
        } else {
          this.blocked += 1;
        }
      }
      return value;
    };
  }
}
