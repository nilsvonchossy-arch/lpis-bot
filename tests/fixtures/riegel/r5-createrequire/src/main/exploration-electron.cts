// Gegenprobe R5 (GP33 F2): createRequire im Erkundungspfad → verboten.
import { createRequire } from "node:module";
import { harmless } from "../core/lpis/harmless.js";
const laden = createRequire(__filename);
export const explore = [harmless, laden];
