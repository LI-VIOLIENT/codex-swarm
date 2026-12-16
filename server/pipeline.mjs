import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  appendBoardPost,
  DEFAULT_MAX_CONCURRENT,
  getMaxConcurrent,
  listGlobalRunningWorkers,
  readJsonSafe,
  reconcileWorker,
  resolvePureMode,
  resolveSwarm,
  sendToWorker,
  spawnWorkers,
  swarmDir,
  validateWorkerName,
  withFileLock,
  workerDir,
  writeJsonAtomic,
} from "./swarm-core.mjs";
import { sha256Buffer } from "./artifacts.mjs";
import { parseWorkerVerdict, validatePreset, validateQualityProfile, VERDICT_PRESETS } from "./prompt-presets.mjs";
import { getQuotaTierConfig, MAX_CONCURRENT_LIMIT, normalizeQuotaTier, QUOTA_TIERS } from "./quota-tiers.mjs";
import { validateVerifyCmd } from "./verify.mjs";

const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const OCCUPIED = new Set(["dispatching", "running", "verifying"]);
const ACTIVE_WORKER = new Set(["starting", "running", "cancelling"]);
const ACTIVE = new Set(["pending", "ready", ...OCCUPIED, "awaiting_review"]);
const UNSUCCESSFUL = new Set(["failed", "cancelled", "blocked"]);
const MAX_NODES = MAX_CONCURRENT_LIMIT;
const SERIALIZED = "Serialized non-Git directory writer";

export function isWriteSandbox(s) {
  return s === "workspace-write" || s === "danger-full-access";
}

export function writerTarget(cwd, cache = new Map()) {
  let dir = path.resolve(cwd);
  try { dir = fs.realpathSync(dir); } catch { /* spawn validates missing directories */ }
  if (cache.has(dir)) return cache.get(dir);
  let repo = null;
  try {
    // Linked worktrees share a common Git directory. An unborn HEAD cannot
    // serve as the base for a managed worktree.
    const [, common] = execFileSync("git", ["rev-parse", "--show-toplevel", "--git-common-dir", "--verify", "HEAD^{commit}"],
      { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 4000 }).split(/\r?\n/);
    repo = fs.realpathSync(path.resolve(dir, common));
  } catch { /* serialize by canonical directory */ }
  const target = { dir, repo };
  cache.set(dir, target);
  return target;
}

function planWriters(ctx) {
  const ready = ctx.pipeline.nodes.filter(n => n.state === "ready" && isWriteSandbox(n.sandbox));
  if (!ready.some(n => !n.allowSharedCheckout)) return;
  const cache = new Map();
  const cwd = resolveSwarm(ctx.dataDir, ctx.swarmId).cwd;
  const active = new Set();
  const targets = new Map();
  const repoCounts = new Map();
  function countWriter(target) {
    if (target.repo) repoCounts.set(target.repo, (repoCounts.get(target.repo) || 0) + 1);
  }
  for (const { swarmId, name } of listGlobalRunningWorkers(ctx.dataDir)) {
    const w = readJsonSafe(path.join(workerDir(ctx.dataDir, swarmId, name), "meta.json"));
    if (!isWriteSandbox(w?.sandbox)) continue;
    const requested = w.requestedCwd || w.workspace?.requestedCwd || w.cwd;
    if (!requested) continue;
    const target = writerTarget(requested, cache);
    active.add(target.dir);
    countWriter(target);
  }
  for (const node of ready) {
    const target = writerTarget(node.cwd || cwd, cache);
    targets.set(node, target);
    countWriter(target);
  }
  return { active, targets, repoCounts };
}

function useManagedWorktree(node) {
  if (!node.worktree) node.autoWorktree = true;
  node.worktree = true;
  node.worktreeStrategy = "managed";
}

function nowIso() {
  return new Date().toISOString();
}

export function pipelinesDir(dataDir, swarmId) {
  return path.join(swarmDir(dataDir, swarmId), "pipelines");
}

export function pipelinePath(dataDir, swarmId, pipelineId) {
  if (typeof pipelineId !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(pipelineId)) {
    throw new Error("Invalid pipelineId.");
  }
  return path.join(pipelinesDir(dataDir, swarmId), `${pipelineId}.json`);
}

