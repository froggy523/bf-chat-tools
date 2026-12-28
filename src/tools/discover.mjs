/**
 * Discovery shortcuts that answer a task rather than a guessed identifier:
 * ranked free-text location, historical co-change, and a verify-command plan.
 *
 * All three stay read-only. verify_plan emits commands; the host runs them.
 */

import { readdir } from "node:fs/promises";
import path from "node:path";

import {
  createResolver,
  findTestsFor,
  isGitRepo,
  isTestPath,
  runGit,
} from "../analysis.mjs";
import { getOutline, isCodeFile } from "../outline.mjs";
import {
  collectFiles,
  globToRegExp,
  MAX_FILES_SCANNED,
  pathKind,
  readTextFile,
  resolveWithinRoot,
  toRel,
  truncateOutput,
} from "../workspace.mjs";

const clamp = (v, lo, hi, dflt) => Math.min(Math.max(lo, v ?? dflt), hi);

const STOPWORDS = new Set(
  (
    "a an the to of in on for with and or is are was were be been being this that these those it its as at by from " +
    "into over after before about than then so if not no do does did can could would should may might will just also " +
    "only very more most other such via using use used when where which who what how why i me my we our you your they " +
    "their there here all any each few both own same too please want need show find tell explain list give " +
    "make code file files function method class repo repository project"
  ).split(/\s+/),
);

const DOC_EXT = new Set([".md", ".mdx", ".rst", ".txt", ".adoc"]);
const CONFIG_NAME =
  /^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|cargo\.toml|go\.mod|go\.sum|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|composer\.json|gemfile|makefile|justfile|dockerfile|.*\.(ya?ml|toml|ini|cfg|csproj|fsproj|sln|slnx))$/i;

const clampPaths = (paths, max) => {
  const list = Array.isArray(paths) ? paths : paths != null && paths !== "" ? [paths] : [];
  return [...new Set(list.map((p) => String(p ?? "").trim()).filter(Boolean))].slice(0, max);
};

