/**
 * Töne der Alarm-Politik (T5, AC-16, UI-5b), im Renderer mit WebAudio erzeugt. Darum gibt es keine Tondatei, keine
 * neue Abhängigkeit und keine Lockerung der CSP (`media-src` bleibt gesperrt). Jeder Ton ist kurz; die Wiederholung
 * des Alarms steuert der Host (`scheduleRepeat`, alle 5 s), bis der Nutzer bestätigt (`alarm.sound` mit `null`).
 */
import type { AlarmSoundName } from "../../shared/app-bridge.js";

/** Ton als Folge von Tönen: Frequenz in Hz, Beginn und Dauer in Sekunden. */
type Tone = readonly [frequency: number, start: number, duration: number];

/** „Kein Platz“ klingt bewusst nicht wie Erfolg (D-205): tief und fallend statt steigend. */
export const soundPatterns: Readonly<Record<AlarmSoundName, readonly Tone[]>> = {
  success: [[660, 0, 0.15], [880, 0.18, 0.22]],
  /** PR-44 M1: Warteliste ruhig und gleichbleibend (weder steigend wie Erfolg noch drängend wie Alarm). */
  waitlist: [[523, 0, 0.22], [523, 0.34, 0.22]],
  "no-place": [[392, 0, 0.2], [294, 0.24, 0.32]],
  "gave-up": [[440, 0, 0.18], [349, 0.22, 0.26]],
  alarm: [[880, 0, 0.2], [880, 0.3, 0.2], [880, 0.6, 0.2], [988, 0.9, 0.35]],
};

interface AudioLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  resume(): Promise<void>;
  createOscillator(): {
    type: string; frequency: { value: number }; connect(node: unknown): unknown; start(at: number): void;
    stop(at?: number): void; onended: (() => void) | null;
  };
  createGain(): {
    gain: { value: number; setValueAtTime(v: number, t: number): unknown; linearRampToValueAtTime(v: number, t: number): unknown };
    connect(node: unknown): unknown;
  };
}

export interface SoundPlayer {
  play(sound: AlarmSoundName): void;
  stop(): void;
}

/** Spielt Töne über `AudioContext`; fehlt WebAudio, bleibt es still (die OS-Benachrichtigung bleibt). */
export function createSoundPlayer(create: () => AudioLike | null = defaultContext): SoundPlayer {
  let context: AudioLike | null = null;
  const running = new Set<ReturnType<AudioLike["createOscillator"]>>();
  const stop = () => {
    for (const oscillator of running) {
      try {
        oscillator.stop();
      } catch {
        // schon beendet
      }
    }
    running.clear();
  };
  return {
    play(sound) {
      context ??= create();
      if (!context) return;
      if (context.state === "suspended") void context.resume().catch(() => undefined);
      stop();
      const base = context.currentTime + 0.02;
      for (const [frequency, start, duration] of soundPatterns[sound]) {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = "triangle";
        oscillator.frequency.value = frequency;
        // Weicher Ein- und Ausklang, kein Knacken.
        gain.gain.setValueAtTime(0, base + start);
        gain.gain.linearRampToValueAtTime(0.3, base + start + 0.02);
        gain.gain.linearRampToValueAtTime(0, base + start + duration);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.onended = () => running.delete(oscillator);
        running.add(oscillator);
        oscillator.start(base + start);
        oscillator.stop(base + start + duration + 0.02);
      }
    },
    stop,
  };
}

function defaultContext(): AudioLike | null {
  const Context = (globalThis as { AudioContext?: new () => AudioLike }).AudioContext;
  return Context ? new Context() : null;
}
