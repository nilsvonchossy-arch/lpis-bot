import { expect, test } from "vitest";
import { findExplicitAny } from "../../scripts/check-core.mjs";

test("meldet explizite any-Typen mit Zeilennummern", () => {
  const source = "let value: any;\ntype Result = Promise<any>;";
  expect(findExplicitAny("example.ts", source)).toEqual([1, 2]);
});

test("erlaubt Bezeichner, Kommentare und Zeichenketten mit any", () => {
  const source = 'const any = "any";\n// any\ntype Result = unknown;';
  expect(findExplicitAny("example.ts", source)).toEqual([]);
});
