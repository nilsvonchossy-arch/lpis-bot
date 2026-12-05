// Gegenprobe Riegel (D-191): Einstieg lädt den Host, Erkundung nicht.
import { startHost } from "../host/engine-host.js";
import { explore } from "./exploration-electron.cjs";
export const main = [startHost, explore];