function integer(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function expandFanOutReduce({ nodes, fanOut, reduce } = {}) {
  if (nodes !== undefined) throw new Error("nodes and fanOut/reduce are mutually exclusive.");
  if (!fanOut || typeof fanOut !== "object" || Array.isArray(fanOut)) throw new Error("fanOut is required.");
  const { prefix, n, tasks, ...shared } = fanOut;
  if (typeof prefix !== "string" || !prefix) throw new Error("fanOut.prefix is required.");
  if (typeof shared.brief !== "string" || !shared.brief.trim()) throw new Error("fanOut.brief is required.");
  if ((n === undefined) === (tasks === undefined)) throw new Error("Specify exactly one of fanOut.n or fanOut.tasks.");
  if (tasks !== undefined && (!Array.isArray(tasks) || tasks.some(t => typeof t !== "string" || !t.trim()))) {
    throw new Error("fanOut.tasks must contain non-empty strings.");
  }
  if (reduce !== undefined && (!reduce || typeof reduce.id !== "string" || !NODE_ID_RE.test(reduce.id) ||
      typeof reduce.brief !== "string" || !reduce.brief.trim())) {
    throw new Error("reduce must be a node with id and brief.");
  }
  const count = integer(tasks ? tasks.length : n, "fanOut size", 1, MAX_NODES - (reduce ? 1 : 0));
  const expanded = Array.from({ length: count }, (_, i) => {
    const id = `${prefix}-${i + 1}`;
    validateWorkerName(id);
    return {
      isolatedContext: true, ...shared, id, name: id,
      sliceTarget: tasks ? tasks[i] : `Worker copy ${i + 1} of ${count}`,
    };
  });
  if (reduce) {
    expanded.push({ preset: "judge", ...reduce, dependsOn: expanded.map(n => n.id), inheritReports: true });
  }
  return expanded;
}

function normalizeNode(n) {
  if (!n || typeof n.id !== "string" || !NODE_ID_RE.test(n.id)) throw new Error(`Invalid node id "${n?.id}".`);
  const workerName = n.name ?? n.id;
  validateWorkerName(workerName);
  if (typeof n.brief !== "string" || !n.brief.trim()) throw new Error(`Node "${n.id}" needs a brief.`);
  for (const field of ["dependsOn", "fromWorkers", "attachArtifacts", "addDirs"]) {
    if (n[field] != null && !Array.isArray(n[field])) throw new Error(`${n.id}.${field} must be an array.`);
  }
  for (const field of ["isolatedContext", "skipGitRepoCheck", "verdictRequired", "allowSharedCheckout", "pure"]) {
    if (n[field] != null && typeof n[field] !== "boolean") throw new Error(`${n.id}.${field} must be boolean.`);
  }
  if (n.cwd != null && typeof n.cwd !== "string") throw new Error(`${n.id}.cwd must be a string.`);
  const reviewOf = n.reviewOf ?? null;
  if (reviewOf !== null && (typeof reviewOf !== "string" || !NODE_ID_RE.test(reviewOf))) {
    throw new Error(`Invalid reviewOf for "${n.id}".`);
  }
  const preset = validatePreset(reviewOf && (n.preset == null || n.preset === "") ? "audit" : n.preset);
  const verdictRequired = Boolean(reviewOf || n.verdictRequired);
  if (verdictRequired && !VERDICT_PRESETS.has(preset)) throw new Error("A verdict requires the audit or judge preset.");
  if (reviewOf && ((n.mode && n.mode !== "exec") || (n.sandbox && n.sandbox !== "read-only") || n.worktree)) {
    throw new Error(`reviewOf node "${n.id}" requires read-only exec in the author's checkout.`);
  }
  const verifyCmd = validateVerifyCmd(n.verifyCmd);
  const dependencies = new Set(n.dependsOn || []);
  if (reviewOf) dependencies.add(reviewOf);
  return {
    id: n.id, workerName, role: n.role || null, brief: n.brief.trim(), sliceTarget: n.sliceTarget ?? null,
    dependsOn: [...dependencies], inheritReports: n.inheritReports !== false,
    fromWorkers: n.fromWorkers || [], attachArtifacts: n.attachArtifacts || [],
    cwd: n.cwd || null, mode: n.mode || "exec", sandbox: n.sandbox || "read-only",
    allowSharedCheckout: n.allowSharedCheckout ?? false,
    worktree: Boolean(n.worktree), worktreeStrategy: n.worktreeStrategy || (n.worktree ? "managed" : null),
    model: n.model || null, reasoningEffort: n.reasoningEffort || null, profile: n.profile || null,
    pure: n.pure ?? null,
    addDirs: n.addDirs || [], reviewTarget: n.reviewTarget || null, skipGitRepoCheck: n.skipGitRepoCheck,
    preset, qualityProfile: n.qualityProfile == null ? null : validateQualityProfile(n.qualityProfile),
    isolatedContext: n.isolatedContext ?? false, verdictRequired, verifyCmd,
    verifyTimeoutSec: integer(n.verifyTimeoutSec ?? 300, "verifyTimeoutSec", 1, 3600),
    maxRevisions: n.maxRevisions == null ? null : integer(n.maxRevisions, "maxRevisions", 0),
    reviewOf, reviewerId: null,
    maxReviewRounds: reviewOf && n.maxReviewRounds != null ? integer(n.maxReviewRounds, "maxReviewRounds", 1) : null,
    state: "pending", nextAction: "spawn", attempt: 0, turn: null, dispatchId: null, reservationId: null,
    candidateTurn: null, completedTurn: null, verifyRevisions: 0, reviewRounds: 0, reviewRevisions: 0,
    lastVerdict: null, lastVerify: null, transitions: [], startedAt: null, finishedAt: null,
    error: null, errorCode: null,
  };
}

function normalizeDag(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) throw new Error("Pipeline requires a non-empty 'nodes' array.");
  if (nodes.length > MAX_NODES) throw new Error(`Pipeline exceeds maximum of ${MAX_NODES} nodes.`);
  const normalized = nodes.map(normalizeNode);
  const byId = new Map();
  const workers = new Set();
  for (const node of normalized) {
    if (byId.has(node.id)) throw new Error(`Duplicate pipeline node id "${node.id}".`);
    if (workers.has(node.workerName)) throw new Error(`Duplicate worker name "${node.workerName}" in pipeline.`);
    byId.set(node.id, node);
    workers.add(node.workerName);
  }
  for (const critic of normalized) {
    if (!critic.reviewOf) continue;
    const author = byId.get(critic.reviewOf);
    if (!author || author.reviewOf || author.reviewerId) {
      throw new Error(`Invalid reviewOf "${critic.reviewOf}" for "${critic.id}". Each non-critic author can have only one critic.`);
    }
    if (author.worktree && author.worktreeStrategy === "codex") {
      throw new Error(`Cannot review "${author.id}" with worktreeStrategy "codex" because its checkout is unknown. Use the default "managed" worktree.`);
    }
    author.reviewerId = critic.id;
    author.maxReviewRounds = critic.maxReviewRounds;
  }
  // A normal consumer also waits for the author's critic. Include that implicit
  // edge during cycle detection so a critic cannot wait for its own release.
  const visiting = new Set();
  const visited = new Set();
  function visit(node) {
    if (visited.has(node.id)) return;
    if (visiting.has(node.id)) throw new Error("Pipeline contains a dependency cycle.");
    visiting.add(node.id);
    for (const id of node.dependsOn) {
      const dep = byId.get(id);
      if (!dep) throw new Error(`Pipeline node "${node.id}" depends on unknown node "${id}".`);
      visit(dep);
      if (dep.reviewerId && dep.reviewerId !== node.id) visit(byId.get(dep.reviewerId));
    }
    visiting.delete(node.id);
    visited.add(node.id);
  }
  normalized.forEach(visit);
  return normalized;
}

