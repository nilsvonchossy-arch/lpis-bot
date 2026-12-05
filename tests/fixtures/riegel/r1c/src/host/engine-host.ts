import { scheduler } from "../core/engine/scheduler.js";
import { PlaywrightAdapterFixture } from "../adapters/playwright-page-adapter.js";
export const startHost = [scheduler, PlaywrightAdapterFixture];
