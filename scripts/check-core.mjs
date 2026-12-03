import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync, Visitor } from "vite";

const sourceRoot = resolve(import.meta.dirname, "../src");
const networkModules = new Set([
  "dgram", "dns", "dns/promises", "http", "http2", "https", "net", "tls",
  // Prozesse und Worker könnten das Netzverbot (P-005) umgehen.
  "child_process", "cluster", "worker_threads",
]);
const networkGlobals = new Set(["fetch", "WebSocket", "XMLHttpRequest", "EventSource"]);
const globalObjects = new Set(["globalThis", "window", "self", "global"]);

export function readCoreSources() {
  const coreRoot = join(sourceRoot, "core");
  return readdirSync(coreRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      return { file, source: readFileSync(file, "utf8") };
    });
}

function visitSource(file, source, visitors) {
  const { errors, program } = parseSync(file, source);
  if (errors.length > 0) {
    throw new Error(`${file}: ${errors.map((error) => error.message).join(", ")}`);
  }
  new Visitor(visitors).visit(program);
}

function isAllowedImport(file, specifier) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const target = resolve(dirname(file), specifier);
    const [layer] = relative(sourceRoot, target).split(sep);
    return layer === "core" || layer === "shared";
  }
  const builtin = specifier.replace(/^node:/, "");
  return isBuiltin(specifier) && !networkModules.has(builtin) && !builtin.startsWith("_http_");
}

export function findForbiddenImports(file, source) {
  const violations = [];
  function checkImport(specifier) {
    const value = specifier?.type === "Literal" ? specifier.value : undefined;
    if (typeof value !== "string" || !isAllowedImport(file, value)) {
      violations.push(typeof value === "string" ? value : "berechneter Modulpfad");
    }
  }
  function checkGlobal(callee) {
    if (callee?.type === "Identifier" && networkGlobals.has(callee.name)) {
      violations.push(callee.name);
    } else if (callee?.type === "MemberExpression" && !callee.computed &&
      callee.object.type === "Identifier" && globalObjects.has(callee.object.name) &&
      networkGlobals.has(callee.property.name)) {
      violations.push(callee.property.name);
    }
  }
  visitSource(file, source, {
    NewExpression: (node) => checkGlobal(node.callee),
    ImportDeclaration: (node) => checkImport(node.source),
    ExportAllDeclaration: (node) => checkImport(node.source),
    ExportNamedDeclaration: (node) => {
      if (node.source) {
        checkImport(node.source);
      }
    },
    ImportExpression: (node) => checkImport(node.source),
    TSImportType: (node) => checkImport(node.source),
    TSExternalModuleReference: (node) => checkImport(node.expression),
    CallExpression: (node) => {
      if (node.callee.type === "Identifier" && node.callee.name === "require") {
        checkImport(node.arguments[0]);
      }
      checkGlobal(node.callee);
    },
  });
  return violations;
}

export function findExplicitAny(file, source) {
  const lines = [];
  visitSource(file, source, {
    TSAnyKeyword: (node) => lines.push(source.slice(0, node.start).split("\n").length),
  });
  return lines;
}

if (import.meta.main) {
  const files = readCoreSources();
  const matches = files.flatMap(({ file, source }) =>
    findExplicitAny(file, source).map((line) => `${relative(process.cwd(), file)}:${line}`),
  );
  console.log(`${matches.length} explizite any-Typen in ${files.length} Kerndateien`);
  if (matches.length > 0) {
    console.error(matches.join("\n"));
    process.exitCode = 1;
  }
}
