import type { PageSnapshot } from "./lpis/model.js";

export type Result<T, E = PortError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export interface PortError {
  readonly code: "timeout" | "unavailable" | "invalid-state" | "io";
  readonly details?: string;
}

/** Alle Zeitpunkte sind Unix-Sekunden auf der monotonen Engine-Uhr. */
export interface Clock {
  now(): number;
  sleepUntil(deadline: number): Promise<void>;
}

/** Ein Adapter kapselt einen Tab und serialisiert dessen Navigationen. */
export interface PageAdapter {
  loadAndScan(url: string): Promise<Result<PageSnapshot>>;
  scan(): Promise<Result<PageSnapshot>>;
  /** Klickt nur eine aktive Anmeldeaktion in der zuletzt geladenen Seite und meldet unerwartete Dialoge. */
  clickAndWait(lv: string): Promise<Result<PageSnapshot>>;
}

export type SessionStatus =
  | { readonly kind: "LOGGED_IN"; readonly baseUrl: string; readonly since: number }
  | { readonly kind: "UNKNOWN" | "LOGGED_OUT" | "INTERACTIVE_REQUIRED" };

export interface SessionPort {
  check(): Promise<Result<SessionStatus>>;
  silentLogin(): Promise<Result<SessionStatus>>;
}

export interface HttpDateSample {
  /** Zeitpunkte unmittelbar vor der Anfrage und nach Empfang des Headers. */
  readonly t0: number;
  readonly t1: number;
  /** Date-Header als Unix-Zeitpunkt in ganzen Sekunden. */
  readonly server: number;
}

export interface NtpSample {
  /** Additiv zur Engine-Uhr, damit beide Quellen dieselbe Basis verwenden. */
  readonly offset: number;
  /** Rundlaufzeit in Sekunden. */
  readonly rtt: number;
}

export interface TimeTransport {
  measureHttpDate(): Promise<Result<HttpDateSample>>;
  measureNtp(server: string): Promise<Result<NtpSample>>;
}

export interface Notifier {
  notify(notice: {
    readonly level: "info" | "result" | "alarm";
    readonly code: string;
  }): Promise<Result<void>>;
}

export interface Store<T> {
  read(): Promise<Result<T | null>>;
  write(value: T): Promise<Result<void>>;
}

export interface Logger {
  log(
    event: string,
    fields?: Readonly<Record<string, string | number | boolean | null>>,
  ): void;
}
