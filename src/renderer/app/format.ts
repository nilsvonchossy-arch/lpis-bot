/** Anzeigeformate des Entwurfs. Alle Zeiten in Europe/Vienna (P-009). */
import type { JobPhase } from "../../core/engine/job-machine.js";
import { texts } from "../texte.js";
import { entwurfTexte } from "./entwurf-texte.js";

const zone = "Europe/Vienna";

const dateTime = new Intl.DateTimeFormat("de-AT", {
  timeZone: zone, weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const timeOnly = new Intl.DateTimeFormat("de-AT", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
const timeSeconds = new Intl.DateTimeFormat("de-AT", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** „Do., 28.01., 14:00:00“ */
export function formatDateTime(unixSeconds: number): string {
  return dateTime.format(new Date(unixSeconds * 1000));
}

export function formatTime(unixSeconds: number): string {
  return timeOnly.format(new Date(unixSeconds * 1000));
}

export function formatTimeSeconds(unixSeconds: number): string {
  return timeSeconds.format(new Date(unixSeconds * 1000));
}

/** Countdown „00:12:41.3“; negativ als 00:00:00.0. */
export function formatCountdown(seconds: number): string {
  const rest = Math.max(0, seconds);
  const hours = Math.floor(rest / 3600);
  const minutes = Math.floor((rest % 3600) / 60);
  const secs = Math.floor(rest % 60);
  const tenth = Math.floor((rest * 10) % 10);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${tenth}`;
}

/** Ansage für Bildschirmleser ohne Zehntel: „12 Minuten 41 Sekunden“. */
export function spokenCountdown(seconds: number): string {
  const rest = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(rest / 3600);
  const minutes = Math.floor((rest % 3600) / 60);
  const secs = rest % 60;
  return [hours ? `${hours} Stunden` : "", minutes ? `${minutes} Minuten` : "", `${secs} Sekunden`].filter(Boolean).join(" ");
}

/** Offset mit Vorzeichen in Sekunden: „+0,42 s“. */
export function formatOffset(seconds: number): string {
  const sign = seconds >= 0 ? "+" : "−";
  return `${sign}${Math.abs(seconds).toFixed(2).replace(".", ",")} s`;
}

/** Relativzeit im Zeitstrahl: „+21 ms“, „+1,78 s“. */
export function formatRelative(seconds: number): string {
  return seconds < 1 ? `+${Math.round(seconds * 1000)} ms` : `+${seconds.toFixed(2).replace(".", ",")} s`;
}

export type Tone = "neutral" | "accent" | "success" | "attention" | "danger";

/** Zustand nie nur über Farbe: Symbol + Wort + Ton (Design-Grundlage §2). Bernstein nur für „wartet auf dich“. */
export const phaseLook: Readonly<Record<JobPhase, { readonly symbol: string; readonly tone: Tone }>> = {
  DRAFT: { symbol: "✎", tone: "neutral" },
  READY: { symbol: "○", tone: "neutral" },
  ARMED: { symbol: "●", tone: "accent" },
  PREFLIGHT: { symbol: "◔", tone: "accent" },
  HOLDING: { symbol: "◑", tone: "accent" },
  FINAL_SYNC: { symbol: "◕", tone: "accent" },
  FIRING: { symbol: "▶", tone: "accent" },
  RECOVERING: { symbol: "↻", tone: "accent" },
  NEEDS_ATTENTION: { symbol: "!", tone: "attention" },
  MISSED: { symbol: "»", tone: "attention" },
  REGISTERED: { symbol: "✓", tone: "success" },
  WAITLISTED: { symbol: "≡", tone: "success" },
  ALREADY_REGISTERED: { symbol: "✓", tone: "success" },
  NEVER_OPENED: { symbol: "✕", tone: "danger" },
  GAVE_UP: { symbol: "✕", tone: "danger" },
  UNCLEAR: { symbol: "?", tone: "danger" },
};

const notifyTexts: Readonly<Record<string, string>> = { ...texts.notify, ...entwurfTexte.notifyVorgriff };

/** Text zu einem Meldungsschlüssel; fehlt er, wird das laut sichtbar statt still leer (L5). */
export function noticeText(code: string): string {
  return notifyTexts[code] ?? `Unbekannte Meldung (${code})`;
}

export function attentionCode(reason: string): string {
  return reason === "unclear-start" || reason === "started-too-late" ? `job.${reason}` : `job.attention.${reason}`;
}
