import { expect, test } from "vitest";
import { decideNavigation } from "../../src/shared/navigation-allowlist.js";

test.each([
  "https://lpis.wu.ac.at/lpis",
  "HTTPS://BACH-ID.WU.AC.AT/realms/bach",
  "https://nested.service.wu.ac.at/",
  "https://büro.wu.ac.at/",
  "https://xn--bro-hoa.wu.ac.at/",
  "https://LOGIN.MICROSOFTONLINE.COM/common/",
  "https://login.microsoft.com/",
  "https://login.live.com/",
])("erlaubt die Navigation und Popups in derselben View für %s", (url) => {
  const expected = { action: "allow", reason: "trusted-host" };
  expect(decideNavigation(url, "navigation")).toEqual(expected);
  expect(decideNavigation(url, "popup")).toEqual(expected);
  expect(decideNavigation(url, "resource")).toEqual(expected);
});

test.each([
  ["https://wu.ac.at.evil.com/", "untrusted-host"],
  ["https://evilwu.ac.at/", "untrusted-host"],
  ["https://wu.ac.at/", "untrusted-host"],
  ["https://lpis.wu.ac.at./", "untrusted-host"],
  ["https://lpis..wu.ac.at/", "untrusted-host"],
  ["https://login.microsoftonline.com.example.invalid/", "untrusted-host"],
  ["https://logіn.microsoftonline.com/", "untrusted-host"],
  ["https://xn--bro-hoa.example.invalid/", "untrusted-host"],
  ["https://lpis.wu.ac.at:8443/", "port"],
  ["https://lpis.wu.ac.at:443/", "port"],
  ["https://lpis.wu.ac.at:/", "port"],
  ["https://user:pass@lpis.wu.ac.at/", "userinfo"],
  ["https://@lpis.wu.ac.at/", "userinfo"],
  ["https://lpis.wu.ac.at@evil.example.invalid/", "userinfo"],
  ["http://lpis.wu.ac.at/", "requires-https"],
])("öffnet abgelehnte HTTP(S)-Popups für %s nur extern", (url, reason) => {
  expect(decideNavigation(url, "navigation")).toEqual({ action: "block", reason });
  expect(decideNavigation(url, "resource")).toEqual({ action: "block", reason });
  expect(decideNavigation(url, "popup")).toEqual({ action: "open-external", reason });
});

test.each([
  "https://aadcdn.msauth.net/sign-in.css",
  "https://logincdn.msftauth.net/login.js",
])("erlaubt Microsoft-CDNs ausschließlich für Subressourcen (%s)", (url) => {
  expect(decideNavigation(url, "resource")).toEqual({ action: "allow", reason: "trusted-asset-host" });
  expect(decideNavigation(url, "navigation")).toEqual({ action: "block", reason: "asset-only" });
  expect(decideNavigation(url, "popup")).toEqual({ action: "open-external", reason: "asset-only" });
});

test.each([
  "javascript:void(0)",
  "data:text/plain,synthetisch",
  "file:///test.html",
  "blob:https://lpis.wu.ac.at/synthetisch",
  "mailto:demo@example.invalid",
])("blockiert Nicht-Web-Schemata auch für Popups (%s)", (url) => {
  for (const kind of ["navigation", "resource", "popup"] as const) {
    expect(decideNavigation(url, kind)).toEqual({ action: "block", reason: "unsupported-scheme" });
  }
});

test.each(["", "//lpis.wu.ac.at/", "https:lpis.wu.ac.at", "https://lpis.wu.ac.at\\test"])(
  "blockiert Eingaben ohne eindeutige absolute URL (%s)",
  (url) => expect(decideNavigation(url, "popup")).toEqual({ action: "block", reason: "invalid-url" }),
);
