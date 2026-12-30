import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { tokenize } from "../src/tools/discover.mjs";
import { CLINE_SHADOWED, createManagedToolset, createToolset, resolveToolCall } from "../src/tools/index.mjs";

let dir;
let tools;

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || `git ${args.join(" ")} failed`);
  return (r.stdout ?? "").trim();
}

const w = (rel, text) => writeFile(path.join(dir, ...rel.split("/")), text);

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "halo-scan-discover-"));
  for (const d of ["src", "test", ".github/workflows"]) {
    await mkdir(path.join(dir, ...d.split("/")), { recursive: true });
  }

  await w(
    "package.json",
    JSON.stringify(
      {
        name: "discover-fixture",
        type: "module",
        scripts: { test: "node --test", lint: "eslint ." },
      },
      null,
      2,
    ),
  );
  await w(
    ".github/workflows/ci.yml",
    "name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n      - run: npm run lint\n",
  );
  await w(
    "src/greet.mjs",
    [
      "/**",
      " * Greeting helper. Trims the incoming name before formatting.",
      " */",
      "export function greet(name) {",
      "  const trimmed = String(name).trim();",
      "  return `hi ${trimmed}`;",
      "}",
      "",
      "export function unusedNoise() {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  await w("src/math.mjs", "export function add(a, b) {\n  return a + b;\n}\n");
  await w("src/packs.mjs", "export const PACKS = { base: ['greet'] };\n");
  await w("README.md", "# Discover fixture\n\nDocument the greet helper.\n");
  await w(
    "test/greet.test.mjs",
    'import { greet } from "../src/greet.mjs";\nif (greet(" x ") !== "hi x") throw new Error("fail");\n',
  );

  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);

  // Co-change: greet + README + packs move together twice.
  await w(
    "src/greet.mjs",
    [
      "/**",
      " * Greeting helper. Trims the incoming name before formatting.",
      " */",
      "export function greet(name) {",
      "  const trimmed = String(name).trim();",
      "  return `hello ${trimmed}`;",
      "}",
      "",
      "export function unusedNoise() {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  await w("README.md", "# Discover fixture\n\nDocument the greet helper (hello).\n");
  await w("src/packs.mjs", "export const PACKS = { base: ['greet', 'hello'] };\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "hello greeting"]);

  await w(
    "src/greet.mjs",
    [
      "/**",
      " * Greeting helper. Trims the incoming name before formatting.",
      " */",
      "export function greet(name) {",
      "  const trimmed = String(name ?? '').trim();",
      "  return `hello ${trimmed}`;",
      "}",
      "",
      "export function unusedNoise() {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  await w("README.md", "# Discover fixture\n\nDocument the greet helper (hello, null-safe).\n");
  await w("src/packs.mjs", "export const PACKS = { base: ['greet', 'hello', 'safe'] };\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "null-safe greet"]);

  // Sibling file added with wiring, for like=.
  await w("src/farewell.mjs", "export function farewell(name) {\n  return `bye ${name}`;\n}\n");
  await w("src/packs.mjs", "export const PACKS = { base: ['greet', 'hello', 'safe', 'farewell'] };\n");
  await w("README.md", "# Discover fixture\n\nDocument greet and farewell.\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "add farewell"]);

  // Working tree change for verify_plan default.
  await w(
    "src/greet.mjs",
    [
      "/**",
      " * Greeting helper. Trims the incoming name before formatting.",
      " */",
      "export function greet(name) {",
      "  const trimmed = String(name ?? '').trim();",
      "  return `hey ${trimmed}`;",
      "}",
      "",
      "export function unusedNoise() {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );

  tools = Object.fromEntries(createToolset({ workspaceRoot: dir }).map((t) => [t.name, t]));
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("tokenize splits identifiers and drops stopwords", () => {
  const terms = tokenize("trim names in the greeting helper");
  assert.ok(terms.includes("trim"));
  assert.ok(terms.includes("greeting"));
  assert.ok(terms.includes("helper"));
  assert.ok(!terms.includes("the"));
  assert.ok(!terms.includes("in"));
  const camel = tokenize("taskContext");
  assert.ok(camel.includes("taskcontext") || camel.includes("task"));
  assert.ok(camel.includes("context") || camel.includes("taskcontext"));
});

test("task_context ranks the greeting helper for a free-text task", async () => {
  const text = await tools.task_context.execute({ task: "trim names in the greeting helper" });
  assert.match(text, /src\/greet\.mjs:\d/);
  assert.match(text, /function greet/);
  const greetAt = text.indexOf("function greet");
  const addAt = text.indexOf("function add");
  assert.ok(greetAt !== -1);
  if (addAt !== -1) assert.ok(greetAt < addAt, "greet should rank above add");
  assert.match(text, /test\/greet\.test\.mjs/);
  assert.match(text, /why:/);
});

test("task_context honours path and rejects an empty task", async () => {
  const scoped = await tools.task_context.execute({ task: "add two numbers in math", path: "src/math.mjs" });
  assert.match(scoped, /src\/math\.mjs/);
  assert.doesNotMatch(scoped, /src\/greet\.mjs/);
  await assert.rejects(() => tools.task_context.execute({ task: "   " }), /empty/);
});

test("co_change ranks files that moved with greet", async () => {
  const text = await tools.co_change.execute({ path: "src/greet.mjs", min_support: 2 });
  assert.match(text, /Partners of src\/greet\.mjs/);
  assert.match(text, /README\.md/);
  assert.match(text, /src\/packs\.mjs/);
  assert.match(text, /### docs/);
  assert.match(text, /### code/);
});

test("co_change like= lists the introducing commit wiring", async () => {
  const text = await tools.co_change.execute({ like: "src/farewell.mjs" });
  assert.match(text, /Like src\/farewell\.mjs/);
  assert.match(text, /add farewell/);
  assert.match(text, /src\/farewell\.mjs/);
  assert.match(text, /src\/packs\.mjs/);
  assert.match(text, /README\.md/);
});

test("verify_plan scopes node --test to the mapped test file", async () => {
  const text = await tools.verify_plan.execute({});
  assert.match(text, /src\/greet\.mjs/);
  assert.match(text, /test\/greet\.test\.mjs/);
  assert.match(text, /npm test -- test\/greet\.test\.mjs/);
  assert.match(text, /npm run lint/);
  assert.match(text, /cwd: \./);
  assert.match(text, /npm test/);
});

test("verify_plan accepts explicit paths", async () => {
  const text = await tools.verify_plan.execute({ paths: ["src/math.mjs"] });
  assert.match(text, /src\/math\.mjs/);
  assert.match(text, /arguments/);
});

test("cline profile hides shadowed built-ins and keeps the new tools", async () => {
  const listed = createToolset({ workspaceRoot: dir, profile: "cline" }).map((t) => t.name);
  for (const hidden of CLINE_SHADOWED) assert.ok(!listed.includes(hidden), hidden);
  for (const kept of ["task_context", "co_change", "verify_plan", "orient", "explain", "explain_failure", "file_outline", "repo_overview"]) {
    assert.ok(listed.includes(kept), kept);
  }
  const { registry, listChanged } = await createManagedToolset({ workspaceRoot: dir, profile: "cline" });
  assert.equal(listChanged, false);
  assert.ok(!registry.list().some((t) => t.name === "activate_pack"));
  assert.equal(registry.list().length, listed.length);
});

test("discover aliases resolve onto the new tools", () => {
  const all = createToolset({ workspaceRoot: dir });
  const search = resolveToolCall(all, "search_codebase", { query: "trim names" });
  assert.equal(search.tool.name, "task_context");
  assert.equal(search.args.task, "trim names");
  assert.equal(resolveToolCall(all, "blast_radius", { path: "src/greet.mjs" }).tool.name, "co_change");
  assert.equal(resolveToolCall(all, "how_to_test", {}).tool.name, "verify_plan");
});
