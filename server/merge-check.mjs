import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { publishNamedArtifact } from "./artifacts.mjs";

const DIFF = ["diff", "--no-ext-diff", "--no-textconv"];
const PATH_DIFF = [...DIFF, "--no-renames", "--name-only", "-z"];
const ACTIVE = new Set(["starting", "running", "verifying", "cancelling"]);

// Keep raw patch bytes intact. Never interpret partial output as an empty diff.
function git(cwd, args) {
  const res = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd, shell: false, timeout: 15000, maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    const why = res.error?.message || res.stderr?.toString().trim() || `exit ${res.status}`;
    throw new Error(`git ${args[0]} failed in ${cwd} (${why.slice(0, 500)})`);
  }
  return res.stdout;
}

function gitText(cwd, ...args) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(git(cwd, args)).replace(/\r?\n$/, "");
}

function readMeta(workersRoot, name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
    throw new Error(`Invalid worker name "${name}".`);
  }
  const file = path.join(workersRoot, name, "meta.json");
  if (!fs.existsSync(file)) throw new Error(`Worker @${name} not found in this swarm.`);
  const meta = JSON.parse(fs.readFileSync(file, "utf8"));
  if (meta.name != null && meta.name !== name) throw new Error(`Mismatched worker metadata for @${name}.`);
  return { ...meta, name };
}

function selectWorkers(workersRoot, workers) {
  if (!Array.isArray(workers) || new Set(workers).size !== workers.length) {
    throw new Error("workers must be an array of distinct worker names.");
  }
  const names = workers.length ? workers : fs.readdirSync(workersRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(workersRoot, entry.name, "meta.json")))
    .map((entry) => entry.name).sort();
  const selected = names.map((name) => readMeta(workersRoot, name))
    .filter((meta) => workers.length || meta.workspace?.provider === "managed");
  const active = selected.filter((m) => ACTIVE.has(m.status)).map((m) => `@${m.name}`);
  if (active.length) throw new Error(`Cannot check running or starting workers: ${active.join(", ")}.`);
  if (selected.length < 2) throw new Error("merge_check requires at least 2 managed worktree workers.");
  for (const meta of selected) {
    if (meta.workspace?.provider !== "managed") {
      throw new Error(`Worker @${meta.name} does not have a managed worktree.`);
    }
  }
  return selected;
}

function commonDir(root) {
  return fs.realpathSync(path.resolve(root, gitText(root, "rev-parse", "--git-common-dir")));
}

function checkoutIdentity(workspace) {
  const { worktreeRoot, actualCwd, repoRoot, baseCommit } = workspace;
  const root = fs.realpathSync(worktreeRoot || actualCwd);
  if (fs.realpathSync(gitText(root, "rev-parse", "--show-toplevel")) !== root ||
      (actualCwd && fs.realpathSync(actualCwd) !== root &&
        fs.realpathSync(gitText(actualCwd, "rev-parse", "--show-toplevel")) !== root)) {
    throw new Error("Registered worker checkout is not the actual Git worktree root.");
  }
  const common = commonDir(root);
  if (repoRoot && (fs.realpathSync(repoRoot) === root || commonDir(repoRoot) !== common)) {
    throw new Error("Worker checkout does not belong to the registered Git repository.");
  }
  if (typeof baseCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit) ||
      gitText(root, "rev-parse", "--verify", `${baseCommit}^{commit}`) !== baseCommit) {
    throw new Error("Missing or invalid baseCommit.");
  }
  const headCommit = gitText(root, "rev-parse", "--verify", "HEAD");
  if (headCommit !== baseCommit) git(root, ["merge-base", "--is-ancestor", baseCommit, headCommit]);
  return { root, common, headCommit };
}

