// Gegenprobe R5 (GP32 F2): nichtrelativer interner Alias (kein Paket aus package.json) → verboten.
import { harmless } from "../core/lpis/harmless.js";
// @ts-expect-error Gegenprobe: den Alias gibt es nicht.
import { scheduler } from "#engine/scheduler";
export const explore = [harmless, scheduler];
