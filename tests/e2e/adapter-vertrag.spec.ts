import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { adapterVertrag } from "../gemeinsam/adapter-vertrag.js";

/** OR-40d §3.4 (LB-40e): Playwright-Adapter gegen den PageAdapter-Vertrag, echtes Chromium, Budget 5 s. */
adapterVertrag("PlaywrightPageAdapter", (page) => ({
  adapter: new PlaywrightPageAdapter(page, undefined, "fake", { budgetMs: 5_000 }),
  budgetMs: 5_000,
}));