function posix(p) {
  return String(p ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

/**
 * Split identifiers and free text into lowercase tokens, including camelCase /
 * snake_case / kebab-case parts. Drops stopwords and 1-char tokens.
 * @returns {string[]}
 */
export function tokenize(text) {
  const raw = String(text ?? "");
  const pieces = raw.match(/[A-Za-z][A-Za-z0-9]*|[0-9]+/g) ?? [];
  const out = [];
  const seen = new Set();
  const push = (t) => {
    const s = t.toLowerCase();
    if (s.length < 2 || STOPWORDS.has(s) || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  for (const piece of pieces) {
    push(piece);
    const parts = piece
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[_\s]+/);
    for (const part of parts) push(part);
  }
  // Keep dotted / path-looking identifiers from the original (src/foo.mjs).
  for (const m of raw.matchAll(/[A-Za-z0-9_./\\-]{3,}/g)) {
    for (const bit of m[0].split(/[/\\._-]+/)) push(bit);
  }
  return out;
}

function tokenSet(text) {
  return new Set(tokenize(text));
}

function countHits(tokens, bag) {
  let n = 0;
  const hit = [];
  for (const t of tokens) {
    if (bag.has(t)) {
      n++;
      hit.push(t);
    }
  }
  return { n, hit };
}

function leadingDoc(lines, defLine, maxLines = 8) {
  const out = [];
  for (let i = defLine - 2; i >= 0 && out.length < maxLines; i--) {
    const t = lines[i].trim();
    if (!t) {
      if (out.length) break;
      continue;
    }
    if (/^(\/\/|#|\/\*|\*|"""|'''|--)/.test(t) || t.endsWith("*/") || t.endsWith('"""') || t.endsWith("'''")) {
      out.unshift(t);
    } else break;
  }
  return out.join(" ");
}

function recentFiles(root, maxCommits = 20) {
  if (!isGitRepo(root)) return new Set();
  const out = runGit(root, ["log", "-n", String(maxCommits), "--no-merges", "--name-only", "--pretty=format:"], {
    allowFail: true,
    timeoutMs: 15_000,
  });
  const set = new Set();
  if (!out) return set;
  for (const line of out.split(/\r?\n/)) {
    const rel = posix(line.trim());
    if (rel) set.add(rel);
  }
  return set;
}

function classifyPath(rel) {
  const p = posix(rel);
  const base = path.posix.basename(p);
  const ext = path.posix.extname(p).toLowerCase();
  if (isTestPath(p)) return "tests";
  if (DOC_EXT.has(ext) || /(^|\/)docs?\//i.test(p) || /^(readme|changelog|contributing|agents|license)/i.test(base)) {
    return "docs";
  }
  if (CONFIG_NAME.test(base) || /(^|\/)\.github\//.test(p) || /(^|\/)\.gitlab/.test(p)) return "config";
  if (isCodeFile(p)) return "code";
  return "other";
}

function parseCommitLog(text) {
  /** @type {{hash: string, subject: string, files: string[]}[]} */
  const commits = [];
  let cur = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^@@COMMIT@@([0-9a-f]+)\|(.*)$/);
    if (m) {
      if (cur) commits.push(cur);
      cur = { hash: m[1], subject: m[2], files: [] };
      continue;
    }
    if (!cur) continue;
    const rel = posix(line.trim());
    if (rel) cur.files.push(rel);
  }
  if (cur) commits.push(cur);
  return commits;
}

function workingTreePaths(root) {
  if (!isGitRepo(root)) return [];
  const names = new Set();
  const add = (text) => {
    for (const line of String(text ?? "").split(/\r?\n/)) {
      const rel = posix(line.trim());
      if (rel) names.add(rel);
    }
  };
  add(runGit(root, ["diff", "--name-only", "HEAD"], { allowFail: true }));
  add(runGit(root, ["diff", "--name-only", "--cached"], { allowFail: true }));
  add(runGit(root, ["ls-files", "--others", "--exclude-standard"], { allowFail: true }));
  return [...names];
}

async function nearestManifest(root, rel, names) {
  let dir = path.posix.dirname(posix(rel));
  if (dir === ".") dir = "";
  while (true) {
    for (const name of names) {
      const candidate = dir ? `${dir}/${name}` : name;
      if ((await pathKind(path.join(root, candidate))) === "file") {
        return { dir: dir || ".", file: candidate };
      }
    }
    if (!dir) break;
    const parent = path.posix.dirname(dir);
    dir = parent === "." ? "" : parent;
  }
  return null;
}

async function detectJsRunner(root, pkgDir, pkg) {
  const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const testScript = String(scripts.test ?? "");
  const lockDir = pkgDir === "." ? root : path.join(root, pkgDir);
  const has = async (name) => (await pathKind(path.join(lockDir, name))) === "file";
  let pm = "npm";
  if (await has("pnpm-lock.yaml")) pm = "pnpm";
  else if (await has("yarn.lock")) pm = "yarn";
  else if ((await has("bun.lock")) || (await has("bun.lockb"))) pm = "bun";
  else if (pkgDir !== "." && (await pathKind(path.join(root, "pnpm-lock.yaml"))) === "file") pm = "pnpm";
  else if (pkgDir !== "." && (await pathKind(path.join(root, "yarn.lock"))) === "file") pm = "yarn";

  const run = (script, extra = "") => {
    const suffix = extra ? ` ${extra}` : "";
    if (pm === "npm") return script === "test" ? `npm test${suffix ? ` --${suffix}` : ""}` : `npm run ${script}${suffix ? ` --${suffix}` : ""}`;
    if (pm === "yarn") return `yarn ${script}${suffix}`;
    if (pm === "pnpm") return `pnpm ${script}${suffix}`;
    return `bun run ${script}${suffix}`;
  };

  let kind = "script";
  if (/\bvitest\b/.test(testScript) || pkg?.devDependencies?.vitest || pkg?.dependencies?.vitest) kind = "vitest";
  else if (/\bjest\b/.test(testScript) || pkg?.devDependencies?.jest || pkg?.dependencies?.jest) kind = "jest";
  else if (/\bnode\b.*--test\b/.test(testScript) || /\bnode --test\b/.test(testScript)) kind = "node-test";
  else if (/\bmocha\b/.test(testScript)) kind = "mocha";
  else if (/\bpytest\b/.test(testScript)) kind = "pytest";

  return { pm, kind, testScript, scripts, run };
}

async function readPkg(root, rel) {
  const text = await readTextFile(path.join(root, rel));
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function listCiRuns(root) {
  const rows = [];
  const dirs = [".github/workflows"];
  for (const rel of dirs) {
    const abs = path.join(root, rel);
    if ((await pathKind(abs)) !== "directory") continue;
    let entries;
    try {
      entries = await readdir(abs);
    } catch {
      continue;
    }
    for (const name of entries.sort()) {
      if (!/\.(ya?ml)$/i.test(name)) continue;
      const text = await readTextFile(path.join(abs, name));
      if (!text) continue;
      const runs = [];
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*(?:-\s*)?run:\s*(.+)$/);
        if (!m) continue;
        const cmd = m[1].replace(/^['"]|['"]$/g, "").trim();
        if (!cmd || cmd === "|" || cmd === ">") continue;
        if (/\b(test|lint|typecheck|tsc|eslint|prettier|pytest|dotnet|cargo|gradle|mvn|go test|npm|pnpm|yarn|ruff|mypy)\b/i.test(cmd)) {
          runs.push(cmd);
        }
      }
      if (runs.length) rows.push({ file: `${rel}/${name}`, runs: [...new Set(runs)].slice(0, 8) });
    }
  }
  return rows;
}

function scopedTestCommand(runner, testFiles) {
  const files = testFiles.filter(Boolean).slice(0, 12);
  if (!files.length) return runner.run("test");
  const joined = files.join(" ");
  if (runner.kind === "node-test") return runner.run("test", joined);
  if (runner.kind === "vitest") return runner.scripts.test ? runner.run("test", joined) : `npx vitest run ${joined}`;
  if (runner.kind === "jest") return runner.scripts.test ? runner.run("test", joined) : `npx jest ${joined}`;
  if (runner.kind === "mocha") return runner.run("test", joined);
  if (runner.kind === "pytest") return runner.scripts.test ? runner.run("test", joined) : `pytest ${joined}`;
  return `${runner.run("test")}    # suite script; scoped files: ${joined}`;
}

/**
 * @param {{workspaceRoot: string}} ctx
 * @returns {import("../mcp-server.mjs").McpTool[]}
 */
export function createDiscoverTools({ workspaceRoot }) {
  const root = path.resolve(workspaceRoot);

  return [
    {
      name: "task_context",
      description:
        "Rank the symbols most relevant to a free-text task or question. Use this first when you do not yet " +
        "know the identifier to grep for. Returns the top matches with signature, line range, why they matched, " +
        "and likely tests, grouped by file. Lexical scoring over names, paths, signatures, doc comments and " +
        "bodies — not embeddings. Follow with get_symbol or symbol_context on a hit.",
      inputSchema: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "Free-text task or question, e.g. 'trim names in the greeting helper' or 'pack registration for tools'.",
          },
          path: { type: "string", description: "Directory or file to search under (relative). Defaults to the whole workspace." },
          glob: { type: "string", description: "Only consider files matching this glob, e.g. 'src/**/*.mjs'." },
          max_results: { type: "integer", description: "Max ranked symbols (default 8, max 20)." },
        },
        required: ["task"],
      },
      async execute({ task, path: searchPath, glob, max_results } = {}) {
        const query = String(task ?? "").trim();
        if (!query) throw new Error("task must not be empty.");
        const terms = tokenize(query);
        if (!terms.length) throw new Error("task has no searchable terms after dropping stopwords.");
        const maxResults = clamp(max_results, 1, 20, 8);

        let files;
        let truncated = false;
        if (searchPath) {
          const abs = resolveWithinRoot(root, searchPath);
          const kind = await pathKind(abs);
          if (kind === "file") files = [toRel(root, abs)];
          else if (kind === "directory") {
            const collected = await collectFiles(root, abs);
            files = collected.files;
            truncated = collected.truncated;
          } else throw new Error(`Path '${searchPath}' does not exist in the workspace.`);
        } else {
          const collected = await collectFiles(root, root);
          files = collected.files;
          truncated = collected.truncated;
        }
        if (glob) {
          const re = globToRegExp(glob);
          files = files.filter((f) => re.test(f));
        }

        const recent = recentFiles(root);
        const queryLower = query.toLowerCase();
        const queryMentionsTests = /\btests?\b/i.test(query);
        /** @type {{rel: string, sym: object, score: number, why: string[], matched: string[], tests: string[]}[]} */
        const scored = [];
        /** @type {{rel: string, score: number, why: string[]}[]} */
        const fileHits = [];
        const df = new Map(terms.map((t) => [t, 0]));
        let symbolCount = 0;

        for (const rel of files) {
          const pathBag = tokenSet(rel);
          const pathHits = countHits(terms, pathBag);
          if (!isCodeFile(rel)) {
            if (pathHits.n) {
              fileHits.push({
                rel,
                score: pathHits.n * 3 + (recent.has(rel) ? 1 : 0),
                why: pathHits.hit.map((t) => `path:${t}`),
              });
            }
            continue;
          }

          const abs = path.join(root, rel);
          const outline = await getOutline(abs);
          const text = await readTextFile(abs);
          const lines = text == null ? [] : text.split(/\r?\n/);
          if (!outline?.symbols.length) {
            if (pathHits.n) {
              fileHits.push({
                rel,
                score: pathHits.n * 3 + (recent.has(rel) ? 1 : 0),
                why: pathHits.hit.map((t) => `path:${t}`),
              });
            }
            continue;
          }

          for (const sym of outline.symbols) {
            symbolCount++;
            const nameBag = tokenSet(`${sym.name} ${sym.qualified} ${sym.leaf}`);
            const sigBag = tokenSet(sym.signature ?? "");
            const docBag = tokenSet(leadingDoc(lines, sym.line));
            const bodyEnd = Math.min(sym.endLine, sym.line + 80);
            const bodyBag = tokenSet(lines.slice(sym.line - 1, bodyEnd).join("\n"));

            const nameHits = countHits(terms, nameBag);
            const sigHits = countHits(terms, sigBag);
            const docHits = countHits(terms, docBag);
            const bodyHits = countHits(terms, bodyBag);
            const matched = [...new Set([...nameHits.hit, ...pathHits.hit, ...sigHits.hit, ...docHits.hit, ...bodyHits.hit])];
            if (!matched.length) continue;
            for (const t of matched) df.set(t, (df.get(t) ?? 0) + 1);

            const why = [];
            if (nameHits.n) why.push(`name:${nameHits.hit.join(",")}`);
            if (pathHits.n) why.push(`path:${pathHits.hit.join(",")}`);
            if (sigHits.n) why.push(`sig:${sigHits.hit.join(",")}`);
            if (docHits.n) why.push(`doc:${docHits.hit.join(",")}`);
            if (bodyHits.n) why.push(`body:${bodyHits.hit.slice(0, 4).join(",")}`);

            scored.push({
              rel,
              sym,
              score: 0,
              why,
              matched,
              tests: [],
              nameHits,
              pathHits,
              sigHits,
              docHits,
              bodyHits,
            });
          }
        }

        const idf = (t) => Math.log(1 + symbolCount / (1 + (df.get(t) ?? 0)));
        for (const hit of scored) {
          let score = 0;
          for (const t of hit.nameHits.hit) score += 8 * idf(t);
          for (const t of hit.pathHits.hit) score += 4 * idf(t);
          for (const t of hit.sigHits.hit) score += 3 * idf(t);
          for (const t of hit.docHits.hit) score += 2 * idf(t);
          for (const t of hit.bodyHits.hit) score += 1 * idf(t);

          if (queryLower.includes(String(hit.sym.leaf).toLowerCase()) && String(hit.sym.leaf).length > 2) {
            score += 10;
            hit.why.push("exact-name");
          }
          if (hit.sym.exported) score += 1.5;
          if (recent.has(hit.rel)) {
            score += 1.2;
            hit.why.push("recent");
          }
          const span = Math.max(1, hit.sym.endLine - hit.sym.line + 1);
          if (span > 120) score *= 0.85;
          if (isTestPath(hit.rel) && !queryMentionsTests) score *= 0.55;
          hit.score = score;
        }

        scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel) || a.sym.line - b.sym.line);

        // Drop a parent when a higher-scoring child in the same file already covers the query.
        const picked = [];
        for (const hit of scored) {
          const shadowed = picked.some(
            (p) =>
              p.rel === hit.rel &&
              p.sym.line <= hit.sym.line &&
              p.sym.endLine >= hit.sym.endLine &&
              p.score >= hit.score,
          );
          if (shadowed) continue;
          const childBetter = picked.some(
            (p) =>
              p.rel === hit.rel &&
              hit.sym.line <= p.sym.line &&
              hit.sym.endLine >= p.sym.endLine &&
              p.score >= hit.score,
          );
          if (childBetter) continue;
          picked.push(hit);
          if (picked.length >= maxResults) break;
        }

        const { files: allFiles } = await collectFiles(root, root);
        const resolver = createResolver(root, allFiles);
        const testsByFile = new Map();
        for (const hit of picked) {
          if (testsByFile.has(hit.rel) || isTestPath(hit.rel)) continue;
          const { found, inFile } = await findTestsFor(root, hit.rel, allFiles, { resolver, max: 6 });
          testsByFile.set(hit.rel, [...found, ...inFile.map((s) => `${s} (in-file)`)]);
        }

        const out = [`# Task context`, `task: ${query}`, `terms: ${terms.join(", ")}`, `scanned: ${files.length} file(s)`];
        if (!picked.length && !fileHits.length) {
          out.push("\n(no ranked matches; try grep_search or a broader task string)");
          return truncateOutput(out.join("\n"));
        }

        if (picked.length) {
          out.push(`\n## Ranked symbols (${picked.length})`);
          picked.forEach((hit, i) => {
            const range = hit.sym.line === hit.sym.endLine ? `${hit.sym.line}` : `${hit.sym.line}-${hit.sym.endLine}`;
            const tests = testsByFile.get(hit.rel) ?? [];
            out.push(
              `${i + 1}. ${hit.rel}:${range}  ${hit.sym.kind} ${hit.sym.qualified}${hit.sym.exported ? " [exported]" : ""}  score=${hit.score.toFixed(1)}`,
            );
            out.push(`   ${hit.sym.signature}`);
            out.push(`   why: ${hit.why.join("; ")}`);
            if (tests.length) out.push(`   tests: ${tests.slice(0, 4).join(", ")}`);
          });

          const byFile = new Map();
          for (const hit of picked) {
            if (!byFile.has(hit.rel)) byFile.set(hit.rel, []);
            byFile.get(hit.rel).push(hit);
          }
          out.push("\n## Grouped by file");
          for (const [rel, hits] of byFile) {
            const tests = testsByFile.get(rel) ?? [];
            out.push(`${rel}  (${hits.map((h) => h.sym.qualified).join(", ")})${tests.length ? `  tests: ${tests.slice(0, 3).join(", ")}` : ""}`);
          }
        }

        fileHits.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
        if (fileHits.length) {
          out.push(`\n## Other matching paths (${Math.min(fileHits.length, 8)})`);
          for (const hit of fileHits.slice(0, 8)) {
            out.push(`${hit.rel}  score=${hit.score.toFixed(1)}  why: ${hit.why.join("; ")}`);
          }
        }

        out.push("\nNext: get_symbol or symbol_context on a ranked name; tests_for on its file.");
        if (truncated) out.push(`(only first ${MAX_FILES_SCANNED} files scanned)`);
        return truncateOutput(out.join("\n"));
      },
    },

    {
      name: "co_change",
      description:
        "Files that historically change in the same commits as a given path, split into code / tests / docs / " +
        "config. Surfaces wiring that imports and grep miss (pack lists, README tables, fixtures). " +
        "`like` shows the commit that first added a sibling file and everything that commit touched — use when " +
        "adding a similar file. Needs git history.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "File whose co-change partners to rank (relative)." },
          like: {
            type: "string",
            description: "Existing sibling file. Lists the introducing commit and every path it touched.",
          },
          max_commits: { type: "integer", description: "How many recent non-merge commits to scan (default 250, max 800)." },
          min_support: {
            type: "integer",
            description: "Minimum shared commits to list a partner (default 2, or 1 when the file has fewer than 4 commits).",
          },
          max_results: { type: "integer", description: "Max partners per bucket (default 12, max 40)." },
        },
      },
      async execute({ path: filePath, like, max_commits, min_support, max_results } = {}) {
        if (!filePath && !like) throw new Error("Pass path, like, or both.");
        if (!isGitRepo(root)) throw new Error("Workspace is not inside a git work tree.");

        const maxCommits = clamp(max_commits, 20, 800, 250);
        const maxResults = clamp(max_results, 1, 40, 12);
        const out = ["# Co-change"];

        if (filePath) {
          const abs = resolveWithinRoot(root, filePath);
          const rel = toRel(root, abs);
          const log = runGit(
            root,
            ["log", "-n", String(maxCommits), "--no-merges", "--name-only", "--pretty=format:@@COMMIT@@%h|%s"],
            { allowFail: true, timeoutMs: 30_000, maxBuffer: 8_000_000 },
          );
          if (log == null) throw new Error("git log failed; the repository may have no commits yet.");
          const commits = parseCommitLog(log);
          const touching = commits.filter((c) => c.files.includes(rel));
          const supportFloor =
            min_support != null ? clamp(min_support, 1, 50, 2) : touching.length < 4 ? 1 : 2;

          out.push(`\n## Partners of ${rel}`);
          out.push(`commits touching this path: ${touching.length} (scanned ${commits.length} non-merge commits)`);
          if (!touching.length) {
            out.push("(no history for this path in the scanned window; try like=<sibling> or a longer max_commits)");
          } else {
            const counts = new Map();
            let skippedHuge = 0;
            for (const c of touching) {
              if (c.files.length > 50) {
                skippedHuge++;
                continue;
              }
              for (const f of c.files) {
                if (f === rel) continue;
                counts.set(f, (counts.get(f) ?? 0) + 1);
              }
            }
            const usable = touching.length - skippedHuge;
            const partners = [...counts.entries()]
              .filter(([, n]) => n >= supportFloor)
              .map(([p, n]) => ({
                path: p,
                n,
                ratio: usable ? n / Math.max(1, usable) : 0,
                bucket: classifyPath(p),
              }))
              .sort((a, b) => b.n - a.n || b.ratio - a.ratio || a.path.localeCompare(b.path));

            if (skippedHuge) out.push(`ignored ${skippedHuge} huge commit(s) (>50 files)`);
            if (!partners.length) out.push(`(no partner met min_support=${supportFloor})`);

            for (const bucket of ["code", "tests", "docs", "config", "other"]) {
              const rows = partners.filter((p) => p.bucket === bucket).slice(0, maxResults);
              if (!rows.length) continue;
              out.push(`\n### ${bucket}`);
              for (const row of rows) {
                out.push(`${row.path}  ${row.n}/${touching.length}  (${Math.round(row.ratio * 100)}%)`);
              }
            }
          }
        }

        if (like) {
          const abs = resolveWithinRoot(root, like);
          const rel = toRel(root, abs);
          const intro = runGit(
            root,
            ["log", "--diff-filter=A", "--follow", "-1", "--name-only", "--pretty=format:@@COMMIT@@%h|%s", "--", rel],
            { allowFail: true, timeoutMs: 20_000 },
          );
          out.push(`\n## Like ${rel}`);
          if (!intro) {
            out.push("(no introducing commit found; the path may be untracked or older than rename history)");
          } else {
            const parsed = parseCommitLog(intro.endsWith("\n") ? intro : `${intro}\n`);
            // `git log --name-only -- path` only lists matching files; re-read the full commit.
            const hash = parsed[0]?.hash ?? intro.match(/^@@COMMIT@@([0-9a-f]+)\|/)?.[1];
            const subject = parsed[0]?.subject ?? "";
            if (!hash) {
              out.push("(could not parse introducing commit)");
            } else {
              const full = runGit(root, ["show", "--name-only", "--pretty=format:@@COMMIT@@%h|%s", hash], {
                allowFail: true,
                timeoutMs: 15_000,
              });
              const commit = parseCommitLog(full ? `${full}\n` : "")[0];
              out.push(`introduced in ${hash}${subject ? ` ${subject}` : commit?.subject ? ` ${commit.subject}` : ""}`);
              const files = commit?.files ?? [];
              if (!files.length) out.push("(commit listed no files)");
              if (files.length > 25) {
                out.push(
                  `note: introducing commit touched ${files.length} files (bulk commit). Prefer co_change path='${rel}' for tighter partners.`,
                );
              }
              const cap = files.length > 25 ? 12 : files.length;
              for (const bucket of ["code", "tests", "docs", "config", "other"]) {
                const rows = files.filter((f) => classifyPath(f) === bucket);
                if (!rows.length) continue;
                out.push(`\n### ${bucket}`);
                const shown = rows.slice(0, cap);
                out.push(shown.join("\n"));
                if (rows.length > shown.length) out.push(`… ${rows.length - shown.length} more`);
              }
            }
          }
        }

        return truncateOutput(out.join("\n"));
      },
    },

    {
      name: "verify_plan",
      description:
        "Exact commands to check a change: scoped test runs in the repo's runner, plus lint / typecheck / build " +
        "when the manifest or CI defines them. Defaults to the working-tree diff (including untracked files). " +
        "Emits commands only — does not run them. Pair with tests_for when you need the mapping without commands.",
      inputSchema: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Changed files or directories (relative). Defaults to the git working tree vs HEAD.",
          },
          path: { type: "string", description: "Single path; merged with paths[]." },
        },
      },
      async execute({ paths, path: one } = {}) {
        const requested = clampPaths([...(Array.isArray(paths) ? paths : []), one].filter(Boolean), 40);
        let changed = requested;
        let source = "arguments";
        if (!changed.length) {
          if (!isGitRepo(root)) {
            throw new Error("Pass paths[] (workspace is not a git repo, so the working-tree default is unavailable).");
          }
          changed = workingTreePaths(root);
          source = "working tree vs HEAD";
        } else {
          changed = changed.map((p) => {
            const abs = resolveWithinRoot(root, p);
            return toRel(root, abs);
          });
        }

        const out = ["# Verify plan", `paths (${source}): ${changed.length ? changed.join(", ") : "(none)"}`];
        if (!changed.length) {
          out.push("\n(no changed paths; pass paths[] or edit a file first)");
          return truncateOutput(out.join("\n"));
        }

        const { files: allFiles } = await collectFiles(root, root);
        const resolver = createResolver(root, allFiles);

        /** @type {Map<string, {cwd: string, tests: Set<string>, sources: Set<string>}>} */
        const groups = new Map();
        const ensure = (cwd) => {
          if (!groups.has(cwd)) groups.set(cwd, { cwd, tests: new Set(), sources: new Set() });
          return groups.get(cwd);
        };

        for (const rel of changed) {
          const kind = await pathKind(path.join(root, rel));
          const filesHere =
            kind === "directory"
              ? allFiles.filter((f) => f === rel || f.startsWith(`${rel}/`))
              : [rel];
          for (const file of filesHere) {
            const jsPkg = await nearestManifest(root, file, ["package.json"]);
            const pyPkg = await nearestManifest(root, file, ["pyproject.toml", "pytest.ini", "setup.cfg"]);
            const goPkg = await nearestManifest(root, file, ["go.mod"]);
            const rsPkg = await nearestManifest(root, file, ["Cargo.toml"]);
            let cwd = ".";
            if (jsPkg) cwd = jsPkg.dir;
            else if (pyPkg) cwd = pyPkg.dir;
            else if (goPkg) cwd = goPkg.dir;
            else if (rsPkg) cwd = rsPkg.dir;
            const g = ensure(cwd);
            if (isTestPath(file)) g.tests.add(file);
            else if (isCodeFile(file)) {
              g.sources.add(file);
              const { found, inFile } = await findTestsFor(root, file, allFiles, { resolver, max: 8 });
              for (const t of found) g.tests.add(t);
              for (const t of inFile) g.tests.add(`${file} (${t})`);
            }
          }
        }

        out.push("\n## Commands");
        let step = 1;
        const pushCmd = (cwd, cmd, why) => {
          out.push(`${step++}. ${cmd}`);
          out.push(`   cwd: ${cwd}`);
          if (why) out.push(`   why: ${why}`);
        };

        for (const g of groups.values()) {
          const pkgFile = g.cwd === "." ? "package.json" : `${g.cwd}/package.json`;
          const pkg = await readPkg(root, pkgFile);
          const testFiles = [...g.tests].filter((t) => !t.includes(" (")).sort();

          if (pkg) {
            const runner = await detectJsRunner(root, g.cwd, pkg);
            if (runner.testScript || testFiles.length) {
              const cmd = scopedTestCommand(runner, testFiles);
              pushCmd(
                g.cwd,
                cmd,
                runner.testScript
                  ? `${pkgFile} scripts.test = ${runner.testScript}`
                  : "no test script; guessed from test files",
              );
            }
            for (const name of ["lint", "typecheck", "check", "build"]) {
              if (runner.scripts[name]) pushCmd(g.cwd, runner.run(name), `${pkgFile} scripts.${name}`);
            }
            if (!runner.scripts.typecheck && (await pathKind(path.join(root, g.cwd === "." ? "tsconfig.json" : `${g.cwd}/tsconfig.json`))) === "file") {
              pushCmd(g.cwd, "npx tsc --noEmit", "tsconfig.json present, no typecheck script");
            }
          }

          const pyproject = await readTextFile(path.join(root, g.cwd === "." ? "pyproject.toml" : `${g.cwd}/pyproject.toml`));
          const pytestIni = (await pathKind(path.join(root, g.cwd === "." ? "pytest.ini" : `${g.cwd}/pytest.ini`))) === "file";
          if (!pkg && (pyproject || pytestIni || [...g.sources, ...g.tests].some((f) => f.endsWith(".py")))) {
            const files = testFiles.filter((f) => f.endsWith(".py"));
            pushCmd(g.cwd, files.length ? `pytest ${files.join(" ")}` : "pytest", "Python tests");
            if (pyproject && /\[tool\.ruff/.test(pyproject)) pushCmd(g.cwd, "ruff check .", "pyproject.toml [tool.ruff]");
            if (pyproject && /\[tool\.mypy/.test(pyproject)) pushCmd(g.cwd, "mypy .", "pyproject.toml [tool.mypy]");
          }

          if (!pkg && (await pathKind(path.join(root, g.cwd === "." ? "go.mod" : `${g.cwd}/go.mod`))) === "file") {
            const dirs = [...new Set([...g.sources, ...g.tests].map((f) => path.posix.dirname(f)))];
            const pkgs = dirs.map((d) => (d === "." ? "." : `./${d}`)).slice(0, 8);
            pushCmd(g.cwd, pkgs.length ? `go test ${pkgs.join(" ")}` : "go test ./...", "go.mod");
          }

          if (!pkg && (await pathKind(path.join(root, g.cwd === "." ? "Cargo.toml" : `${g.cwd}/Cargo.toml`))) === "file") {
            pushCmd(g.cwd, testFiles.length ? "cargo test" : "cargo test", "Cargo.toml (package-level; cargo has no stable single-file filter)");
          }

          const csprojHits = allFiles.filter((f) => /\.(csproj|fsproj)$/i.test(f) && (g.cwd === "." || f.startsWith(`${g.cwd}/`)));
          if (!pkg && csprojHits.length && [...g.sources, ...g.tests].some((f) => /\.(cs|fs)$/i.test(f))) {
            const testProj = csprojHits.find((f) => /test/i.test(f)) ?? csprojHits[0];
            pushCmd(g.cwd, `dotnet test ${testProj}`, "nearest test project");
          }

          if (g.sources.size || g.tests.size) {
            out.push(`   mapped sources: ${[...g.sources].slice(0, 12).join(", ") || "(none)"}`);
            out.push(`   mapped tests: ${testFiles.slice(0, 12).join(", ") || "(none found)"}`);
          }
        }

        const rootPkg = await readPkg(root, "package.json");
        if (rootPkg?.scripts) {
          for (const name of ["lint", "typecheck", "check"]) {
            if (rootPkg.scripts[name] && ![...groups.keys()].includes(".")) {
              const runner = await detectJsRunner(root, ".", rootPkg);
              pushCmd(".", runner.run(name), `root package.json scripts.${name}`);
            }
          }
        }

        const ci = await listCiRuns(root);
        if (ci.length) {
          out.push("\n## CI commands (from workflow run: lines)");
          for (const row of ci) {
            out.push(`${row.file}`);
            for (const cmd of row.runs) out.push(`  ${cmd}`);
          }
        }

        if (step === 1) {
          out.push("(could not infer a test runner; see entrypoint_map for scripts and bins)");
        } else {
          out.push("\nThese commands are not executed. Run the scoped test command first; fall back to the full suite if mapping found no tests.");
        }
        return truncateOutput(out.join("\n"));
      },
    },
  ];
}
