import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { parseDiagnostics } from "../src/tools/local.mjs";
import { createToolset, resolveToolCall } from "../src/tools/index.mjs";

let dir;
let tools;

const w = (rel, text) => writeFile(path.join(dir, ...rel.split("/")), text);

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "halo-scan-local-"));
  await mkdir(path.join(dir, "src"), { recursive: true });
  await mkdir(path.join(dir, "test"), { recursive: true });
  await w(
    "package.json",
    JSON.stringify({ name: "local-fixture", type: "module", scripts: { test: "node --test", start: "node src/cli.mjs" } }, null, 2),
  );
  await w("README.md", "# Local fixture\n\nA tiny app.\n");
  await w("src/cli.mjs", 'import { greet } from "./greet.mjs";\nconsole.log(greet("x"));\n');
  await w(
    "src/greet.mjs",
    "export function greet(name) {\n  return `hi ${name}`;\n}\n",
  );
  await w(
    "test/greet.test.mjs",
    'import { greet } from "../src/greet.mjs";\nif (greet("x") !== "hi x") throw new Error("fail");\n',
  );
  await w("notes.txt", "literal [unclosed search\n");
  tools = Object.fromEntries(createToolset({ workspaceRoot: dir }).map((t) => [t.name, t]));
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("orient returns a start briefing and lists absent conventions", async () => {
  const text = await tools.orient.execute({});
  assert.match(text, /# Orient/);
  assert.match(text, /local-fixture/);
  assert.match(text, /scripts\.test|test: node --test|## package\.json/);
  assert.match(text, /# Project conventions/);
  assert.match(text, /absent:/);
  assert.match(text, /src\//);
});

test("explain resolves a symbol name to the context bundle", async () => {
  const text = await tools.explain.execute({ query: "greet" });
  assert.match(text, /# Symbol context: greet/);
  assert.match(text, /src\/greet\.mjs/);
  assert.match(text, /## Callers/);
  assert.match(text, /test\/greet\.test\.mjs/);
});

test("explain accepts path:line", async () => {
  const text = await tools.explain.execute({ query: "src/greet.mjs:2" });
  assert.match(text, /Locate: src\/greet\.mjs:2/);
  assert.match(text, /function greet/);
});

test("explain_failure maps a node assertion log onto the test and source", async () => {
  const log = [
    "not ok 1 - greet trims",
    "  ---",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal",
    "  expected: 'hi x'",
    "  actual: 'hi  x'",
    "      at TestContext.<anonymous> (file:///" + dir.replace(/\\/g, "/") + "/test/greet.test.mjs:2:1)",
    "      at greet (file:///" + dir.replace(/\\/g, "/") + "/src/greet.mjs:2:3)",
  ].join("\n");
  const text = await tools.explain_failure.execute({ output: log });
  assert.match(text, /# Failure/);
  assert.match(text, /greet trims/);
  assert.match(text, /expected: 'hi x'/);
  assert.match(text, /test\/greet\.test\.mjs:2/);
  assert.match(text, /src\/greet\.mjs:2/);
  assert.match(text, /function greet/);
});

test("parseDiagnostics reads TypeScript and rustc locations", () => {
  const ts = parseDiagnostics("src/app.ts(10,5): error TS2322: Type 'string' is not assignable.");
  assert.equal(ts[0].file, "src/app.ts");
  assert.equal(ts[0].line, 10);
  const rs = parseDiagnostics("error[E0308]: mismatched types\n  --> src/main.rs:4:5");
  assert.equal(rs[0].file, "src/main.rs");
  assert.equal(rs[0].line, 4);
});

test("grep_search falls back to literal text for invalid regex", async () => {
  const text = await tools.grep_search.execute({ pattern: "[unclosed" });
  assert.match(text, /not a valid regular expression; searched as literal text/);
  assert.match(text, /notes\.txt:1: literal \[unclosed search/);
});

test("get_symbol and find_symbol return the context bundle on one clear hit", async () => {
  const body = await tools.get_symbol.execute({ name: "greet" });
  assert.match(body, /# Symbol context: greet/);
  assert.match(body, /## Callers/);
  const found = await tools.find_symbol.execute({ name: "greet" });
  assert.match(found, /# Symbol context: greet/);
  assert.match(found, /src\/cli\.mjs/);
});

test("local aliases resolve onto the new tools", () => {
  const all = createToolset({ workspaceRoot: dir });
  assert.equal(resolveToolCall(all, "start_here", {}).tool.name, "orient");
  assert.equal(resolveToolCall(all, "explain_symbol", { name: "greet" }).args.query, "greet");
  assert.equal(resolveToolCall(all, "diagnose", { log: "boom" }).tool.name, "explain_failure");
  assert.equal(resolveToolCall(all, "diagnose", { log: "boom" }).args.output, "boom");
});
