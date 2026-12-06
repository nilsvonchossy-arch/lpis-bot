/**
 * OR-HOST-A §2 (D-302, LB-HOST1-N3): „Ein Warten, eine Frist, ein Ausgang.“ Jedes Warten auf den Login-Port ist ein
 * `PortWait` mit genau einer endlichen Frist (`FiniteDeadline`, beim Anlegen festgelegt) und genau einer Zelle
 * `settle`, deren erster Aufruf gewinnt. Wecker, `accept`, Abbruch und Fehler rufen nur `settle`; niemand sonst beendet
 * die Promise. Jede Uhrabfrage läuft über `readClockOrDeadline` (Uhrfehler = Frist erreicht, laut). Kein
 * Timer-Rückruf lässt eine Ausnahme heraus.
 */
import type { Clock, FiniteDeadline, Logger } from "../ports.js";

export type WaitOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "deadline"; readonly cause: "deadline" | "clock-error"; readonly via: "wake" | "accept" }
  | { readonly kind: "error"; readonly error: unknown };

export class PortWait<T> {
  readonly promise: Promise<WaitOutcome<T>>;
  private resolve!: (outcome: WaitOutcome<T>) => void;
  private settled = false;
  private handle: ReturnType<typeof setTimeout> | null = null;

  private deadline: FiniteDeadline;

  constructor(
    waitDeadline: FiniteDeadline,
    private readonly clock: Pick<Clock, "now">,
    private readonly logger: Logger | undefined,
    private readonly label: Readonly<Record<string, string | number | null>> = {},
  ) {
    // GP71 G2: Die Frist wird beim Anlegen erneut geprüft (die Marke allein ist kein Beweis).
    if (typeof waitDeadline?.at !== "number" || !Number.isFinite(waitDeadline.at)) throw new RangeError("Wartefrist muss endlich sein");
    this.deadline = waitDeadline;
    this.promise = new Promise((resolve) => { this.resolve = resolve; });
  }

  /** Die eine Frist dieses Wartens (immer endlich). */
  get waitDeadline(): FiniteDeadline {
    return this.deadline;
  }

  /**
   * OR-HOST-B (D-303): Der Vorgang, auf den gewartet wird, wechselt vom stillen zum sichtbaren Login. Die Frist wird an
   * genau dieser Stelle neu aus Bindung und neuem Vorgang abgeleitet (weiterhin genau eine, endlich) und der Wecker neu
   * gestellt. Nach dem Ausgang wirkungslos.
   */
  rebind(next: FiniteDeadline): void {
    if (this.settled) return;
    if (!Number.isFinite(next.at)) throw new RangeError("Wartefrist muss endlich sein");
    try {
      this.logger?.log("session.wait-rebound", { ...this.label, from: this.deadline.reason, to: next.reason });
    } catch {
      // Ein werfender Logger ändert die Frist nicht.
    }
    this.deadline = next;
    if (this.handle !== null) clearTimeout(this.handle);
    this.handle = null;
    this.arm();
  }

  get done(): boolean {
    return this.settled;
  }

  /** Einzige Zelle: der erste Ausgang gewinnt, alle späteren Aufrufe sind wirkungslos. */
  settle(outcome: WaitOutcome<T>): void {
    if (this.settled) return;
    this.settled = true;
    if (this.handle !== null) clearTimeout(this.handle);
    this.handle = null;
    if (outcome.kind === "deadline") {
      try {
        // Laut: Fristausgang durch den Wecker bzw. ein Ergebnis erst nach der Frist (wie bisher getrennte Ereignisse).
        this.logger?.log(outcome.via === "accept" && outcome.cause === "deadline" ? "session.result-after-deadline" : "session.wait-deadline",
          { ...this.label, reason: this.waitDeadline.reason, cause: outcome.cause });
      } catch {
        // Ein werfender Logger ändert den Ausgang nicht.
      }
    }
    this.resolve(outcome);
  }

  /** Uhr lesen; wirft sie, ist die Frist erreicht (laut, `clock-error`) und das Ergebnis `null`. */
  readClockOrDeadline(via: "wake" | "accept" = "wake"): number | null {
    try {
      const now = this.clock.now();
      if (typeof now !== "number" || Number.isNaN(now)) throw new RangeError("Uhr ohne Wert");
      return now;
    } catch {
      this.settle({ kind: "deadline", cause: "clock-error", via });
      return null;
    }
  }

  /** Wecker auf der Engine-Uhr: stellt sich bei zu frühem Rückruf neu, bis die Frist sicher erreicht ist (GP69 H1a). */
  arm(): this {
    const check = () => {
      this.handle = null;
      try {
        if (this.settled) return;
        const now = this.readClockOrDeadline();
        if (now === null) return;
        const rest = (this.waitDeadline.at - now) * 1000;
        if (!(rest > 0)) {
          this.settle({ kind: "deadline", cause: "deadline", via: "wake" });
          return;
        }
        this.handle = setTimeout(check, Math.min(Math.max(1, Math.ceil(rest)), 2_147_483_647));
        (this.handle as { unref?: () => void }).unref?.();
      } catch {
        // Vorgabe 4: keine Ausnahme verlässt den Rückruf; im Zweifel ist die Frist erreicht.
        this.settle({ kind: "deadline", cause: "clock-error", via: "wake" });
      }
    };
    check();
    return this;
  }

  /** Ergebnis des Ports annehmen: nur vor der eigenen Frist `ok`, sonst Fristausgang (Vorgabe 3). */
  accept(value: T): void {
    if (this.settled) return;
    const now = this.readClockOrDeadline("accept");
    if (now === null) return;
    if (now < this.waitDeadline.at) this.settle({ kind: "ok", value });
    else this.settle({ kind: "deadline", cause: "deadline", via: "accept" });
  }

  /** Abbruch oder Fehler des Ports. */
  fail(error: unknown): void {
    if (this.settled) return;
    try {
      this.logger?.log("session.wait-failed", { ...this.label, reason: this.waitDeadline.reason });
    } catch {
      // Ein werfender Logger ändert den Ausgang nicht.
    }
    this.settle({ kind: "error", error });
  }
}
