/**
 * Read-only git helpers for answering "when / who / what changed" questions.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";

import { resolveWithinRoot, toRel, truncateOutput } from "../workspace.mjs";

/**
 * Patches and blames are the only outputs here that grow with file size. A
 * full `git show -p` of one commit on a mid-sized repo hit the 48k global cap
 * (~12k tokens) every time in the tool bench, when the question was "what was
 * the commit about" and the message plus `--stat` would have answered it. So
 * patch text is opt-in (`patch: true`, or implied by `path`) and capped lower
 * than the global limit, with a hint on how to narrow.
 */
export const GIT_PATCH_MAX_CHARS = 16_000;
export const GIT_BLAME_MAX_CHARS = 16_000;

function capped(text, maxChars, hint) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  return `${truncateOutput(s, maxChars)}\n\n(output capped at ${maxChars} chars; ${hint})`;
}

function runGit(root, args, { timeoutMs = 10_000 } = {}) {
  const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 1_000_000,
  });
  if (result.error) {
    throw new Error(`git failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || "").trim() || `git exited ${result.status}`;
    throw new Error(err);
  }
  return (result.stdout ?? "").trimEnd();
}

function ensureGitRepo(root) {
  const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  if (result.status !== 0 || result.stdout.trim() !== "true") {
    throw new Error("Workspace is not inside a git work tree.");
  }
}

/**
 * @param {{workspaceRoot: string}} ctx
 * @returns {import("../mcp-server.mjs").McpTool[]}
 */
export function createGitTools({ workspaceRoot }) {
  const root = path.resolve(workspaceRoot);

  return [
    {
      name: "git_history",
      description:
        "Read-only git information for the workspace. Modes: " +
        "'log' (recent commits, optionally for a path), " +
        "'blame' (line authors for a file or a line range), " +
        "'show' (one commit: message and changed-file stats; patch: true or a path adds the diff), " +
        "'diff' (working tree or between refs: stats; patch: true or a path adds the diff). " +
        "Use to answer when something changed or who last touched a file. " +
        "For one function's history, prefer symbol_context with history: N.",
      inputSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            description: "One of: log, blame, show, diff (default log).",
            enum: ["log", "blame", "show", "diff"],
          },
          path: {
            type: "string",
            description: "File or directory relative to workspace (for log/blame/show/diff).",
          },
          ref: {
            type: "string",
            description: "Commit ref for show, or 'A..B' / ref for diff.",
          },
          max_count: {
            type: "integer",
            description: "For log: how many commits (default 15, max 50).",
          },
          patch: {
            type: "boolean",
            description: "For show/diff: include the patch text (default false; implied when path is given).",
          },
          start_line: {
            type: "integer",
            description: "For blame: first line (1-based) of the range to blame.",
          },
          end_line: {
            type: "integer",
            description: "For blame: last line of the range (default start_line + 60).",
          },
        },
      },
      async execute({ mode = "log", path: relPath, ref, max_count, patch, start_line, end_line } = {}) {
        ensureGitRepo(root);
        const m = String(mode || "log").toLowerCase();
        const wantPatch = patch === true || (patch == null && !!relPath);
        const patchHint = relPath
          ? "narrow with a smaller path, or use symbol_context with history: N for one symbol"
          : "pass path to limit the patch to one file";

        if (m === "log") {
          const n = Math.min(Math.max(1, max_count ?? 15), 50);
          const args = ["log", `-n`, String(n), "--date=short", "--format=%h %ad %an %s"];
          if (relPath) {
            const abs = resolveWithinRoot(root, relPath);
            args.push("--", toRel(root, abs));
          }
          const out = runGit(root, args);
          return out || "(no commits)";
        }

        if (m === "blame") {
          if (!relPath) throw new Error("path is required for blame mode.");
          const abs = resolveWithinRoot(root, relPath);
          const args = ["blame", "-e", "--date=short"];
          if (start_line != null) {
            const a = Math.max(1, Math.floor(Number(start_line)));
            const b = end_line != null ? Math.max(a, Math.floor(Number(end_line))) : a + 60;
            args.push("-L", `${a},${b}`);
          }
          args.push("--", toRel(root, abs));
          const out = runGit(root, args, { timeoutMs: 20_000 });
          return capped(out || "(empty blame)", GIT_BLAME_MAX_CHARS, "pass start_line/end_line to blame a range");
        }

        if (m === "show") {
          if (!ref) throw new Error("ref is required for show mode (e.g. a commit hash).");
          const args = ["show", "--stat", "--format=fuller", String(ref)];
          if (wantPatch) args.splice(2, 0, "-p");
          if (relPath) {
            const abs = resolveWithinRoot(root, relPath);
            args.push("--", toRel(root, abs));
          }
          const out = runGit(root, args, { timeoutMs: 20_000 });
          if (!wantPatch) return truncateOutput(out || "(empty)");
          return capped(out || "(empty)", GIT_PATCH_MAX_CHARS, patchHint);
        }

        if (m === "diff") {
          const args = ["diff", "--stat"];
          if (wantPatch) args.push("-p");
          if (ref) args.push(String(ref));
          if (relPath) {
            const abs = resolveWithinRoot(root, relPath);
            args.push("--", toRel(root, abs));
          }
          const out = runGit(root, args, { timeoutMs: 20_000 });
          if (!wantPatch) return truncateOutput(out || "(no diff)");
          return capped(out || "(no diff)", GIT_PATCH_MAX_CHARS, patchHint);
        }

        throw new Error(`Unknown mode '${mode}'. Use log, blame, show, or diff.`);
      },
    },
  ];
}
