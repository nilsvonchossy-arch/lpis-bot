// Gegenprobe R5 (GP32 F2): require mit Variable im Erkundungspfad → verboten.
import { harmless } from "../core/lpis/harmless.js";
const modul = "../core/engine/scheduler.js";
export const explore = [harmless, require(modul)];