export function listPipelines(dataDir, swarmId) {
  const dir = pipelinesDir(dataDir, swarmId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith(".json"))
    .map(f => readJsonSafe(path.join(dir, f)))
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

export function getPipeline(dataDir, swarmId, pipelineId) {
  const p = readJsonSafe(pipelinePath(dataDir, swarmId, pipelineId));
  if (!p) throw new Error(`Pipeline "${pipelineId}" not found in swarm "${swarmId}".`);
  return p;
}

function summarizePipelineStatus(pipeline) {
  const counts = Object.fromEntries([...ACTIVE, ...UNSUCCESSFUL, "succeeded"].map(s => [s, 0]));
  for (const n of pipeline.nodes) counts[n.state]++;
  const overall = pipeline.nodes.some(n => ACTIVE.has(n.state)) ? "running"
    : counts.failed || counts.blocked ? "failed" : counts.cancelled ? "cancelled" : "completed";
  return { overall, counts };
}

function transition(node, state, reason = null) {
  if (node.state === state) return;
  const at = nowIso();
  node.transitions = [...(node.transitions || []), { from: node.state, to: state, at, turn: node.turn, reason }].slice(-20);
  node.state = state;
  node.finishedAt = ACTIVE.has(state) ? null : at;
  node.queueReason = null;
  node.queuedReason = null;
  if (state === "ready" && reason !== "unreserved") node.readyAt = at;
  if (!ACTIVE.has(state)) node.nextAction = null;
}

function fail(node, code, message, state = "failed") {
  node.errorCode = code;
  node.error = message;
  transition(node, state, code);
}

function succeed(node) {
  node.completedTurn = node.candidateTurn;
  transition(node, "succeeded");
}

function savePipeline(file, pipeline) {
  for (const n of pipeline.nodes) {
    n.quality = {
      status: n.state, verifyStatus: n.state === "verifying" ? "running" : n.lastVerify?.status ?? null,
      nextAction: n.nextAction ?? null, queueReason: n.queueReason ?? null,
      verifyRevisions: n.verifyRevisions ?? 0, maxRevisions: n.maxRevisions ?? 0,
      reviewOf: n.reviewOf ?? null, reviewerId: n.reviewerId ?? null, lastVerdict: n.lastVerdict ?? null,
      reviewRounds: n.reviewRounds ?? 0, maxReviewRounds: n.maxReviewRounds ?? 0,
      reviewRevisions: n.reviewRevisions ?? 0, errorCode: n.errorCode ?? null,
    };
  }
  const { overall, counts } = summarizePipelineStatus(pipeline);
  pipeline.status = overall;
  pipeline.counts = counts;
  pipeline.updatedAt = nowIso();
  writeJsonAtomic(file, pipeline);
}

function propagate({ pipeline, byId }) {
  let changed;
  do {
    changed = false;
    for (const node of pipeline.nodes) {
      if (node.state === "awaiting_review") {
        const critic = byId.get(node.reviewerId);
        if (UNSUCCESSFUL.has(critic.state)) {
          fail(node, critic.errorCode || "REVIEW_FAILED", `Review by ${critic.id} ${critic.state}. ${critic.error || ""}`);
          changed = true;
        }
      }
      if (node.state !== "pending") continue;
      const deps = node.dependsOn.map(id => byId.get(id));
      const bad = deps.filter(d => UNSUCCESSFUL.has(d.state));
      if (bad.length) {
        fail(node, "UPSTREAM_FAILED", `Blocked by upstream node(s): ${bad.map(d => d.id).join(", ")}`, "blocked");
        changed = true;
      } else if (deps.every(d => d.id === node.reviewOf ? d.state === "awaiting_review" : d.state === "succeeded")) {
        transition(node, "ready");
        changed = true;
      }
    }
  } while (changed);
}

function turnPath(ctx, node, suffix, turn = node.turn) {
  return path.join(workerDir(ctx.dataDir, ctx.swarmId, node.workerName), `turn-${turn}.${suffix}.json`);
}

function matchesExecution(ctx, node, record, turn = node.turn) {
  const ref = record?.pipelineRef;
  return record && (record.turnCount ?? record.turn) === turn &&
    (!node.dispatchId || (record.dispatchId ?? ref?.dispatchId) === node.dispatchId) &&
    (!node.reservationId || record.reservationId === node.reservationId) &&
    (!ref || (ref.pipelineId === ctx.pipeline.pipelineId && ref.nodeId === node.id));
}

// Verdict text must come from the immutable object, never a board preview or
// the worker's latest report. Bind both the handoff and the runner receipt.
function readPinnedReport(ctx, node) {
  const handoff = readJsonSafe(turnPath(ctx, node, "handoff"));
  const expected = `report-${node.workerName}-t${node.turn}`;
  if (!handoff || handoff.artifactId !== expected || handoff.outcome !== "succeeded" ||
      !/^[0-9a-f]{64}$/.test(handoff.sha256) || (node.reportArtifactId && node.reportArtifactId !== expected) ||
      (node.reportSha256 && node.reportSha256 !== handoff.sha256)) {
    throw new Error(`Missing or inconsistent handoff for ${expected}.`);
  }
  if (node.reviewOf) {
    const candidate = node.reviewInput;
    const pinned = candidate && Array.isArray(handoff.inputs) && handoff.inputs.some(input =>
      input?.swarmId === ctx.swarmId && input.artifactId === candidate.artifactId && input.sha256 === candidate.sha256
    );
    if (!pinned) throw new Error(`Critic handoff ${expected} does not include the pinned author report.`);
  }
  const bytes = fs.readFileSync(path.join(swarmDir(ctx.dataDir, ctx.swarmId), "artifacts", "objects", handoff.sha256));
  if (!bytes.length || bytes.length !== handoff.bytes || sha256Buffer(bytes) !== handoff.sha256) {
    throw new Error(`Invalid report bytes for ${expected}.`);
  }
  node.reportArtifactId = expected;
  node.reportSha256 = handoff.sha256;
  return bytes.toString("utf8");
}

// Persist delivery together with acceptance. If the publisher exits after the
// append, the board deduplicates the same event on the next reconciliation.
function acceptCandidate(ctx, node, report) {
  succeed(node);
  node.pendingReport = {
    from: node.workerName, to: "coordinator", kind: "report", turn: node.completedTurn,
    eventId: `${ctx.pipeline.pipelineId}:${node.id}:t${node.completedTurn}:accepted`,
    body: `[Turn ${node.completedTurn} accepted] ${report.slice(0, 700)}`,
    handoff: {
      artifactId: node.reportArtifactId, sha256: node.reportSha256,
      path: path.join(swarmDir(ctx.dataDir, ctx.swarmId), "artifacts", "objects", node.reportSha256),
      bytes: Buffer.byteLength(report), truncated: report.length > 700,
    },
  };
}

function publishAcceptedReports(ctx) {
  for (const node of ctx.pipeline.nodes) {
    if (!node.pendingReport || node.state !== "succeeded") continue;
    try {
      appendBoardPost(ctx.dataDir, ctx.swarmId, node.pendingReport);
      delete node.pendingReport;
    } catch (err) {
      if (!retryReason(err)) console.error(`Cannot publish ${node.pendingReport.eventId}: ${err.message}`);
    }
  }
}

function applyReview(ctx, critic, report) {
  const author = ctx.byId.get(critic.reviewOf);
  if (!critic.reviewInput || author.state !== "awaiting_review" || author.candidateTurn !== critic.reviewInput.turn ||
      author.reportSha256 !== critic.reviewInput.sha256) {
    return fail(critic, "REVIEW_MISMATCH", "Review does not match the pending author candidate.");
  }
  const { valid, verdict, reason } = parseWorkerVerdict(report);
  function recordVerdict() {
    author.reviewRounds = ++critic.reviewRounds;
    author.lastVerdict = critic.lastVerdict = verdict;
    author.lastCriticTurn = critic.turn;
    author.lastCriticArtifactId = critic.reportArtifactId;
  }
  if (valid && verdict === "PASS") {
    const authorReport = readPinnedReport(ctx, author);
    const dir = workerDir(ctx.dataDir, ctx.swarmId, author.workerName);
    // Keep manual reservation changes out of the check-to-commit window.
    return withFileLock(path.join(dir, ".meta.lock"), () => {
      const meta = readJsonSafe(path.join(dir, "meta.json"));
      if (!meta || meta.status !== "waiting" || meta.cancelRequested || meta.turnCount !== author.candidateTurn ||
          !author.reservationId || meta.reservationId !== author.reservationId || !matchesExecution(ctx, author, meta)) {
        return fail(critic, "REVIEW_MISMATCH", `Author @${author.workerName} no longer owns the reviewed waiting turn.`);
      }
      recordVerdict();
      acceptCandidate(ctx, author, authorReport);
      acceptCandidate(ctx, critic, report);
      savePipeline(ctx.file, ctx.pipeline);
    });
  }
  recordVerdict();
  if (!valid) return fail(critic, "INVALID_VERDICT", reason || "Missing critic verdict.");
  if (critic.reviewRounds >= critic.maxReviewRounds) {
    fail(critic, "REVIEW_EXHAUSTED", "Critic requested revision on the final review round.");
  } else {
    author.candidateTurn = null;
    author.nextAction = "review_revise";
    transition(author, "ready", author.nextAction);
    critic.candidateTurn = null;
    critic.nextAction = "review_again";
    transition(critic, "pending", critic.nextAction);
  }
}

function checkVerification(ctx, node, result) {
  const verify = readJsonSafe(turnPath(ctx, node, "verify"));
  if (verify && (verify.turn !== node.turn || (node.reservationId && verify.reservationId !== node.reservationId) ||
      (verify.pipelineId && verify.pipelineId !== ctx.pipeline.pipelineId) || (verify.nodeId && verify.nodeId !== node.id) ||
      (result.verifyStatus && result.verifyStatus !== verify.status))) {
    fail(node, "VERIFY_MISMATCH", "Verification does not match the dispatched turn.");
    return false;
  }
  const status = result.verifyStatus ?? verify?.status;
  node.lastVerify = {
    turn: node.turn, status: status ?? "missing", exitCode: verify?.exitCode ?? result.verifyExitCode ?? null,
    stdoutArtifactId: verify?.stdoutArtifactId ?? null, stderrArtifactId: verify?.stderrArtifactId ?? null,
    durationMs: verify?.durationMs ?? null, errorPreview: verify?.errorPreview ?? null,
  };
  if (status === "passed") return true;
  if (status === "failed" || status === "timed_out") {
    if (node.verifyRevisions < node.maxRevisions) {
      node.nextAction = "verify_revise";
      transition(node, "ready", node.nextAction);
    } else {
      fail(node, "VERIFY_EXHAUSTED", `Verification ${status} after ${node.verifyRevisions} revision(s).`);
    }
  } else if (status === "cancelled") {
    fail(node, "VERIFY_CANCELLED", "Verification cancelled.", "cancelled");
  } else {
    fail(node, "VERIFY_ERROR", verify?.errorPreview || `Verification ${status || "result missing"}.`);
  }
  return false;
}

function reconcileExecution(ctx, node) {
  const resultFile = turnPath(ctx, node, "result");
  let receipt = readJsonSafe(resultFile);
  const meta = reconcileWorker(ctx.dataDir, ctx.swarmId, node.workerName);
  const same = matchesExecution(ctx, node, meta);
  // A runner may publish between the first read and the metadata snapshot.
  if (!receipt && fs.existsSync(resultFile)) {
    receipt = readJsonSafe(resultFile);
    if (!receipt) return fail(node, "EXECUTION_MISMATCH", `Unreadable result for turn ${node.turn}.`);
  }
  if (receipt && !matchesExecution(ctx, node, receipt)) {
    return fail(node, "EXECUTION_MISMATCH", `Invalid result for turn ${node.turn}.`);
  }
  if (!receipt && !same) {
    return fail(node, meta ? "EXECUTION_MISMATCH" : "WORKER_LOST", `No matching execution for turn ${node.turn}.`);
  }
  // A receipt is written before the reservation is released. Do not resume a
  // still-running worker or release a slot until cancellation has drained.
  if (same && ACTIVE_WORKER.has(meta.status)) {
    if (meta.verifyStatus === "running") transition(node, "verifying");
    return;
  }
  if (same && (meta.status === "killed" || meta.cancelRequested)) {
    return fail(node, "WORKER_CANCELLED", "Worker cancelled.", "cancelled");
  }
  if (ctx.pipeline.cancelRequested) return transition(node, "cancelled");
  const outcome = receipt ? receipt.outcome : meta.status === "waiting" ? "succeeded" : meta.status;
  if (outcome !== "succeeded") {
    const cancelled = outcome === "killed" || outcome === "cancelled";
    return fail(node, cancelled ? "WORKER_CANCELLED" : "WORKER_FAILED",
      (same && meta.error) || `Worker ${outcome}.`, cancelled ? "cancelled" : "failed");
  }
  const result = receipt || meta;
  if (same && meta.workspace) node.workspace = meta.workspace;
  node.reportArtifactId = result.reportArtifactId || null;
  node.reportSha256 = result.reportSha256 || null;
  if (node.verifyCmd) {
    transition(node, "verifying");
    if (!checkVerification(ctx, node, result)) return;
  }
  node.candidateTurn = node.turn;
  if (node.reviewOf || node.reviewerId || node.verdictRequired || node.verifyCmd) {
    const report = readPinnedReport(ctx, node);
    if (node.reviewOf) return applyReview(ctx, node, report);
    if (node.verdictRequired) {
      const parsed = parseWorkerVerdict(report);
      node.lastVerdict = parsed.verdict;
      if (!parsed.valid) return fail(node, "INVALID_VERDICT", parsed.reason);
      if (parsed.verdict !== "PASS") return fail(node, "REVIEW_EXHAUSTED", "Verdict requests revision.");
    }
    if (node.reviewerId) return transition(node, "awaiting_review");
    acceptCandidate(ctx, node, report);
    return savePipeline(ctx.file, ctx.pipeline);
  }
  succeed(node);
}

function dispatchOptions(ctx, node, { useSpawn = false } = {}) {
  const { swarmId, pipeline, byId } = ctx;
  const fromWorkers = [...(node.fromWorkers || [])];
  const attachArtifacts = [...(node.attachArtifacts || [])];
  let cwd = node.cwd;
  let message = node.brief;
  for (const id of node.dependsOn) {
    const dep = byId.get(id);
    if (id === node.reviewOf) {
      node.reviewInput = { name: dep.workerName, turn: dep.candidateTurn, artifactId: dep.reportArtifactId, sha256: dep.reportSha256 };
      fromWorkers.unshift({ swarmId, name: dep.workerName, turn: dep.candidateTurn });
      const workspace = dep.workspace;
      const git = readJsonSafe(turnPath(ctx, dep, "git"));
      if (workspace?.actualCwd && workspace.provider !== "codex") cwd = workspace.actualCwd;
      message += `\n\nReview @${dep.workerName} turn ${dep.candidateTurn} (round ${node.reviewRounds + 1}/${node.maxReviewRounds}).` +
        ` Read the pinned report and independently verify the author's work. Recheck prior findings and regressions.`;
      if (workspace?.actualCwd) message += `\nAuthor checkout: ${workspace.actualCwd}`;
      if (workspace?.baseCommit) message += `\nBase commit: ${workspace.baseCommit}`;
      if (git?.headCommit) message += `\nHead commit: ${git.headCommit}`;
    } else if (node.inheritReports !== false) {
      fromWorkers.push({ swarmId, name: dep.workerName, turn: dep.completedTurn || dep.turn || 1 });
    }
  }
  if (node.nextAction === "verify_revise") {
    const v = node.lastVerify;
    attachArtifacts.push(...[v.stdoutArtifactId, v.stderrArtifactId].filter(Boolean));
    message += `\n\nVerification ${v.status} on turn ${v.turn} (exit ${v.exitCode ?? "unknown"}).` +
      ` Read the attached logs, repair the root cause and preserve the acceptance criteria.\nCommand: ${JSON.stringify(node.verifyCmd)}`;
  } else if (node.nextAction === "review_revise") {
    const critic = byId.get(node.reviewerId);
    fromWorkers.unshift({ swarmId, name: critic.workerName, turn: node.lastCriticTurn });
    message += `\n\nRead the full critique by @${critic.workerName} turn ${node.lastCriticTurn}. Address each finding and provide verification evidence.`;
  }
  const { role, sliceTarget, mode, sandbox, worktree, worktreeStrategy, model, reasoningEffort, profile, pure,
    addDirs, reviewTarget, skipGitRepoCheck, preset, qualityProfile, isolatedContext, verdictRequired,
    verifyCmd, verifyTimeoutSec, maxRevisions, dispatchId } = node;
  return {
    swarmId, name: node.workerName, role, sliceTarget, cwd, mode, sandbox, worktree, worktreeStrategy,
    autoWorktree: node.autoWorktree === true, allowSharedCheckout: node.allowSharedCheckout === true,
    model, reasoningEffort, profile, ...(pure !== null && pure !== undefined ? { pure } : {}), addDirs, reviewTarget, skipGitRepoCheck, preset, qualityProfile,
    isolatedContext, verdictRequired, verifyCmd, verifyTimeoutSec, maxRevisions, fromWorkers, attachArtifacts,
    gatedCandidate: Boolean(verifyCmd || node.reviewerId || node.reviewOf || node.verdictRequired),
    expectedTurn: node.expectedTurn,
    dispatchId, pipelineRef: { pipelineId: pipeline.pipelineId, nodeId: node.id, attempt: (node.attempt || 0) + 1, dispatchId },
    ...(useSpawn ? { brief: message } : { message }),
  };
}

function bindDispatch(ctx, node, worker) {
  if (!matchesExecution(ctx, node, worker, node.expectedTurn)) {
    return fail(node, "EXECUTION_MISMATCH", "Reservation does not match dispatch intent.");
  }
  node.turn = node.expectedTurn;
  node.expectedTurn = null;
  node.reservationId = worker.reservationId ?? null;
  node.workspace = worker.workspace || readJsonSafe(turnPath(ctx, node, "spec"))?.workspace || node.workspace;
  node.attempt = (node.attempt || 0) + 1;
  if (node.nextAction === "verify_revise") node.verifyRevisions++;
  if (node.nextAction === "review_revise") {
    node.reviewRevisions++;
    ctx.byId.get(node.reviewerId).reviewRevisions = node.reviewRevisions;
  }
  node.startedAt = worker.startedAt || nowIso();
  ctx.pipeline.lastDispatchedAt = nowIso();
  node.reportArtifactId = null;
  node.reportSha256 = null;
  transition(node, "running", node.nextAction);
  node.nextAction = null;
  if (worker.status === "failed" || worker.status === "killed") {
    fail(node, "LAUNCH_FAILED", worker.error || worker.status, worker.status === "killed" ? "cancelled" : "failed");
  }
}

// The pipeline lock serializes a dispatch with recovery and cancellation. A dead
// owner may leave an intent with or without a corresponding reservation.
function recoverDispatch(ctx, node, retry = false) {
  const meta = readJsonSafe(path.join(workerDir(ctx.dataDir, ctx.swarmId, node.workerName), "meta.json"));
  const expected = node.expectedTurn ?? node.turn ?? 1;
  node.expectedTurn = expected;
  const record = matchesExecution(ctx, node, meta, expected) ? meta : readJsonSafe(turnPath(ctx, node, "result", expected));
  if (matchesExecution(ctx, node, record, expected)) {
    bindDispatch(ctx, node, record);
  } else if (!retry && (record || meta?.turnCount >= expected)) {
    fail(node, "EXECUTION_MISMATCH", "Worker no longer matches the interrupted dispatch.");
  } else {
    clearIntent(node);
    transition(node, "ready", "unreserved");
  }
}

function clearIntent(node) {
  // Keep the previous completed execution's identity until an intent replaces
  // it. A capacity miss has no reservation and cannot pin the next turn.
  if (node.expectedTurn == null) return;
  node.expectedTurn = null;
  node.dispatchId = null;
  node.reservationId = null;
}

function retryReason(err) {
  if (err?.code === "NON_GIT_WRITER_BUSY" || err?.code === "WRITER_CHECKOUT_BUSY") return SERIALIZED;
  const message = err?.message || String(err);
  if (err?.code === "CAPACITY_EXHAUSTED" || /Concurrency cap exceeded/.test(message)) return "global_capacity";
  if (err?.code === "LOCK_TIMEOUT" || /Timed out acquiring lock/.test(message)) return "lock_timeout";
  return null;
}

function dispatch(ctx, node, isolate) {
  const { dataDir, swarmId } = ctx;
  const swarm = resolveSwarm(dataDir, swarmId);
  const previous = readJsonSafe(path.join(workerDir(dataDir, swarmId, node.workerName), "meta.json"));
  const nodePure = resolvePureMode({ explicit: node.pure, previous, swarm });
  node.nextAction ||= "spawn";
  if (node.nextAction === "retry") {
    node.nextAction = (!nodePure && (previous?.status === "waiting" || (previous?.status === "paused" && previous.threadId)))
      ? "resume" : "spawn";
    if (isolate && node.nextAction === "spawn") useManagedWorktree(node);
  }
  if ((node.nextAction !== "spawn" || previous?.status === "paused") && (!previous || previous.turnCount !== node.turn ||
      previous.pipelineRef?.pipelineId !== ctx.pipeline.pipelineId || previous.pipelineRef?.nodeId !== node.id)) {
    return fail(node, "EXECUTION_MISMATCH", "Worker advanced outside this pipeline. Cannot resume the pinned turn.");
  }
  const useSpawn = node.nextAction === "spawn" || nodePure;
  node.dispatchId = crypto.randomUUID();
  node.reservationId = null;
  node.expectedTurn = previous ? (previous.turnCount || 1) + 1 : 1;
  const options = dispatchOptions(ctx, node, { useSpawn });
  transition(node, "dispatching", node.nextAction);
  savePipeline(ctx.file, ctx.pipeline);
  let worker;
  try {
    worker = useSpawn ? spawnWorkers(dataDir, options).workers[0] : sendToWorker(dataDir, options).worker;
  } catch (err) {
    const reason = retryReason(err);
    if (reason) {
      recoverDispatch(ctx, node, true);
      if (node.state === "ready") {
        node.queueReason = reason;
        if (reason === SERIALIZED) {
          node.queuedReason = reason;
          return;
        }
        return reason;
      }
    } else {
      fail(node, "DISPATCH_FAILED", err.message || String(err));
    }
    return;
  }
  bindDispatch(ctx, node, worker);
}

export function tickPipeline(dataDir, swarmId, pipelineId) {
  try {
    return advanceWithRetry(dataDir, swarmId, pipelineId, Infinity);
  } catch (err) {
    if (retryReason(err) !== "lock_timeout") throw err;
    return getPipeline(dataDir, swarmId, pipelineId);
  }
}

function advanceWithRetry(dataDir, swarmId, pipelineId, dispatchLimit, { retryPipelineLock = false } = {}) {
  const maxRetries = 2;
  for (let retry = 0; ; retry++) {
    try {
      const result = advancePipeline(dataDir, swarmId, pipelineId, dispatchLimit);
      if (!result?.hadLockTimeout || retry >= maxRetries) return result?.pipeline ?? null;
    } catch (err) {
      if (!retryPipelineLock || retry >= maxRetries || retryReason(err) !== "lock_timeout") throw err;
    }
    // Retry outside the pipeline lock so another runner can serve the wake.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (retry + 1) + Math.random() * 25);
  }
}

function occupiesSlot(ctx, node) {
  if (OCCUPIED.has(node.state)) return true;
  // Older snapshots can already show cancelled while the worker is draining.
  if (node.state !== "cancelled" || !node.turn) return false;
  const meta = reconcileWorker(ctx.dataDir, ctx.swarmId, node.workerName, { mutate: false });
  return matchesExecution(ctx, node, meta) && ACTIVE_WORKER.has(meta.status);
}

function needsTick(pipeline) {
  return pipeline.status === "running" || pipeline.nodes?.some(n => n.pendingReport);
}

function advancePipeline(dataDir, swarmId, pipelineId, dispatchLimit) {
  const file = pipelinePath(dataDir, swarmId, pipelineId);
  if (!fs.existsSync(file)) return null;
  const dir = pipelinesDir(dataDir, swarmId);
  const lock = path.join(dir, `.${pipelineId}.lock`);
  // One marker per pipeline prevents a sibling lock holder consuming our wake.
  const wake = path.join(dir, ".wake", pipelineId);
  function requestWake() {
    fs.mkdirSync(path.dirname(wake), { recursive: true });
    fs.writeFileSync(wake, "");
  }
  function advance() {
    const pipeline = getPipeline(dataDir, swarmId, pipelineId);
    const before = JSON.stringify(pipeline);
    const byId = new Map(pipeline.nodes.map(n => [n.id, n]));
    const ctx = { dataDir, swarmId, file, pipeline, byId };
    for (const node of pipeline.nodes) {
      if (node.state === "dispatching") recoverDispatch(ctx, node);
      if (node.state !== "running" && node.state !== "verifying") continue;
      try {
        reconcileExecution(ctx, node);
      } catch (err) {
        // A failed acceptance commit must abort the entire in-memory change,
        // never allow an author to remain successful while its critic fails.
        if (node.state === "succeeded") throw err;
        if (retryReason(err) === "lock_timeout") requestWake();
        else fail(node, "HANDOFF_INTEGRITY_ERROR", err.message);
      }
    }
    publishAcceptedReports(ctx);
    propagate(ctx);
    let occupied = pipeline.nodes.filter(n => occupiesSlot(ctx, n)).length;
    const limit = pipeline.maxParallel ?? getMaxConcurrent(dataDir);
    const writers = planWriters(ctx);
    let deferred = null;
    for (const node of pipeline.nodes) {
      if (node.state !== "ready") continue;
      clearIntent(node);
      const target = writers?.targets.get(node);
      if (target && !target.repo && !node.allowSharedCheckout && writers.active.has(target.dir)) {
        node.queueReason = node.queuedReason = SERIALIZED;
        continue;
      }
      node.queuedReason = null;
      // Keep the decision even if a slot limit delays this spawn until its peer finishes.
      const isolate = target?.repo && !node.allowSharedCheckout && writers.repoCounts.get(target.repo) > 1;
      if (isolate && node.nextAction === "spawn") useManagedWorktree(node);
      if (occupied >= limit || deferred) {
        node.queueReason = deferred || "max_parallel";
        continue;
      }
      if (dispatchLimit <= 0) {
        node.queueReason = null;
        continue;
      }
      // Avoid paying the same lock timeout for every member of a large batch.
      deferred = dispatch(ctx, node, isolate);
      if (OCCUPIED.has(node.state)) {
        if (target) writers.active.add(target.dir);
        occupied++;
        dispatchLimit--;
      }
    }
    // In particular, a synchronous spawn failure must block descendants now.
    propagate(ctx);
    const { overall, counts } = summarizePipelineStatus(pipeline);
    if (pipeline.status !== overall || JSON.stringify(pipeline.counts) !== JSON.stringify(counts) || before !== JSON.stringify(pipeline)) {
      savePipeline(file, pipeline);
    }
    return { pipeline, hadLockTimeout: deferred === "lock_timeout" };
  }
  try {
    return withFileLock(lock, () => {
      // This pass already serves any previously requested wake.
      if (fs.existsSync(wake)) fs.unlinkSync(wake);
      let updated = advance();
      for (let pass = 0; pass < 3 && !updated.hadLockTimeout && fs.existsSync(wake); pass++) {
        // Consume before rereading so a concurrent arrival can mark again.
        fs.unlinkSync(wake);
        dispatchLimit = Infinity;
        updated = advance();
      }
      // Never consume our own retry inside the same lock acquisition.
      if (updated.hadLockTimeout) requestWake();
      return updated;
    });
  } catch (err) {
    if (retryReason(err) === "lock_timeout") requestWake();
    throw err;
  }
}

export function tickSwarmPipelines(dataDir, swarmId) {
  return listPipelines(dataDir, swarmId).map(p => needsTick(p)
    ? tickPipeline(dataDir, swarmId, p.pipelineId) : p).filter(Boolean);
}

export function tickAllSwarmPipelines(dataDir, { preferredSwarmId = null } = {}) {
  const root = path.join(dataDir, "swarms");
  if (!fs.existsSync(root)) return [];
  const groups = [];
  for (const id of fs.readdirSync(root)) {
    const running = listPipelines(dataDir, id).filter(needsTick);
    if (running.length) groups.push({ id, running, last: running.map(p => p.lastDispatchedAt || "").sort().at(-1) });
  }
  // The last dispatch is a durable round-robin cursor across runner processes.
  // Reconcile the completing swarm first, but don't let it recapture every
  // released slot while an older queue exists in another swarm.
  groups.sort((a, b) => a.last.localeCompare(b.last) || Number(b.id === preferredSwarmId) - Number(a.id === preferredSwarmId));
  const results = new Map();
  function tick(id, pipe, limit) {
    try {
      const updated = advanceWithRetry(dataDir, id, pipe.pipelineId, limit, { retryPipelineLock: true });
      if (updated) results.set(`${id}/${pipe.pipelineId}`, updated);
      return updated;
    } catch (err) {
      // One busy or damaged pipeline must not suppress unrelated wakeups.
      if (!retryReason(err)) console.error(`Cannot tick ${id}/${pipe.pipelineId}: ${err.message}`);
    }
  }
  if (preferredSwarmId && groups[0]?.id !== preferredSwarmId) {
    const preferred = groups.find(g => g.id === preferredSwarmId);
    for (const p of preferred?.running || []) tick(preferredSwarmId, p, 0);
  }
  let queue = [];
  for (const g of groups) {
    g.running.sort((a, b) => (a.lastDispatchedAt || "").localeCompare(b.lastDispatchedAt || ""));
  }
  for (let i = 0; groups.some(g => i < g.running.length); i++) {
    for (const g of groups) {
      if (g.running[i]) queue.push({ id: g.id, pipe: g.running[i] });
    }
  }
  while (queue.length) {
    const next = [];
    for (const { id, pipe } of queue) {
      const updated = tick(id, pipe, queue.length === 1 ? Infinity : 1);
      if (queue.length > 1 && updated?.counts.ready && updated.nodes.some(n => n.state === "ready" && !n.queueReason)) {
        next.push({ id, pipe: updated });
      }
    }
    queue = next;
  }
  return [...results.values()];
}

export function createPipeline(dataDir, { swarmId, name, nodes, fanOut, reduce, title, goal, cwd, contextId, maxParallel }) {
  // Validate all explicit inputs before resolveSwarm can auto-create a swarm.
  if (maxParallel != null) integer(maxParallel, "maxParallel", 1, MAX_CONCURRENT_LIMIT);
  const normalized = normalizeDag(fanOut !== undefined || reduce !== undefined
    ? expandFanOutReduce({ nodes, fanOut, reduce }) : nodes);
  const globalTier = getQuotaTierConfig(dataDir);
  const swarm = resolveSwarm(dataDir, swarmId, {
    title: title || name || "Codex Pipeline", goal: goal || "", cwd: cwd || process.cwd(), contextId,
  }, { contextId });
  // An unpinned unlimited swarm keeps the original 1 revision / 2 reviews.
  const swarmTier = swarm.quotaTier == null ? null : QUOTA_TIERS[normalizeQuotaTier(swarm.quotaTier)];
  const tier = swarmTier ?? (globalTier.id === "unlimited" ? null : globalTier);
  const globalCap = getMaxConcurrent(dataDir, globalTier);
  const parallel = maxParallel ?? (swarmTier && swarmTier.id !== "unlimited"
    ? Math.min(swarmTier.maxConcurrent, globalCap)
    : globalCap);
  for (const node of normalized) {
    node.reasoningEffort ||= swarm.defaultReasoningEffort || "medium";
    node.maxRevisions ??= node.verifyCmd ? (tier?.defaultMaxRevisions ?? 1) : 0;
    node.maxReviewRounds ??= node.reviewOf || node.reviewerId ? (tier?.defaultMaxReviewRounds ?? 2) : 0;
  }
  const pipelineId = `pipe-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const pipeline = {
    schemaVersion: 2, pipelineId, swarmId: swarm.swarmId, name: (name || pipelineId).trim(),
    createdAt: nowIso(), maxParallel: parallel, nodes: normalized,
  };
  savePipeline(pipelinePath(dataDir, swarm.swarmId, pipelineId), pipeline);
  try {
    appendBoardPost(dataDir, swarm.swarmId, {
      from: "coordinator", to: "all", kind: "system",
      body: `Pipeline "${pipeline.name}" (${pipelineId}) created with ${normalized.length} node(s): ${normalized.map(n => n.id).join(", ")}`,
    });
  } catch (err) {
    if (!retryReason(err)) throw err;
  }
  return tickPipeline(dataDir, swarm.swarmId, pipelineId);
}

export function cancelPipeline(dataDir, { swarmId, pipelineId }) {
  const swarm = resolveSwarm(dataDir, swarmId);
  const file = pipelinePath(dataDir, swarm.swarmId, pipelineId);
  const lock = path.join(pipelinesDir(dataDir, swarm.swarmId), `.${pipelineId}.lock`);
  return withFileLock(lock, () => {
    const pipeline = getPipeline(dataDir, swarm.swarmId, pipelineId);
    pipeline.cancelRequested = true;
    const byId = new Map(pipeline.nodes.map(n => [n.id, n]));
    for (const node of pipeline.nodes) {
      if (node.state === "dispatching") recoverDispatch({ dataDir, swarmId: swarm.swarmId, pipeline, byId }, node);
      if (ACTIVE.has(node.state) && !OCCUPIED.has(node.state)) transition(node, "cancelled");
    }
    savePipeline(file, pipeline);
    return pipeline;
  });
}

export function retryPipelineNodes(dataDir, { swarmId, pipelineId, nodeIds = [] }) {
  const swarm = resolveSwarm(dataDir, swarmId);
  const file = pipelinePath(dataDir, swarm.swarmId, pipelineId);
  const lock = path.join(pipelinesDir(dataDir, swarm.swarmId), `.${pipelineId}.lock`);
  withFileLock(lock, () => {
    const pipeline = getPipeline(dataDir, swarm.swarmId, pipelineId);
    if (pipeline.cancelRequested && pipeline.nodes.some(n => OCCUPIED.has(n.state))) {
      throw new Error("Wait for cancellation to finish before retrying.");
    }
    pipeline.cancelRequested = false;
    const targets = new Set(nodeIds);
    // A failed gate must reopen as one unit, along with blocked descendants.
    for (const n of pipeline.nodes) {
      if (!nodeIds.length && UNSUCCESSFUL.has(n.state)) targets.add(n.id);
    }
    let size;
    do {
      size = targets.size;
      for (const n of pipeline.nodes) {
        if (!UNSUCCESSFUL.has(n.state)) continue;
        if (targets.has(n.reviewOf) || targets.has(n.reviewerId) ||
            (n.state === "blocked" && n.dependsOn.some(id => targets.has(id)))) targets.add(n.id);
      }
    } while (targets.size !== size);
    for (const node of pipeline.nodes) {
      if (!targets.has(node.id) || !UNSUCCESSFUL.has(node.state)) continue;
      transition(node, "pending", "retry");
      Object.assign(node, {
        nextAction: node.turn ? "retry" : "spawn", dispatchId: null, reservationId: null, expectedTurn: null,
        candidateTurn: null, completedTurn: null, reviewRounds: 0, reviewRevisions: 0, verifyRevisions: 0,
        lastVerify: null, lastVerdict: null, error: null, errorCode: null,
      });
    }
    savePipeline(file, pipeline);
  });
  return tickPipeline(dataDir, swarm.swarmId, pipelineId);
}
