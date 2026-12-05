// Gegenprobe R5 (GP32 F2): Host über eine Variable geladen; der Walker kann dem nicht folgen → verboten.
import { explore } from "./exploration-electron.cjs";
const target = "../host/engine-host.js";
export const main = [explore, import(target)];
