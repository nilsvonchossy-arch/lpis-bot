import { resolve } from "node:path";
import { expect, test } from "vitest";
import { findForbiddenImports, readCoreSources } from "../../scripts/check-core.mjs";

const coreFile = resolve("src/core/example.ts");

test("src/core hält die Import-Regel P-005 ein", () => {
  const violations = readCoreSources().flatMap(({ file, source }) =>
    findForbiddenImports(file, source).map((specifier) => ({ file, specifier })),
  );
  expect(violations).toEqual([]);
});

test.each([
  ['import "../adapters/example.js";', "../adapters/example.js"],
  ['export { value } from "../main/example.js";', "../main/example.js"],
  ['export * from "../renderer/example.js";', "../renderer/example.js"],
  ['type Window = import("electron").BrowserWindow;', "electron"],
  ['const browser = import("@playwright/test");', "@playwright/test"],
  ['const http = require("node:http");', "node:http"],
  ['import dns = require("dns/promises");', "dns/promises"],
  ["const result = import(moduleName);", "berechneter Modulpfad"],
  ['import { spawn } from "node:child_process";', "node:child_process"],
  ['import { Worker } from "worker_threads";', "worker_threads"],
  ['const reply = await fetch("https://example.invalid");', "fetch"],
  ['const reply = globalThis.fetch(url);', "fetch"],
  ['const socket = new WebSocket(url);', "WebSocket"],
  ['const request = new window.XMLHttpRequest();', "XMLHttpRequest"],
])("meldet den verbotenen Import in %s", (source, specifier) => {
  expect(findForbiddenImports(coreFile, source)).toEqual([specifier]);
});

test("erlaubt lokale Kern- und Shared-Module und netzfreie Node-Imports", () => {
  const source = [
    'import { port } from "./ports.js";',
    'import type { Contract } from "../shared/contract.js";',
    'import { performance } from "node:perf_hooks";',
    "const result = client.fetch(url);",
    "const fetch = 1;",
    '// import("electron")',
  ].join("\n");
  expect(findForbiddenImports(coreFile, source)).toEqual([]);
});
