import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const DIFF_BASE = ["diff", "--no-ext-diff", "--no-textconv"];
const PATH_DIFF = [...DIFF_BASE, "--no-renames", "--name-only", "-z"];
const APPLY_ARGS = ["apply", "--binary", "--whitespace=nowarn"];
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function isWriteSandbox(sandbox) {
  return sandbox === "workspace-write" || sandbox === "danger-full-access";
}

export function resolveCanonicalPath(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

function gitExec(cwd, args, { timeout = 15_000, input } = {}) {
  const res = spawnSync("git", ["--no-optional-locks", ...args], { cwd, shell: false, timeout, maxBuffer: 64 * 1024 * 1024, input });
  return { ok: !res.error && res.status === 0, stdout: res.stdout || Buffer.alloc(0), stderr: res.error?.message || res.stderr?.toString("utf8") || "", status: res.status };
}

function gitMust(cwd, args, opts) {
  const res = gitExec(cwd, args, opts);
  if (!res.ok) throw new Error(`git ${args[0]} failed in ${cwd} (${(res.stderr.trim() || `exit ${res.status}`).slice(0, 400)})`);
  return res.stdout;
}

const gitText = (cwd, args, opts) => UTF8.decode(gitMust(cwd, args, opts)).replace(/\r?\n$/, "");
const gitOpt = (cwd, args, opts) => { const r = gitExec(cwd, args, opts); return r.ok ? r.stdout.toString("utf8").replace(/\r?\n$/, "") : null; };
const commonDir = (root) => fs.realpathSync(path.resolve(root, gitText(root, ["rev-parse", "--git-common-dir"])));
const isIgnoreCase = (root) => gitText(root, ["config", "--bool", "--default", "false", "--get", "core.ignorecase"]) === "true";

function isInsideRealDir(parentReal, targetPath) {
  const rel = path.relative(parentReal, fs.realpathSync(targetPath));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function gitListZ(cwd, args) {
  const text = gitText(cwd, args);
  if (!text) return [];
  if (!text.endsWith("\0")) throw new Error("Incomplete Git NUL-delimited path list.");
  return text.slice(0, -1).split("\0");
}

export function getGitRepoRoot(cwd) {
  return cwd && fs.existsSync(cwd) ? gitOpt(cwd, ["rev-parse", "--show-toplevel"], { timeout: 4_000 }) : null;
}

export function getGitCheckoutIdentity(cwd) {
  const canonicalPath = resolveCanonicalPath(cwd);
  if (!fs.existsSync(canonicalPath)) return { isGit: false, hasHead: false, canonicalPath };
  const info = gitExec(canonicalPath, ["rev-parse", "--git-common-dir", "--show-toplevel"], { timeout: 3_000 });
  const lines = info.ok ? info.stdout.toString("utf8").split(/\r?\n/) : [];
  const [common, root] = lines;
  if (!info.ok || !common || !root) return { isGit: false, hasHead: false, canonicalPath };
  const hasHead = gitExec(canonicalPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeout: 3_000 }).ok;
  return {
    isGit: true,
    hasHead,
    commonDir: resolveCanonicalPath(path.resolve(canonicalPath, common)),
    topLevel: resolveCanonicalPath(root),
    canonicalPath,
  };
}

export function createWorktree({ dataDir, swarmId, name, baseCwd }) {
  if (typeof swarmId !== "string" || !SWARM_ID_RE.test(swarmId) || typeof name !== "string" || !WORKER_NAME_RE.test(name)) {
    throw new Error("Invalid managed worktree swarmId or worker name.");
  }
  const repoRoot = getGitRepoRoot(baseCwd);
  if (!repoRoot) throw new Error(`Cannot create managed worktree: "${baseCwd}" is not inside a Git repository.`);
  const baseCommit = gitOpt(repoRoot, ["rev-parse", "--verify", "HEAD"])?.trim();
  if (!baseCommit) throw new Error(`Cannot create managed worktree: repository "${repoRoot}" has no HEAD commit.`);
  const realRepo = fs.realpathSync(repoRoot);
  if (!isInsideRealDir(realRepo, baseCwd)) throw new Error(`baseCwd "${baseCwd}" escapes Git repository root "${repoRoot}".`);
  const relSubdir = path.relative(realRepo, fs.realpathSync(baseCwd));
  const worktreesBase = path.resolve(dataDir || os.tmpdir(), "worktrees", swarmId);
  fs.mkdirSync(worktreesBase, { recursive: true });
  const worktreeRoot = path.join(worktreesBase, name);
  let branch = `swarm/${swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-10)}/${name}`, detached = false;

  if (fs.existsSync(worktreeRoot)) {
    const existing = getGitRepoRoot(worktreeRoot), realEx = existing ? fs.realpathSync(existing) : null;
    if (!realEx || fs.lstatSync(worktreeRoot).isSymbolicLink() || realEx !== fs.realpathSync(worktreeRoot) ||
        realEx === realRepo || commonDir(existing) !== commonDir(repoRoot)) {
      throw new Error(`Managed worktree root does not match requested repository: ${worktreeRoot}`);
    }
    branch = gitOpt(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    detached = !branch;
  } else {
    let addRes = gitExec(repoRoot, ["worktree", "add", "-b", branch, worktreeRoot, baseCommit]);
    if (!addRes.ok) { addRes = gitExec(repoRoot, ["worktree", "add", "--detach", worktreeRoot, baseCommit]); detached = true; branch = null; }
    if (!addRes.ok) throw new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.toString("utf8").trim()}`);
  }
  const candidate = relSubdir ? path.join(worktreeRoot, relSubdir) : worktreeRoot;
  const actualCwd = fs.existsSync(candidate) ? candidate : worktreeRoot;
  if (actualCwd !== worktreeRoot && !isInsideRealDir(fs.realpathSync(worktreeRoot), actualCwd)) throw new Error(`Managed working directory leaves the worktree: ${actualCwd}`);
  return { mode: "worktree", repoRoot, worktreeRoot, requestedCwd: path.resolve(baseCwd), actualCwd, branch, detached, baseCommit };
}

export function removeWorktree(workspace) {
  if (!workspace || workspace.mode !== "worktree") return { removed: false, reason: "not_worktree" };
  const { repoRoot, worktreeRoot, branch } = workspace;
  if (!repoRoot || !worktreeRoot) return { removed: false, reason: "missing_paths" };
  const safeReal = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const realRepo = safeReal(repoRoot), realWt = safeReal(worktreeRoot);
  if (realWt === realRepo || realRepo.startsWith(realWt + path.sep)) {
    throw new Error(`Refusing to remove worktree path that equals or contains repoRoot: ${worktreeRoot}`);
  }
  if (fs.existsSync(worktreeRoot)) {
    gitExec(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);
    if (fs.existsSync(worktreeRoot)) try { fs.rmSync(worktreeRoot, { recursive: true, force: true }); } catch {}
  }
  if (typeof branch === "string" && branch.startsWith("swarm/")) gitExec(repoRoot, ["branch", "-D", branch]);
  if (fs.existsSync(repoRoot)) gitExec(repoRoot, ["worktree", "prune"]);
  return { removed: true, worktreeRoot, branch: branch || null };
}

export function captureGitSnapshot(workspace) {
  const ws = typeof workspace === "string" ? { actualCwd: workspace } : (workspace || {});
  const actualCwd = ws.actualCwd || ws.worktreeRoot || ws.repoRoot || null, baseCommit = ws.baseCommit || null;
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0, totalFiles: 0 };
  const repoRoot = actualCwd ? getGitRepoRoot(actualCwd) : null;
  const snap = {
    isGit: Boolean(repoRoot), repoRoot, actualCwd, branch: null, detached: false, baseCommit,
    headCommit: null, commitsAhead: false, dirty: false, statusKnown: false, counts, files: [], filesTruncated: false,
  };
  if (!repoRoot) return snap;

  const headCommit = gitOpt(actualCwd, ["rev-parse", "HEAD"], { timeout: 4_000 });
  const branch = gitOpt(actualCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: 4_000 });
  const statusRes = gitExec(repoRoot, ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { timeout: 8_000 });
  Object.assign(snap, {
    headCommit, branch, detached: !branch && Boolean(headCommit), baseCommit: baseCommit || headCommit,
    commitsAhead: Boolean(baseCommit && headCommit && baseCommit !== headCommit), statusKnown: statusRes.ok,
  });
  const paths = new Set();
  const record = (status, filePath, oldPath = null) => {
    if (!filePath) { snap.statusKnown = false; return; }
    if (!paths.has(filePath) && snap.files.length < 100) snap.files.push(oldPath ? { status, path: filePath, oldPath } : { status, path: filePath });
    paths.add(filePath);
    if (oldPath) record("source", oldPath);
  };
  if (statusRes.ok && statusRes.stdout.length) {
    const entries = statusRes.stdout.toString("utf8").split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.startsWith("1 ") || e.startsWith("2 ")) {
        const renamed = e[0] === "2", parts = e.split(" "), xy = parts[1] || "..";
        counts.staged += xy[0] !== "." ? 1 : 0;
        counts.unstaged += xy[1] !== "." ? 1 : 0;
        record(xy, parts.slice(renamed ? 9 : 8).join(" "), renamed ? entries[++i] : null);
      } else if (e.startsWith("u ")) { counts.conflicted++; record("UU", e.split(" ").slice(10).join(" ")); }
      else if (e.startsWith("? ")) { counts.untracked++; record("??", e.slice(2)); }
    }
  }
  const countDiff = (targets, committed = false) => {
    const diff = gitExec(repoRoot, [...DIFF_BASE, "--numstat", "-z", ...targets, "--"], { timeout: 8_000 });
    if (!diff.ok) { snap.statusKnown = false; return; }
    const entries = diff.stdout.toString("utf8").split("\0");
    for (let i = 0; i < entries.length - 1; i++) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entries[i]);
      if (!m) { snap.statusKnown = false; return; }
      counts.insertions += Number(m[1]) || 0;
      counts.deletions += Number(m[2]) || 0;
      const oldPath = m[3] ? null : entries[++i];
      if (committed) record("committed", m[3] || entries[++i], oldPath);
      else if (!m[3]) i++;
    }
  };
  if (snap.commitsAhead) COMMIT_RE.test(baseCommit) ? countDiff([baseCommit, headCommit], true) : (snap.statusKnown = false);
  if (headCommit) countDiff([headCommit]);
  else { countDiff(["--cached"]); countDiff([]); if (baseCommit || !branch) snap.statusKnown = false; }
  counts.totalFiles = paths.size;
  Object.assign(snap, { dirty: counts.staged + counts.unstaged + counts.untracked + counts.conflicted > 0, filesTruncated: paths.size > snap.files.length });
  return snap;
}

function checkoutIdentity(workspace) {
  const { worktreeRoot, actualCwd, repoRoot, baseCommit } = workspace;
  const root = fs.realpathSync(worktreeRoot || actualCwd);
  const top = (p) => fs.realpathSync(gitText(p, ["rev-parse", "--show-toplevel"]));
  if (top(root) !== root || (actualCwd && fs.realpathSync(actualCwd) !== root && top(actualCwd) !== root)) throw new Error("Registered worker checkout is not the actual Git worktree root.");
  const common = commonDir(root);
  if (repoRoot && (fs.realpathSync(repoRoot) === root || commonDir(repoRoot) !== common)) throw new Error("Worker checkout does not belong to the registered Git repository.");
  if (typeof baseCommit !== "string" || !COMMIT_RE.test(baseCommit) || gitText(root, ["rev-parse", "--verify", `${baseCommit}^{commit}`]) !== baseCommit) throw new Error("Missing or invalid baseCommit.");
  const headCommit = gitText(root, ["rev-parse", "--verify", "HEAD"]);
  if (headCommit !== baseCommit) gitMust(root, ["merge-base", "--is-ancestor", baseCommit, headCommit]);
  return { root, common, headCommit };
}

function collectPaths(root, baseCommit) {
  const z = (args) => gitListZ(root, args);
  const committedPaths = z([...PATH_DIFF, baseCommit, "HEAD", "--"]);
  const stagedPaths = z([...PATH_DIFF, "--cached", "HEAD", "--"]);
  const unstagedPaths = z([...PATH_DIFF, "--"]);
  const untrackedPaths = z(["ls-files", "--others", "--exclude-standard", "-z"]);
  const unmergedPaths = [...new Set(z(["ls-files", "--unmerged", "-z"]).map((e) => {
    const tab = e.indexOf("\t");
    if (tab < 0) throw new Error("Invalid unmerged Git entry.");
    return e.slice(tab + 1);
  }))];
  const paths = [...new Set([...committedPaths, ...stagedPaths, ...unstagedPaths, ...untrackedPaths, ...unmergedPaths])].sort();
  return { committedPaths, stagedPaths, unstagedPaths, untrackedPaths, unmergedPaths, paths, fileCount: paths.length };
}

function findOverlaps(workers, ignoreCase) {
  const norm = ignoreCase ? (p) => p.toLowerCase() : (p) => p;
  const idx = workers.map((w) => new Map(w.paths.map((p) => [norm(p), p])));
  const scan = (keys, other, found, exact) => {
    for (const f of keys) {
      if (exact && other.has(f)) found.add(other.get(f));
      for (let s = f.indexOf("/"); s > 0; s = f.indexOf("/", s + 1)) if (other.has(f.slice(0, s))) found.add(other.get(f.slice(0, s)));
    }
  };
  const overlaps = [];
  for (let i = 0; i < workers.length; i++) for (let j = i + 1; j < workers.length; j++) {
    const found = new Set();
    scan(idx[j].keys(), idx[i], found, true);
    scan(idx[i].keys(), idx[j], found, false);
    if (found.size) overlaps.push({ a: workers[i].name, b: workers[j].name, paths: [...found].sort(), count: found.size });
  }
  return overlaps;
}

function inspectMembers(members, minCount, opName) {
  if (!Array.isArray(members)) throw new Error(`${opName} requires an array of members.`);
  const seen = new Set(), roots = new Set();
  for (const m of members) {
    if (!m?.name || seen.has(m.name)) throw new Error(`${opName} requires distinct worker members.`);
    seen.add(m.name);
    if (m.state === "working") throw new Error(`Cannot run ${opName} while @${m.name} is working.`);
    if (m.workspace?.mode !== "worktree") throw new Error(`Worker @${m.name} does not have a managed worktree.`);
  }
  if (members.length < minCount) throw new Error(`${opName} requires at least ${minCount} managed worktree worker(s).`);
  const bases = new Set(members.map((m) => m.workspace.baseCommit));
  let common = null, incomparable = bases.size !== 1, ignoreCase = false;
  const entries = members.map((m) => {
    const entry = { name: m.name, baseCommit: m.workspace.baseCommit ?? null, complete: false };
    try {
      const id = checkoutIdentity(m.workspace);
      common ??= id.common;
      if (common !== id.common) throw new Error("Workers have different Git common directories.");
      if (roots.has(id.root)) throw new Error("Workers share the same checkout.");
      roots.add(id.root);
      ignoreCase ||= isIgnoreCase(id.root);
      Object.assign(entry, { worktreeRoot: id.root, headCommit: id.headCommit, common: id.common }, collectPaths(id.root, entry.baseCommit));
      entry.complete = true;
    } catch (err) { entry.error = err.message; if (!entry.worktreeRoot) incomparable = true; }
    return entry;
  });
  for (const e of entries) {
    if (e.complete && gitOpt(e.worktreeRoot, ["rev-parse", "--verify", "HEAD"]) !== e.headCommit) Object.assign(e, { complete: false, error: "HEAD changed during check." });
  }
  return { entries, bases, incomparable, ignoreCase };
}

export function mergeCheck(members) {
  const { entries, bases, incomparable, ignoreCase } = inspectMembers(members, 2, "merge_check");
  const collected = !incomparable && entries.every((w) => w.complete);
  const complete = collected && entries.every((w) => !w.unmergedPaths.length);
  const overlaps = collected ? findOverlaps(entries, ignoreCase) : [];
  const manual = new Set(overlaps.flatMap(({ a, b }) => [a, b]));
  for (const e of entries) if (!collected || e.unmergedPaths?.length) manual.add(e.name);
  const independent = entries.filter((w) => !manual.has(w.name)).map((w) => w.name);
  const status = incomparable ? "incomparable" : !complete ? "incomplete" : overlaps.length ? "overlap" : "clean";
  return { status, baseCommit: bases.size === 1 ? entries[0].baseCommit : null, workers: entries, overlaps, independentGroups: independent.length ? [independent] : [], manualReviewRequired: [...manual] };
}

function validateUntrackedFile(realRepoRoot, worktreeRoot, relPath) {
  const parts = relPath.split("/");
  if (!relPath || parts.some((p) => !p || p === "." || p === "..")) return "Invalid relative path.";
  for (let i = 0, cur = realRepoRoot; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) { if (err?.code === "ENOENT") break; return "Cannot inspect target repository directory."; }
    if (st.isSymbolicLink() || !st.isDirectory() || !isInsideRealDir(realRepoRoot, cur)) return "Path collides with existing file/symlink or escapes target repository.";
  }
  const src = path.join(worktreeRoot, relPath), dst = path.join(realRepoRoot, relPath);
  let srcSt, dstSt = null;
  try { srcSt = fs.statSync(src); if (!isInsideRealDir(worktreeRoot, src)) return "Untracked symlink escapes worktree root."; }
  catch { return "Untracked file is unreadable or dangling symlink."; }
  if (!srcSt.isFile()) return "Untracked entry is not a regular file and cannot be copied.";
  try { dstSt = fs.lstatSync(dst); } catch (err) { if (err?.code !== "ENOENT") return "Cannot inspect destination path in target repository."; }
  if (dstSt && (!dstSt.isFile() || !fs.readFileSync(dst).equals(fs.readFileSync(src)))) return "Untracked file collides with existing file in target repository.";
  return null;
}

export function integrateWorktrees({ baseCwd, members, dryRun = false, includeUntracked = true, strategy = "patch" }) {
  if (strategy !== "patch" && strategy !== "merge") throw new Error(`Unsupported integrate strategy "${strategy}".`);
  const repoRoot = getGitRepoRoot(baseCwd);
  if (!repoRoot) throw new Error(`Target "${baseCwd}" is not inside a Git repository.`);
  const realRepoRoot = fs.realpathSync(repoRoot), targetCommon = commonDir(repoRoot);
  if (gitListZ(repoRoot, ["ls-files", "--unmerged", "-z"]).length) throw new Error("Target repository has unresolved merge conflicts.");

  const check = Array.isArray(members) && members.length >= 2 ? mergeCheck(members) : null;
  if (check && check.status !== "clean") {
    const conflicts = [
      ...check.overlaps.flatMap((o) => o.paths.map((p) => ({ worker: `${o.a},${o.b}`, path: p, reason: `Overlapping path between @${o.a} and @${o.b}.` }))),
      ...check.workers.filter((w) => w.error || w.unmergedPaths?.length).map((w) => ({ worker: w.name, path: w.unmergedPaths?.[0], reason: w.error || "Worktree has unmerged paths." })),
    ];
    return { ok: false, dryRun, strategy, conflicts: conflicts.length ? conflicts : [{ worker: "all", reason: `merge_check status is "${check.status}".` }], mergeCheck: check };
  }
  const workers = check ? check.workers : inspectMembers(members, 1, "integrate").entries;
  if (!check && (workers[0].error || workers[0].unmergedPaths.length)) throw new Error(workers[0].error || `Worker @${workers[0].name} has unresolved merge conflicts.`);
  const plans = workers.map((w, i) => {
    if (w.common !== targetCommon) throw new Error(`Worker @${w.name} belongs to a different Git repository.`);
    return { member: members[i], name: w.name, root: w.worktreeRoot, headCommit: w.headCommit, baseCommit: w.baseCommit, collected: w };
  });

  const norm = isIgnoreCase(repoRoot) ? (p) => p.toLowerCase() : (p) => p;
  const baseDirty = new Set([...gitListZ(repoRoot, [...PATH_DIFF, "--cached", "HEAD", "--"]), ...gitListZ(repoRoot, [...PATH_DIFF, "--"])].map(norm));
  const conflicts = [], integrated = plans.map((p) => p.name);
  const targetHead = strategy === "merge" ? gitText(repoRoot, ["rev-parse", "HEAD"]) : null;
  if (strategy === "merge") {
    const dirty = plans.find((p) => p.collected.stagedPaths.length || p.collected.unstagedPaths.length || p.collected.untrackedPaths.length);
    if (dirty) throw new Error(`Worker @${dirty.name} has uncommitted or untracked changes; commit them first or use strategy: "patch".`);
  }
  for (const p of plans) {
    p.trackedFiles = strategy === "merge" ? p.collected.committedPaths : gitListZ(p.root, [...PATH_DIFF, p.baseCommit, "--"]);
    p.untrackedFiles = strategy === "patch" && includeUntracked ? p.collected.untrackedPaths : [];
    for (const rel of p.trackedFiles) if (baseDirty.has(norm(rel))) conflicts.push({ worker: p.name, path: rel, reason: "Target repository has uncommitted edits on this file." });
    if (strategy === "merge") {
      if (p.headCommit !== targetHead) {
        const mt = gitExec(repoRoot, ["merge-tree", "--write-tree", "HEAD", p.headCommit]);
        if (!mt.ok) conflicts.push({ worker: p.name, reason: (mt.stderr || mt.stdout.toString("utf8")).trim() || "Merge conflict detected." });
      }
    } else {
      p.patch = p.trackedFiles.length ? gitMust(p.root, [...DIFF_BASE, "--binary", "--full-index", p.baseCommit, "--"]) : Buffer.alloc(0);
      for (const rel of p.untrackedFiles) { const r = validateUntrackedFile(realRepoRoot, p.root, rel); if (r) conflicts.push({ worker: p.name, path: rel, reason: r }); }
      if (p.patch.length) {
        const res = gitExec(repoRoot, ["apply", "--check", ...APPLY_ARGS.slice(1)], { input: p.patch });
        if (!res.ok) conflicts.push({ worker: p.name, reason: res.stderr.trim() || "git apply --check failed." });
      }
    }
  }
  if (conflicts.length) return { ok: false, dryRun, strategy, conflicts };
  const trackedFiles = [...new Set(plans.flatMap((p) => p.trackedFiles))].sort();
  const untrackedFiles = [...new Set(plans.flatMap((p) => p.untrackedFiles))].sort();
  if (dryRun) return { ok: true, dryRun: true, strategy, integrated, trackedFiles, untrackedFiles, conflicts: [] };

  const untrackedCopied = [], done = [];
  for (const p of plans) {
    if (strategy === "merge") {
      const res = gitExec(repoRoot, ["merge", "--no-ff", "--no-edit", p.member.workspace.branch || p.headCommit]);
      if (!res.ok) { gitExec(repoRoot, ["merge", "--abort"]); return { ok: false, dryRun: false, strategy, integrated: done, conflicts: [{ worker: p.name, reason: res.stderr.trim() || "git merge failed." }] }; }
    } else {
      if (p.patch.length) gitMust(repoRoot, APPLY_ARGS, { input: p.patch });
      for (const rel of p.untrackedFiles) {
        const src = path.join(p.root, rel), dst = path.join(realRepoRoot, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, fs.statSync(src).mode & 0o777);
        untrackedCopied.push(rel);
      }
    }
    done.push(p.name);
  }
  return { ok: true, dryRun: false, strategy, integrated: done, trackedFiles, untrackedCopied, diffStat: gitOpt(repoRoot, strategy === "merge" ? ["diff", "--stat", targetHead, "HEAD"] : ["diff", "--stat"]) || "" };
}
