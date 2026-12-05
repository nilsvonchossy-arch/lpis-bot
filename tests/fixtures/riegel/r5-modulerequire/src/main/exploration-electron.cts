// Gegenprobe R5 (GP33 F2): module.require (Methodenaufruf, hier mit Variable) → verboten.
import { harmless } from "../core/lpis/harmless.js";
const modul = "../core/engine/scheduler.js";
export const explore = [harmless, module.require(modul)];