function collectPaths(root, baseCommit) {
  function list(...args) {
    const text = gitText(root, ...args);
    if (!text) return [];
    if (!text.endsWith("\0")) throw new Error("Incomplete Git path list.");
    return text.slice(0, -1).split("\0");
  }
  const committedPaths = list(...PATH_DIFF, baseCommit, "HEAD", "--");
  const stagedPaths = list(...PATH_DIFF, "--cached", "HEAD", "--");
  const unstagedPaths = list(...PATH_DIFF, "--");
  const untrackedPaths = list("ls-files", "--others", "--exclude-standard", "-z");
  // Each unresolved stage has metadata and one tab before the actual path.
  const unmergedPaths = [...new Set(list("ls-files", "--unmerged", "-z").map((entry) => {
    const tab = entry.indexOf("\t");
    if (tab < 0) throw new Error("Invalid unmerged Git entry.");
    return entry.slice(tab + 1);
  }))];
  const paths = [...new Set([
    ...committedPaths, ...stagedPaths, ...unstagedPaths, ...untrackedPaths, ...unmergedPaths,
  ])].sort();
  return { committedPaths, stagedPaths, unstagedPaths, untrackedPaths, unmergedPaths, paths, fileCount: paths.length };
}

function compare(workers, ignoreCase) {
  const overlaps = [];
  const key = ignoreCase ? (p) => p.toLowerCase() : (p) => p;
  const indexes = workers.map((w) => new Map(w.paths.map((p) => [key(p), p])));
  // Also catch a file in one checkout blocking a directory in another.
  function findPrefixes(paths, other, found, includeExact) {
    for (const file of paths) {
      if (includeExact && other.has(file)) found.add(other.get(file));
      for (let slash = file.indexOf("/"); slash > 0; slash = file.indexOf("/", slash + 1)) {
        const prefix = file.slice(0, slash);
        if (other.has(prefix)) found.add(other.get(prefix));
      }
    }
  }
  for (let i = 0; i < workers.length; i++) {
    for (let j = i + 1; j < workers.length; j++) {
      const found = new Set();
      findPrefixes(indexes[j].keys(), indexes[i], found, true);
      findPrefixes(indexes[i].keys(), indexes[j], found, false);
      if (found.size) {
        overlaps.push({ a: workers[i].name, b: workers[j].name, paths: [...found].sort(), count: found.size });
      }
    }
  }
  return overlaps;
}

function recheckWorkers(workersRoot, initialByName, entries, changed) {
  function invalidate(entry, reason) {
    changed.add(entry.name);
    entry.complete = false;
    entry.error = reason;
  }
  // Run all slower Git checks first. A reservation can change on an earlier
  // checkout while we are still waiting for another checkout's HEAD.
  for (const entry of entries) {
    if (!entry.worktreeRoot) continue; // Already incomparable at initial inspection.
    try {
      if (gitText(entry.worktreeRoot, "rev-parse", "--verify", "HEAD") !== entry.headCommit) {
        invalidate(entry, "HEAD changed during merge_check.");
      }
    } catch (err) {
      invalidate(entry, err.message);
    }
  }
  for (const entry of entries) {
    try {
      const initial = initialByName.get(entry.name);
      const latest = readMeta(workersRoot, entry.name);
      const fields = ["status", "turnCount", "reservationId"].filter((key) => latest[key] !== initial[key]);
      if (fields.length) invalidate(entry, `Changed during merge_check: ${fields.join(", ")}.`);
    } catch (err) {
      invalidate(entry, err.message);
    }
  }
}

export function runMergeCheck(dataDir, { swarmId, workers = [], emitPatches = false }) {
  if (typeof swarmId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(swarmId)) {
    throw new Error("Invalid swarmId for merge_check.");
  }
  if (typeof emitPatches !== "boolean") throw new Error("emitPatches must be a boolean.");
  const workersRoot = path.join(dataDir, "swarms", swarmId, "workers");
  const selected = selectWorkers(workersRoot, workers);
  // Keep captured bytes private until the entire selection is stable. Spool
  // them one at a time so peak memory does not scale with total patch size.
  const patchDir = emitPatches ? fs.mkdtempSync(path.join(os.tmpdir(), "swarm-patches-")) : null;
  try {
    return compareCheckouts(dataDir, swarmId, workersRoot, selected, patchDir);
  } finally {
    if (patchDir) fs.rmSync(patchDir, { recursive: true, force: true });
  }
}

