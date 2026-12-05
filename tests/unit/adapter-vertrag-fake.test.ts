import { ElectronPageAdapter } from "../../src/adapters/electron-page-adapter.js";
import { PlaywrightPageAdapter } from "../../src/adapters/playwright-page-adapter.js";
import { adapterVertragFake } from "../gemeinsam/adapter-vertrag-fake.js";
import { fakeTabs } from "../gemeinsam/fake-cdp.js";
import { electronFakeTabs } from "../gemeinsam/fake-electron.js";

/** OR-SHELL §7.1 (UI-3-H1): derselbe Vertrag für beide Adapter, Fake-CDP, ohne Browser. */
adapterVertragFake("PlaywrightPageAdapter", (setup) => {
  const tabs = fakeTabs(setup);
  const adapter = new PlaywrightPageAdapter(tabs.first, undefined, "fake", tabs.options);
  return {
    adapter,
    fake: (index = 0) => tabs.tabs[index]!.fake,
    tabCount: () => tabs.tabs.length,
    crash: (index = 0) => tabs.tabs[index]!.crash(),
    closed: (index = 0) => tabs.tabs[index]!.closed(),
    listeners: (index = 0) => tabs.tabs[index]!.fake.listenerCount,
  };
});

adapterVertragFake("ElectronPageAdapter", (setup) => {
  const tabs = electronFakeTabs(setup);
  const adapter = new ElectronPageAdapter(tabs.first, tabs.tabs, tabs.permitter.permission, undefined, "fake");
  return {
    adapter,
    fake: (index = 0) => tabs.entries[index]!.fake,
    tabCount: () => tabs.entries.length,
    crash: (index = 0) => tabs.entries[index]!.crash(),
    closed: (index = 0) => tabs.entries[index]!.closed,
    listeners: (index = 0) => tabs.entries[index]!.dbg.listenerCount,
  };
});
