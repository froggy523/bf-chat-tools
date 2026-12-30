/**
 * Local-model shortcuts: one-call orientation, explain-anything, and
 * compiler/test failure mapping. These names match what 20b-class models
 * already ask for, and each result is meant to finish the question.
 */

import path from "node:path";

import { isTestPath } from "../analysis.mjs";
import { collectFiles, pathKind, truncateOutput } from "../workspace.mjs";
import { createContextTools } from "./context.mjs";
import { createDiscoverTools } from "./discover.mjs";
import { createOverviewTools } from "./overview.mjs";
import { describeLocation, parseFrames, resolveFramePath, runLocate, runSymbolContext } from "./navigate.mjs";

const IDENT_RE = /^[A-Za-z_$][\w$]*(?:(?:\.|::|#)[A-Za-z_$][\w$]*)*[?!]?(?:\(\))?$/;
const PATH_LINE_RE = /^((?:[A-Za-z]:)?[\w./\\@+-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?$/;

function toolMap(list) {
  return Object.fromEntries(list.map((t) => [t.name, t]));
}

function looksLikeTrace(text) {
  const s = String(text ?? "");
  return (
    /\n\s*at\s+\S+/.test(s) ||
    /File "[^"]+", line \d+/.test(s) ||
    /\bin .+:line \d+/.test(s) ||
    /panic:/.test(s)
  );
}

function extractPathLine(text) {
  const s = String(text ?? "").trim();
  const m = s.match(PATH_LINE_RE);
  if (m) return { path: m[1], line: Number(m[2]) };
  return null;
}

function extractIdentifier(text) {
  const s = String(text ?? "").trim().replace(/^["'`]+|["'`]+$/g, "");
  if (IDENT_RE.test(s)) return s.replace(/\(\)$/, "");
  const named = s.match(/\b(?:explain|describe|what(?:'s| is)|show)\s+([A-Za-z_$][\w$]*(?:[.:#][A-Za-z_$][\w$]*)*)/i);
  if (named && IDENT_RE.test(named[1])) return named[1];
  return null;
}

function clip(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [section truncated]`;
}

/**
 * Parse compiler / test / runtime diagnostics from raw command output.
 * @returns {{file: string, line: number, message: string}[]}
 */
export function parseDiagnostics(output) {
  const text = String(output ?? "");
  const hits = [];
  const seen = new Set();
  const push = (file, line, message) => {
    const f = String(file ?? "").replace(/\\/g, "/").replace(/^file:\/\/\/?/, "");
    const n = Number(line);
    if (!f || !n) return;
    const key = `${f.toLowerCase()}:${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ file: f, line: n, message: String(message ?? "").trim().slice(0, 240) });
  };

  for (const line of text.split(/\r?\n/)) {
    let m;
    // TypeScript / C#: path(line,col): error TSxxxx: msg
    m = line.match(/^\s*(.+?)\((\d+),\d+\):\s+(?:error|warning)\s+\w+:\s+(.*)$/i);
    if (m) {
      push(m[1], m[2], m[3]);
      continue;
    }
    // rustc: --> path:line:col
    m = line.match(/^\s*-->\s+(.+):(\d+):\d+/);
    if (m) {
      push(m[1], m[2], line.trim());
      continue;
    }
    // Go: path:line:col: msg
    m = line.match(/^\s*(.+\.go):(\d+):\d+:\s+(.*)$/);
    if (m) {
      push(m[1], m[2], m[3]);
      continue;
    }
    // pytest: path:line: Error
    m = line.match(/^\s*(.+\.py):(\d+):\s+(\w*(?:Error|Exception|Failed).*)$/);
    if (m) {
      push(m[1], m[2], m[3]);
      continue;
    }
    // generic path:line: message (avoid URLs)
    m = line.match(/^\s*((?:[A-Za-z]:)?[\w./\\@+-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?:\s+(.*)$/);
    if (m && !/^https?:/i.test(m[1])) {
      push(m[1], m[2], m[3]);
    }
  }

  for (const fr of parseFrames(text)) {
    push(fr.raw, fr.line, fr.fn ? `frame ${fr.fn}` : "stack frame");
  }
  return hits;
}

function extractAssertion(output) {
  const text = String(output ?? "");
  const lines = text.split(/\r?\n/);
  const interesting = [];
  for (const line of lines) {
    if (
      /AssertionError|assert(?:ion)? failed|Expected values|strictly equal|to equal|FAILED|not ok \d+/i.test(line) ||
      /^\s*[+-]\s+\S/.test(line) ||
      /^\s*E\s+/.test(line)
    ) {
      interesting.push(line.trimEnd().slice(0, 240));
    }
    if (interesting.length >= 16) break;
  }
  const expected = text.match(/^\s*expected:\s+(.+)$/im)?.[1]?.trim();
  const actual = text.match(/^\s*(?:actual|received):\s+(.+)$/im)?.[1]?.trim();
  return { lines: interesting, expected, actual };
}

function extractTestNames(output) {
  const names = [];
  const text = String(output ?? "");
  for (const m of text.matchAll(/^\s*(?:not ok \d+\s+-\s+|FAIL(?:ED)?\s+|✕\s+|×\s+)(.+)$/gm)) {
    names.push(m[1].trim().slice(0, 160));
    if (names.length >= 8) break;
  }
  for (const m of text.matchAll(/_{2,}\s+(\S+)\s+_{2,}/g)) {
    names.push(m[1]);
    if (names.length >= 8) break;
  }
  return [...new Set(names)];
}

/**
 * @param {{workspaceRoot: string}} ctx
 * @returns {import("../mcp-server.mjs").McpTool[]}
 */
export function createLocalTools({ workspaceRoot }) {
  const root = path.resolve(workspaceRoot);
  const overview = toolMap(createOverviewTools({ workspaceRoot: root }));
  const context = toolMap(createContextTools({ workspaceRoot: root }));
  const discover = toolMap(createDiscoverTools({ workspaceRoot: root }));

  return [
    {
      name: "orient",
      description:
        "One-call start briefing for an unfamiliar repo: overview, how to run and test, env/port names, " +
        "source-tree digest, and contributor rules. Lists convention files that were checked and found absent " +
        "so you can stop hunting. Prefer this over repo_overview + project_conventions + entrypoint_map + " +
        "config_surface + dir_digest.",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        const digestPath = (await pathKind(path.join(root, "src"))) === "directory"
          ? "src"
          : (await pathKind(path.join(root, "lib"))) === "directory"
            ? "lib"
            : (await pathKind(path.join(root, "app"))) === "directory"
              ? "app"
              : ".";

        const sections = ["# Orient"];
        sections.push("\n" + clip(await overview.repo_overview.execute({ include_readme: true }), 7000));
        sections.push("\n" + clip(await context.entrypoint_map.execute({}), 3500));
        sections.push("\n" + clip(await context.config_surface.execute({}), 2000));
        sections.push("\n" + clip(await context.project_conventions.execute({ include_excerpts: true }), 4500));
        sections.push("\n" + clip(await context.dir_digest.execute({ path: digestPath, depth: 2, max_entries: 40 }), 2500));
        sections.push("\nNext: task_context for a coding task, explain for a symbol, verify_plan after an edit.");
        return truncateOutput(sections.join("\n"));
      },
    },

    {
      name: "explain",
      description:
        "Explain a symbol, location, stack trace, or short free-text ask in one call. Pass name, query, " +
        "path+line, or trace. Returns the definition body, callers, callees, tests, and last commit when a " +
        "symbol is identified. Use this when you would otherwise chain find_symbol + read_file + grep_search.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Symbol name, path:line, stack trace, or short free-text ask." },
          name: { type: "string", description: "Symbol name (same as query when you already know the identifier)." },
          path: { type: "string", description: "File relative to the workspace (with line)." },
          line: { type: "integer", description: "1-based line number (with path)." },
          trace: { type: "string", description: "Raw stack trace." },
        },
      },
      async execute({ query, name, path: filePath, line, trace } = {}) {
        if (trace && String(trace).trim()) return runLocate(root, { trace, body_lines: 80 });
        if (filePath && line) return runLocate(root, { path: filePath, line, body_lines: 80 });

        const q = String(query ?? name ?? "").trim();
        if (!q) throw new Error("Provide query, name, path+line, or trace.");

        if (looksLikeTrace(q)) return runLocate(root, { trace: q, body_lines: 80 });
        const at = extractPathLine(q);
        if (at) return runLocate(root, { path: at.path, line: at.line, body_lines: 80 });

        const ident = extractIdentifier(q) ?? (name ? extractIdentifier(name) : null);
        if (ident) {
          const report = await runSymbolContext(root, { name: ident, max_lines: 80 });
          if (!/^No definition found/.test(report)) return report;
        }

        const ranked = await discover.task_context.execute({ task: q, max_results: 5 });
        const top = ranked.match(/^\d+\.\s+(\S+):\d+(?:-\d+)?\s+\S+\s+(\S+)/m);
        if (top) {
          const leaf = top[2].split(".").pop();
          try {
            const report = await runSymbolContext(root, { name: leaf, path: top[1], max_lines: 80 });
            if (!/^No definition found/.test(report)) {
              return truncateOutput(`${ranked}\n\n${report}`);
            }
          } catch {
            // fall through to the ranked list
          }
        }
        return ranked;
      },
    },

    {
      name: "explain_failure",
      description:
        "Map raw compiler, test, or runtime output onto workspace code. Accepts tsc, node --test, pytest, " +
        "dotnet test, cargo, and go test logs, including assertion text with no stack. Returns failing frames, " +
        "enclosing symbols with the error line marked, asserted values when present, and the test names that failed.",
      inputSchema: {
        type: "object",
        properties: {
          output: { type: "string", description: "Raw stdout/stderr from the failing command." },
          max_frames: { type: "integer", description: "Max workspace locations to expand (default 6, max 12)." },
        },
        required: ["output"],
      },
      async execute({ output, max_frames } = {}) {
        const text = String(output ?? "").trim();
        if (!text) throw new Error("output must not be empty.");
        const maxFrames = Math.min(Math.max(1, max_frames ?? 6), 12);

        const { files: all } = await collectFiles(root, root);
        const lowerMap = new Map(all.map((f) => [f.toLowerCase(), f]));
        const diags = parseDiagnostics(text);
        const assertion = extractAssertion(text);
        const tests = extractTestNames(text);

        const out = ["# Failure"];
        if (tests.length) {
          out.push("\n## Failed tests");
          out.push(tests.join("\n"));
        }
        if (assertion.lines.length || assertion.expected || assertion.actual) {
          out.push("\n## Assertion");
          if (assertion.expected) out.push(`expected: ${assertion.expected.slice(0, 200)}`);
          if (assertion.actual) out.push(`actual: ${assertion.actual.slice(0, 200)}`);
          if (assertion.lines.length) out.push(assertion.lines.join("\n"));
        }

        const resolved = [];
        for (const d of diags) {
          const hit = resolveFramePath(root, d.file, all, lowerMap);
          if (!hit) continue;
          resolved.push({ ...d, rel: hit.rel });
          if (resolved.length >= maxFrames) break;
        }

        out.push(`\n## Locations (${resolved.length})`);
        if (!resolved.length) {
          out.push("(no workspace file:line found; paste a fuller log or use locate with a stack trace)");
        }
        for (let i = 0; i < resolved.length; i++) {
          const d = resolved[i];
          const kind = isTestPath(d.rel) ? "test" : "source";
          out.push(`\n### ${i + 1}. ${d.rel}:${d.line}  (${kind})`);
          if (d.message) out.push(d.message);
          if ((await pathKind(path.join(root, d.rel))) === "file") {
            out.push(await describeLocation(root, d.rel, d.line, { bodyLines: i === 0 ? 60 : 12, full: i === 0 }));
          }
        }

        const testFiles = [...new Set(resolved.filter((d) => isTestPath(d.rel)).map((d) => d.rel))];
        if (!testFiles.length) {
          const mentioned = all.filter((f) => isTestPath(f) && text.includes(path.posix.basename(f)));
          testFiles.push(...mentioned.slice(0, 6));
        }
        if (testFiles.length) {
          out.push("\n## Test files");
          out.push(testFiles.join("\n"));
        }

        return truncateOutput(out.join("\n"));
      },
    },
  ];
}