function compareCheckouts(dataDir, swarmId, workersRoot, selected, patchDir) {
  const initialByName = new Map(selected.map((meta) => [meta.name, meta]));
  const roots = new Set();
  const bases = new Set(selected.map((m) => m.workspace.baseCommit));
  const entries = [];
  const patches = [];
  const changed = new Set();
  let common = null;
  let incomparable = bases.size !== 1;
  let ignoreCase = false;

  for (const meta of selected) {
    const { name, turnCount: turn = 1, workspace } = meta;
    const entry = { name, turn, baseCommit: workspace.baseCommit ?? null, complete: false };
    entries.push(entry);
    try {
      if (!Number.isSafeInteger(turn) || turn < 1) throw new Error("Invalid worker turn.");
      const identity = checkoutIdentity(workspace);
      common ??= identity.common;
      if (common !== identity.common) throw new Error("Workers have different Git common directories.");
      if (roots.has(identity.root)) throw new Error("Workers share the same checkout.");
      roots.add(identity.root);
      entry.worktreeRoot = identity.root;
      entry.headCommit = identity.headCommit;
    } catch (err) {
      entry.error = err.message;
      incomparable = true;
    }
  }

  for (const entry of entries) {
    if (entry.error) continue;
    const { worktreeRoot: root, baseCommit, name } = entry;
    try {
      ignoreCase ||= gitText(root, "config", "--bool", "--default", "false", "--get", "core.ignorecase") === "true";
      Object.assign(entry, collectPaths(root, baseCommit));
      if (patchDir) {
        const patch = git(root, [...DIFF, "--binary", "--full-index", baseCommit, "--"]);
        fs.writeFileSync(path.join(patchDir, name), patch);
      }
      recheckWorkers(workersRoot, initialByName, [entry], changed);
      if (changed.has(name)) continue;
      entry.complete = true;
    } catch (err) {
      entry.error = err.message;
    }
  }

  const candidates = incomparable || changed.size ? [] : compare(entries.filter((w) => w.paths), ignoreCase);
  // Validate the entire selection after all scans and pairwise comparisons.
  recheckWorkers(workersRoot, initialByName, entries, changed);
  const changedWorkers = entries.filter((entry) => changed.has(entry.name)).map((entry) => entry.name);
  const collected = !incomparable && !changed.size && entries.every((w) => w.complete);
  const complete = collected && entries.every((w) => !w.unmergedPaths.length);
  if (complete && patchDir) {
    for (const { name, turn, untrackedPaths } of entries) {
      const artifact = publishNamedArtifact(dataDir, swarmId, {
        artifactId: `patch-${name}-t${turn}`, kind: "git-patch", mediaType: "text/x-diff",
        producer: { worker: name, turn }, content: fs.readFileSync(path.join(patchDir, name)),
      });
      patches.push({
        worker: name, artifactId: artifact.artifactId, sha256: artifact.sha256,
        includesUntracked: false, untrackedFiles: untrackedPaths,
      });
    }
  }
  const overlaps = changed.size ? [] : candidates;
  const manual = new Set(overlaps.flatMap(({ a, b }) => [a, b]));
  for (const entry of entries) {
    if (!collected || entry.unmergedPaths.length) manual.add(entry.name);
  }
  const independent = entries.filter((w) => !manual.has(w.name)).map((w) => w.name);
  const status = changed.size ? "incomplete" : incomparable ? "incomparable" :
    !complete ? "incomplete" : overlaps.length ? "overlap" : "clean";
  const result = {
    status, baseCommit: bases.size === 1 ? entries[0].baseCommit : null, complete,
    workers: entries, overlaps, independentGroups: independent.length ? [independent] : [],
    manualReviewRequired: [...manual], changedWorkers, patches,
    reportArtifactId: `merge-check-${randomUUID()}`,
  };
  publishNamedArtifact(dataDir, swarmId, {
    artifactId: result.reportArtifactId, kind: "merge-check", mediaType: "application/json",
    content: JSON.stringify(result, null, 2) + "\n",
  });
  return result;
}
