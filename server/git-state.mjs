import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function nowIso() {
  return new Date().toISOString();
}

function runGit(cwd, args, timeout = 4000) {
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: res.status === 0, stdout: res.stdout || "", stderr: res.stderr || "" };
  } catch (err) {
    return { ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

export function getGitRepoRoot(cwd) {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok ? res.stdout.trim() : null;
}

/**
 * Create a deterministic plugin-managed Git worktree in a dedicated temp root
 * so the user's primary repo stays completely clean of untracked worktree folders.
 */
export function prepareManagedWorktree({ dataDir, swarmId, name, baseCwd }) {
  const repoRoot = getGitRepoRoot(baseCwd);
  if (!repoRoot) {
    throw new Error(`Cannot create managed worktree: "${baseCwd}" is not inside a Git repository.`);
  }
  const baseHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  if (!baseHead.ok || !baseHead.stdout.trim()) {
    throw new Error(`Cannot create managed worktree: repository "${repoRoot}" has no HEAD commit.`);
  }
  const baseCommit = baseHead.stdout.trim();
  const relSubdir = path.relative(repoRoot, path.resolve(baseCwd));

  const worktreesBase = path.join(dataDir || os.tmpdir(), "worktrees", swarmId);
  fs.mkdirSync(worktreesBase, { recursive: true });
  const worktreeRoot = path.join(worktreesBase, name);
  const safeSuffix = swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-10);
  const branch = `swarm/${safeSuffix}/${name}`;

  if (fs.existsSync(worktreeRoot)) {
    // Reuse existing verified worktree if it already points to the right repo
    const existingRoot = getGitRepoRoot(worktreeRoot);
    if (existingRoot) {
      const actualCwd = relSubdir ? path.join(worktreeRoot, relSubdir) : worktreeRoot;
      return {
        provider: "managed",
        resolution: "verified",
        repoRoot,
        worktreeRoot,
        requestedCwd: path.resolve(baseCwd),
        actualCwd: fs.existsSync(actualCwd) ? actualCwd : worktreeRoot,
        branch,
        baseCommit,
      };
    }
    throw new Error(`Managed worktree path already exists and is not a git worktree: ${worktreeRoot}`);
  }

  // Create worktree with a fresh branch rooted at HEAD (or fallback to detached if branch exists)
  let addRes = runGit(repoRoot, ["worktree", "add", "-b", branch, worktreeRoot, baseCommit], 15000);
  let detached = false;
  if (!addRes.ok) {
    addRes = runGit(repoRoot, ["worktree", "add", "--detach", worktreeRoot, baseCommit], 15000);
    detached = true;
  }
  if (!addRes.ok) {
    throw new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
  }

  const actualCwd = relSubdir ? path.join(worktreeRoot, relSubdir) : worktreeRoot;
  return {
    provider: "managed",
    resolution: "verified",
    repoRoot,
    worktreeRoot,
    requestedCwd: path.resolve(baseCwd),
    actualCwd: fs.existsSync(actualCwd) ? actualCwd : worktreeRoot,
    branch: detached ? null : branch,
    detached,
    baseCommit,
  };
}

/**
 * Capture bounded, machine-readable Git status & diff summary for a checkout.
 */
export function captureGitSnapshot(
  actualCwd,
  { requestedCwd = null, provider = "shared", resolution = "verified", baseCommit = null } = {}
) {
  if (!actualCwd || !fs.existsSync(actualCwd)) {
    return {
      schemaVersion: 1,
      provider,
      resolution: "missing",
      requestedCwd: requestedCwd || actualCwd,
      actualCwd,
      isGit: false,
      capturedAt: nowIso(),
    };
  }

  const repoRoot = getGitRepoRoot(actualCwd);
  if (!repoRoot) {
    return {
      schemaVersion: 1,
      provider,
      resolution: "not_git",
      requestedCwd: requestedCwd || actualCwd,
      actualCwd,
      isGit: false,
      capturedAt: nowIso(),
    };
  }

  const headRes = runGit(actualCwd, ["rev-parse", "HEAD"]);
  const headCommit = headRes.ok ? headRes.stdout.trim() : null;
  const branchRes = runGit(actualCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = branchRes.ok ? branchRes.stdout.trim() : null;
  const detached = !branch && Boolean(headCommit);

  // Parse porcelain v2 (-z) for exact file states without quoting bugs
  const statusRes = runGit(actualCwd, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  const files = [];

  if (statusRes.ok && statusRes.stdout) {
    const entries = statusRes.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      if (e.startsWith("1 ")) {
        // 1 XY sub mH mI mW hH hI path
        const parts = e.split(" ");
        const xy = parts[1] || "..";
        const filePath = parts.slice(8).join(" ");
        if (xy[0] !== ".") staged++;
        if (xy[1] !== ".") unstaged++;
        if (files.length < 100) files.push({ status: xy, path: filePath });
      } else if (e.startsWith("2 ")) {
        // Rename/copy entry consumes next NUL-separated origPath
        const parts = e.split(" ");
        const xy = parts[1] || "..";
        const filePath = parts.slice(9).join(" ");
        i++; // skip origPath
        if (xy[0] !== ".") staged++;
        if (xy[1] !== ".") unstaged++;
        if (files.length < 100) files.push({ status: xy, path: filePath });
      } else if (e.startsWith("u ")) {
        const parts = e.split(" ");
        const filePath = parts.slice(10).join(" ");
        conflicted++;
        if (files.length < 100) files.push({ status: "UU", path: filePath });
      } else if (e.startsWith("? ")) {
        const filePath = e.slice(2);
        untracked++;
        if (files.length < 100) files.push({ status: "??", path: filePath });
      }
    }
  }

  // Compute insertions/deletions against baseCommit (if committed) or HEAD (working tree)
  let insertions = 0;
  let deletions = 0;
  const diffTarget = baseCommit && headCommit && baseCommit !== headCommit ? [baseCommit, "HEAD"] : ["HEAD"];
  const numstat = runGit(actualCwd, ["diff", "--numstat", ...diffTarget]);
  if (numstat.ok && numstat.stdout) {
    for (const line of numstat.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\t(\d+)\t/);
      if (m) {
        insertions += Number.parseInt(m[1], 10);
        deletions += Number.parseInt(m[2], 10);
      }
    }
  }

  return {
    schemaVersion: 1,
    provider,
    resolution,
    isGit: true,
    repoRoot,
    requestedCwd: requestedCwd || actualCwd,
    actualCwd,
    branch,
    detached,
    baseCommit: baseCommit || headCommit,
    headCommit,
    commitsAhead: baseCommit && headCommit && baseCommit !== headCommit,
    dirty: staged + unstaged + untracked + conflicted > 0,
    counts: {
      staged,
      unstaged,
      untracked,
      conflicted,
      insertions,
      deletions,
      totalFiles: files.length,
    },
    files,
    capturedAt: nowIso(),
  };
}
