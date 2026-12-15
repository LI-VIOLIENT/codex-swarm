import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function nowIso() {
  return new Date().toISOString();
}

function runGit(cwd, args, timeout = 4000) {
  try {
    const res = spawnSync("git", ["--no-optional-locks", ...args], {
      cwd,
      encoding: "utf8",
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: !res.error && res.status === 0, stdout: res.stdout || "", stderr: res.error?.message || res.stderr || "" };
  } catch (err) {
    return { ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

export function getGitRepoRoot(cwd) {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok ? res.stdout.replace(/\r?\n$/, "") : null;
}

function commonDir(root) {
  const result = runGit(root, ["rev-parse", "--git-common-dir"]);
  if (!result.ok) throw new Error(`Cannot determine Git common directory for ${root}.`);
  return fs.realpathSync(path.resolve(root, result.stdout.replace(/\r?\n$/, "")));
}

function previousBaseCommit(workerDir, worktreeRoot) {
  const metaFile = path.join(workerDir, "meta.json");
  if (!fs.existsSync(metaFile)) return null;
  const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  let workspace = meta.workspace;
  // The scheduler may already have replaced meta with a fresh reservation.
  if (!workspace?.baseCommit && meta.status === "starting" && meta.turnCount > 1) {
    const spec = path.join(workerDir, `turn-${meta.turnCount - 1}.spec.json`);
    if (fs.existsSync(spec)) workspace = JSON.parse(fs.readFileSync(spec, "utf8")).workspace;
  }
  if (workspace?.provider !== "managed" || workspace.worktreeRoot !== worktreeRoot) return null;
  return workspace.baseCommit || null;
}

function worktreeCwd(root, relSubdir) {
  const cwd = path.join(root, relSubdir);
  if (!fs.existsSync(cwd)) return root;
  const relative = path.relative(fs.realpathSync(root), fs.realpathSync(cwd));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Managed working directory leaves the worktree: ${cwd}`);
  }
  return cwd;
}

/**
 * Create a deterministic plugin-managed Git worktree in a dedicated temp root
 * so the user's primary repo stays completely clean of untracked worktree folders.
 */
export function prepareManagedWorktree({ dataDir, swarmId, name, baseCwd }) {
  if (typeof swarmId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(swarmId) ||
      typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
    throw new Error("Invalid managed worktree swarmId or worker name.");
  }
  const repoRoot = getGitRepoRoot(baseCwd);
  if (!repoRoot) {
    throw new Error(`Cannot create managed worktree: "${baseCwd}" is not inside a Git repository.`);
  }
  const baseHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  if (!baseHead.ok || !baseHead.stdout.trim()) {
    throw new Error(`Cannot create managed worktree: repository "${repoRoot}" has no HEAD commit.`);
  }
  const baseCommit = baseHead.stdout.trim();
  const relSubdir = path.relative(fs.realpathSync(repoRoot), fs.realpathSync(baseCwd));

  const worktreesBase = path.resolve(dataDir || os.tmpdir(), "worktrees", swarmId);
  fs.mkdirSync(worktreesBase, { recursive: true });
  const worktreeRoot = path.join(worktreesBase, name);
  const safeSuffix = swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-10);
  const branch = `swarm/${safeSuffix}/${name}`;

  if (fs.existsSync(worktreeRoot)) {
    const existingRoot = getGitRepoRoot(worktreeRoot);
    if (!existingRoot || fs.lstatSync(worktreeRoot).isSymbolicLink() ||
        fs.realpathSync(existingRoot) !== fs.realpathSync(worktreeRoot) ||
        fs.realpathSync(existingRoot) === fs.realpathSync(repoRoot) ||
        commonDir(existingRoot) !== commonDir(repoRoot)) {
      throw new Error(`Managed worktree root or Git common directory does not match the requested repository: ${worktreeRoot}`);
    }
    // A retry can reuse a checkout after the primary branch has advanced.
    const workerDir = path.join(dataDir || os.tmpdir(), "swarms", swarmId, "workers", name);
    const ref = runGit(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return {
      provider: "managed",
      resolution: "verified",
      repoRoot,
      worktreeRoot,
      requestedCwd: path.resolve(baseCwd),
      actualCwd: worktreeCwd(worktreeRoot, relSubdir),
      branch: ref.ok ? ref.stdout.trim() : null,
      detached: !ref.ok,
      baseCommit: previousBaseCommit(workerDir, worktreeRoot) || baseCommit,
    };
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

  return {
    provider: "managed",
    resolution: "verified",
    repoRoot,
    worktreeRoot,
    requestedCwd: path.resolve(baseCwd),
    actualCwd: worktreeCwd(worktreeRoot, relSubdir),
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
      statusKnown: false,
      filesTruncated: false,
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
      statusKnown: false,
      filesTruncated: false,
      capturedAt: nowIso(),
    };
  }

  const headRes = runGit(actualCwd, ["rev-parse", "HEAD"]);
  const headCommit = headRes.ok ? headRes.stdout.trim() : null;
  const branchRes = runGit(actualCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = branchRes.ok ? branchRes.stdout.trim() : null;
  const detached = !branch && Boolean(headCommit);

  // Parse porcelain v2 (-z) for exact file states without quoting bugs
  const statusRes = runGit(repoRoot, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
  let statusKnown = statusRes.ok;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  const files = [];
  const paths = new Set();
  function record(status, filePath, oldPath = null) {
    if (!filePath) {
      statusKnown = false;
      return;
    }
    if (!paths.has(filePath) && files.length < 100) {
      files.push(oldPath ? { status, path: filePath, oldPath } : { status, path: filePath });
    }
    paths.add(filePath);
    if (oldPath) record("source", oldPath);
  }

  if (statusRes.ok && statusRes.stdout) {
    const entries = statusRes.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      if (e.startsWith("1 ") || e.startsWith("2 ")) {
        // Rename/copy records include a score and a second NUL-delimited path.
        const renamed = e.startsWith("2 ");
        const parts = e.split(" ");
        const xy = parts[1] || "..";
        const filePath = parts.slice(renamed ? 9 : 8).join(" ");
        if (xy[0] !== ".") staged++;
        if (xy[1] !== ".") unstaged++;
        record(xy, filePath, renamed ? entries[++i] : null);
      } else if (e.startsWith("u ")) {
        const parts = e.split(" ");
        const filePath = parts.slice(10).join(" ");
        conflicted++;
        record("UU", filePath);
      } else if (e.startsWith("? ")) {
        const filePath = e.slice(2);
        untracked++;
        record("??", filePath);
      }
    }
  }

  // Count both legs, even if a later working-tree edit undoes a committed edit.
  // Keep dirty status independent from the set of committed paths.
  let insertions = 0;
  let deletions = 0;
  const commitsAhead = Boolean(baseCommit && headCommit && baseCommit !== headCommit);
  function countDiff(targets, committed = false) {
    const diff = runGit(repoRoot, [
      "diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", ...targets, "--",
    ]);
    if (!diff.ok) {
      statusKnown = false;
      return;
    }
    const entries = diff.stdout.split("\0");
    for (let i = 0; i < entries.length - 1; i++) {
      const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entries[i]);
      if (!match) {
        statusKnown = false;
        return;
      }
      insertions += Number(match[1]) || 0;
      deletions += Number(match[2]) || 0;
      // Under -z a rename has an empty name followed by the old and new paths.
      const oldPath = match[3] ? null : entries[++i];
      const filePath = match[3] || entries[++i];
      if (committed) record("committed", filePath, oldPath);
    }
  }
  if (commitsAhead) {
    if (/^[a-f0-9]{4,64}$/i.test(baseCommit)) countDiff([baseCommit, headCommit], true);
    else statusKnown = false;
  }
  if (headCommit) countDiff([headCommit]);
  else {
    // Unborn branch, with no HEAD to compare against.
    countDiff(["--cached"]);
    countDiff([]);
    if (baseCommit || !branch) statusKnown = false;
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
    commitsAhead,
    statusKnown,
    dirty: staged + unstaged + untracked + conflicted > 0,
    counts: {
      staged,
      unstaged,
      untracked,
      conflicted,
      insertions,
      deletions,
      totalFiles: paths.size,
    },
    files,
    filesTruncated: paths.size > files.length,
    capturedAt: nowIso(),
  };
}
