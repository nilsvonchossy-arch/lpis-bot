import { startHost } from "../host/engine-host.js";
import { scheduler } from "../core/engine/scheduler.js";
export const main = [startHost, scheduler];
