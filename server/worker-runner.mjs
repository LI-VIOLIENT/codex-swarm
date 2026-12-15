#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { publishWorkerReport, sha256Buffer } from "./artifacts.mjs";
import { captureGitSnapshot } from "./git-state.mjs";
import { runVerification } from "./verify.mjs";
import {
  appendBoardPost,
  buildChildEnv,
  readJsonSafe,
  mutateWorkerMeta,
  validateVerifyTimeout,
  workerDir,
  writeJsonAtomic,
} from "./swarm-core.mjs";

const DEFAULT_MAX_RETRIES = 3;
const MAX_RETRIES_CAP = 6;
const RESUME_CONTINUATION_PROMPT =
  "[System Auto-Retry] Your previous Codex turn was interrupted mid-execution by a transient upstream error. Continue seamlessly from where you left off and finish the original assignment. Verify current workspace state before acting and do not repeat already-completed edits.";

const QUOTA_ERROR_PATTERNS = [
  /hit your usage limit/i,
  /usage limit/i,
  /rate[\s_-]*limit/i,
  /too many requests/i,
  /\b429\b/,
  /insufficient_quota|quota exceeded|purchase more credits|out of credits/i,
];

const UPSTREAM_TRANSIENT_PATTERNS = [
  /stream disconnected before completion/i,
  /\b50[0234]\b|bad gateway|service unavailable|gateway timeout|timed? out|request timeout/i,
  /routing fail(?:ed|ure)|route (?:failed|unavailable)|no available (?:routes?|providers?|accounts?)|failed to route/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|unexpected eof/i,
];

const RESUME_INVALID_PATTERNS = [
  /thread.*not found/i,
  /session.*not found/i,
  /no rollout found/i,
  /invalid.*thread/i,
  /previous_response_id/i,
];

function nowIso() {
  return new Date().toISOString();
}

function getMaxTransientRetries() {
  const raw = process.env.CODEX_SWARM_MAX_RETRIES;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return Math.min(parsed, MAX_RETRIES_CAP);
    }
  }
  return DEFAULT_MAX_RETRIES;
}

function computeRetryDelayMs(retryIndex) {
  const envBase = Number.parseInt(process.env.CODEX_SWARM_RETRY_BASE_MS || "", 10);
  if (Number.isInteger(envBase) && envBase >= 0) {
    return envBase * retryIndex;
  }
  const capMs = [3000, 8000, 18000, 36000, 72000, 144000][retryIndex - 1];
  return 1000 + Math.floor(Math.random() * Math.max(1, capMs - 1000));
}

function classifyTransientFailure(errors, stderrTail, { usedAutoResume = false, terminalError } = {}) {
  // Do not match historical reconnect warnings against a later permanent failure.
  const last = errors?.at(-1) || "";
  const stderr = stderrTail?.trim().split(/\r?\n/).at(-1);
  const reason = String(terminalError || (/reconnecting/i.test(last) && stderr) || last || stderr || "").trim();
  let kind = null;
  if (RESUME_INVALID_PATTERNS.some((re) => re.test(reason))) {
    if (usedAutoResume) kind = "resume_fallback";
  } else if (/invalid (?:cli|argument|parameter|request)|unknown (?:flag|option)|permission denied|unauthorized/i.test(reason)) {
    kind = null;
  } else if (QUOTA_ERROR_PATTERNS.some((re) => re.test(reason))) {
    kind = "quota";
  } else if (UPSTREAM_TRANSIENT_PATTERNS.some((re) => re.test(reason))) {
    kind = "upstream_transient";
  }
  return { retryable: Boolean(kind), kind, reason: reason.slice(0, 240) };
}

function buildCodexArgs(spec) {
  const args = [];
  if (spec.action === "resume") {
    args.push("exec", "resume", "--json", "-o", spec.lastMessageFile);
    if (spec.model) args.push("-m", spec.model);
    if (spec.reasoningEffort) {
      args.push("-c", `model_reasoning_effort=${spec.reasoningEffort}`);
    }
    if (spec.skipGitRepoCheck) args.push("--skip-git-repo-check");
    args.push(spec.threadId, "-");
    return args;
  }

  if (spec.action === "review") {
    args.push("exec", "review", "--json", "-o", spec.lastMessageFile);
    if (spec.model) args.push("-m", spec.model);
    if (spec.reasoningEffort) {
      args.push("-c", `model_reasoning_effort=${spec.reasoningEffort}`);
    }
    if (spec.worktree) args.push("--worktree");
    if (spec.skipGitRepoCheck) args.push("--skip-git-repo-check");
    const rt = spec.reviewTarget || {};
    if (rt.uncommitted) args.push("--uncommitted");
    else if (rt.base) args.push("--base", rt.base);
    else if (rt.commit) args.push("--commit", rt.commit);
    if (rt.title) args.push("--title", rt.title);
    if (!rt.uncommitted && !rt.base && !rt.commit) {
      args.push("-");
    }
    return args;
  }

  // Default: exec
  args.push("exec", "--json", "-o", spec.lastMessageFile, "-C", spec.cwd);
  if (spec.sandbox) args.push("-s", spec.sandbox);
  if (spec.worktree) args.push("--worktree");
  if (spec.model) args.push("-m", spec.model);
  if (spec.reasoningEffort) {
    args.push("-c", `model_reasoning_effort=${spec.reasoningEffort}`);
  }
  if (spec.profile) args.push("-p", spec.profile);
  if (Array.isArray(spec.addDirs)) {
    for (const d of spec.addDirs) {
      if (d) args.push("--add-dir", d);
    }
  }
  if (spec.skipGitRepoCheck) args.push("--skip-git-repo-check");
  args.push("-");
  return args;
}

function summarize(text, maxLen = 700) {
  const clean = String(text || "").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}...` : clean;
}

function addUsage(total, usage) {
  if (!usage) return total;
  const result = { ...total };
  for (const [key, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) result[key] = (result[key] || 0) + value;
  }
  return result;
}

function logDiagnostic(spec, err) {
  try {
    fs.appendFileSync(spec.stderrFile, `[codex-swarm] ${summarize(err?.stack || err, 2048)}\n`);
  } catch {
    process.stderr.write(`${err}\n`);
  }
}

async function wakePipelines(spec) {
  try {
    const pipeline = await import("./pipeline.mjs");
    if (typeof pipeline.tickAllSwarmPipelines === "function") {
      await pipeline.tickAllSwarmPipelines(spec.dataDir, { preferredSwarmId: spec.swarmId });
    } else {
      await pipeline.tickSwarmPipelines(spec.dataDir, spec.swarmId);
    }
  } catch (err) {
    logDiagnostic(spec, err);
  }
}

function consumeEvent(line, result, progress, update) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (!ev?.type) return;
  progress.lastEventAt = nowIso();
  let error;
  if (ev.type === "thread.started" && ev.thread_id) {
    result.threadId = ev.thread_id;
    update({ threadId: ev.thread_id });
  } else if (ev.type === "turn.completed" || ev.type === "turn.failed") {
    if (ev.usage) result.usage = ev.usage;
    if (ev.type === "turn.failed") {
      result.terminalFailed = true;
      error = ev.error?.message || (typeof ev.error === "string" ? ev.error : ev.message);
      result.terminalError = error;
    } else {
      result.completed = true;
      progress.lastProgressAt = progress.lastEventAt;
    }
  } else if (ev.type === "error") {
    error = ev.message || ev.error?.message;
  } else if (ev.type === "item.started" || ev.type === "item.completed") {
    const item = ev.item;
    if (!item) return;
    if (item.type === "error") {
      error = item.message;
    } else {
      progress.lastProgressAt = progress.lastEventAt;
      if (item.type === "agent_message") {
        result.hasPhase ||= Object.hasOwn(item, "phase");
        if (item.phase === "final_answer") {
          result.sawFinalAnswer = true;
          result.finalAnswer = ev.type === "item.completed" && typeof item.text === "string" ? item.text : "";
        }
      }
      if (ev.type !== "item.completed") return;
      if (item.type === "agent_message" && typeof item.text === "string") {
        result.lastMessage = item.text;
        result.progressItems++;
      } else if (["command_execution", "file_change"].includes(item.type)) {
        result.progressItems++;
      }
    }
  }
  if (typeof error === "string" && error.trim() && !error.includes("is ignoring") && error !== result.errors.at(-1)) {
    result.errors.push(error.trim());
    if (result.errors.length > 16) result.errors.shift();
  }
}

function readFinalMessage(spec, result) {
  const output = fs.existsSync(spec.lastMessageFile) ? fs.readFileSync(spec.lastMessageFile, "utf8") : null;
  if (result.sawFinalAnswer) {
    if (!result.finalAnswer.trim()) result.deliveryError = "Empty final answer";
    else if (output !== null && output.trim() !== result.finalAnswer.trim()) {
      result.deliveryError = "Final answer conflicts with -o output file";
    }
    // Trim only for comparison. The immutable report preserves the event's exact bytes.
    return result.deliveryError ? "" : result.finalAnswer;
  }
  if (result.hasPhase) return "";
  // Legacy CLI versions may provide only -o, or a phase-less completed message.
  if (output?.trim() && (result.completed || output.trim() !== result.lastMessage.trim())) return output;
  return result.completed && result.lastMessage.trim() ? result.lastMessage : "";
}

async function runAttempt(spec, prompt, attempt, runtime) {
  const { update, progress } = runtime;
  const args = buildCodexArgs(spec);
  const usesStdin = args.at(-1) === "-";
  const result = {
    threadId: spec.threadId || null, progressItems: 0, errors: [], stderrTail: "", usage: null,
    terminalFailed: false, completed: false, hasPhase: false, sawFinalAnswer: false, finalAnswer: "", lastMessage: "",
  };
  let child;
  // Claim ownership and start the child in one worker transaction. Cancellation
  // can see either no child or the exact PID of this attempt, never a stale PID.
  try {
    update(() => {
      fs.rmSync(spec.lastMessageFile, { force: true });
      child = spawn(spec.codexBin, args, {
        cwd: spec.cwd, env: buildChildEnv(), stdio: [usesStdin ? "pipe" : "ignore", "pipe", "pipe"],
      });
      runtime.child = child;
      return {
        status: "running", runnerPid: process.pid, codexPid: child.pid || null, heartbeatAt: nowIso(),
        retryCount: attempt, attemptsStarted: attempt + 1, retrying: false, nextRetryAt: null,
      };
    });
  } catch (err) {
    if (child) {
      child.on("error", () => {});
      child.stdin?.on("error", () => {});
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill();
      await closed;
      runtime.child = null;
    }
    throw err;
  }
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let ioError = null;
  const failIO = (err) => {
    ioError ||= err;
    child.kill();
  };
  const closed = new Promise((resolve) => {
    child.on("error", (err) => { result.spawnErr = err; });
    child.once("close", (code, signal) => {
      result.exitCode = code ?? -1;
      result.signal = signal;
      resolve();
    });
  });
  child.stdout.on("error", failIO);
  child.stderr.on("error", failIO);
  // This detached runner owns only one child. Synchronous bounded chunk writes
  // apply backpressure directly and surface filesystem failures before commit.
  child.stdout.on("data", (chunk) => {
    if (ioError) return;
    try {
      fs.appendFileSync(spec.eventsFile, chunk);
      runtime.needsNewline = chunk.at(-1) !== 10;
      const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) consumeEvent(line, result, progress, update);
    } catch (err) { failIO(err); }
  });
  child.stderr.on("data", (chunk) => {
    if (ioError) return;
    try {
      fs.appendFileSync(spec.stderrFile, chunk);
      result.stderrTail = (result.stderrTail + chunk.toString("utf8")).slice(-4096);
    } catch (err) { failIO(err); }
  });
  if (child.stdin) {
    child.stdin.on("error", (err) => {
      if (err.code === "EPIPE") logDiagnostic(spec, err);
      else failIO(err);
    });
    child.stdin.end(prompt);
  }
  await closed;
  runtime.child = null;
  if (ioError) throw ioError;
  pending += decoder.end();
  if (pending.trim()) consumeEvent(pending, result, progress, update);
  result.finalMessage = readFinalMessage(spec, result);
  result.ok = result.exitCode === 0 && !result.terminalFailed && !runtime.terminatingSignal &&
    !result.spawnErr && !result.signal && Boolean(result.finalMessage);
  return result;
}

function sleepUntilRetry(ms, signal) {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function executeTurn(spec, runtime) {
  const { update, progress, signal, stats } = runtime;
  const original = fs.readFileSync(spec.promptPath, "utf8");
  let attemptSpec = spec;
  let prompt = original;
  let hadProgress = false;
  for (let attempt = 0; ; attempt++) {
    const res = await runAttempt(attemptSpec, prompt, attempt, runtime);
    stats.usage = addUsage(stats.usage, res.usage);
    stats.usageComplete &&= Boolean(res.usage && Object.values(res.usage).some(Number.isFinite));
    stats.retryCount = attempt;
    stats.threadId = res.threadId || stats.threadId;
    hadProgress ||= res.progressItems > 0;
    update({ ...stats, ...progress, codexPid: null, heartbeatAt: nowIso() });
    if (res.ok || res.deliveryError || res.spawnErr || res.signal || signal.aborted || attempt >= stats.retryMax) return res;
    const classification = classifyTransientFailure(res.errors, res.stderrTail, {
      terminalError: res.terminalError, usedAutoResume: spec.action === "exec" && attemptSpec.action === "resume",
    });
    if (!classification.retryable) return res;
    // Only this attempt's progress justifies an automatic resume. Preserve
    // explicit follow-up context even when an automatic resume would fall back.
    const resume = spec.action === "resume" || (spec.action === "exec" && res.threadId && res.progressItems > 0 &&
      classification.kind !== "resume_fallback");
    const strategy = spec.action === "review" ? "review" : resume ? "resume" : "fresh_exec";
    attemptSpec = resume ? { ...spec, action: "resume", threadId: stats.threadId } : spec;
    prompt = resume && hadProgress ? RESUME_CONTINUATION_PROMPT : original;
    if (strategy === "fresh_exec" && hadProgress) {
      prompt = `${RESUME_CONTINUATION_PROMPT}\n\n${original}`;
    }
    const delayMs = computeRetryDelayMs(attempt + 1);
    const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    const record = {
      attempt: attempt + 1, maxRetries: stats.retryMax, kind: classification.kind, reason: classification.reason,
      strategy, delayMs, timestamp: nowIso(), nextRetryAt, progressItems: res.progressItems, attemptModel: spec.model || null,
    };
    stats.retryHistory.push(record);
    update({
      retrying: true, retryKind: record.kind, retryStrategy: strategy, lastRetryReason: record.reason,
      retryHistory: stats.retryHistory, nextRetryAt, heartbeatAt: nowIso(),
    });
    const prefix = runtime.needsNewline ? "\n" : "";
    fs.appendFileSync(spec.eventsFile, `${prefix}${JSON.stringify({ type: "swarm.retry", ...record })}\n`);
    runtime.needsNewline = false;
    logDiagnostic(spec, `Auto-retry ${record.attempt}/${record.maxRetries} (${record.kind}) in ${delayMs}ms via ${strategy}: ${record.reason}`);
    await sleepUntilRetry(delayMs, signal);
    if (signal.aborted) return res;
  }
}

function captureWorkspace(spec, workspace, dir) {
  if (workspace.provider === "codex") return null;
  try {
    const git = captureGitSnapshot(spec.cwd, {
      requestedCwd: spec.requestedCwd || spec.cwd, provider: workspace.provider,
      resolution: workspace.resolution || "verified", baseCommit: workspace.baseCommit || null,
    });
    writeJsonAtomic(spec.gitFile || path.join(dir, `turn-${spec.turn}.git.json`), git);
    return git.isGit ? { branch: git.branch, dirty: git.dirty, counts: git.counts, actualCwd: git.actualCwd } : null;
  } catch (err) {
    logDiagnostic(spec, err);
    return null;
  }
}

function commitTurn(spec, runtime, { result, verify, git, failure }) {
  const { dataDir, swarmId, name, turn, reservationId, dispatchId } = spec;
  const { stats, progress, terminatingSignal, dir } = runtime;
  return mutateWorkerMeta(dataDir, swarmId, name, spec, (current) => {
    // The lock checks turn and reservation. Only the runner that claimed this
    // turn may finish it, including after cancellation has frozen progress.
    if (current.runnerPid !== process.pid || !["starting", "running", "cancelling"].includes(current.status)) return null;
    const cancelled = current.status === "cancelling" || current.cancelRequested || Boolean(terminatingSignal);
    const exitCode = result?.exitCode ?? -1;
    const exitSignal = terminatingSignal || result?.signal || null;
    let ok = Boolean(result?.ok && !failure && !cancelled);
    let error = cancelled ? "Worker cancelled." : failure?.message || result?.deliveryError || result?.spawnErr?.message ||
      result?.terminalError || result?.errors?.at(-1) || result?.stderrTail?.trim() ||
      (exitCode === 0 ? "Codex did not deliver a valid final answer." : `Codex exited with code ${exitCode}`);
    let summary = summarize(ok ? result.finalMessage : error);
    const resultPath = path.join(dir, `turn-${turn}.result.json`);
    const existingReceipt = readJsonSafe(resultPath);
    const matchingReceipt =
      existingReceipt &&
      existingReceipt.turn === turn &&
      (existingReceipt.reservationId || null) === (reservationId || null) &&
      (existingReceipt.dispatchId || null) === (dispatchId || null) &&
      (!cancelled || existingReceipt.outcome === "killed")
        ? existingReceipt
        : null;

    let receipt = matchingReceipt;
    if (!receipt) {
      let handoff = null;
      if (!cancelled) {
        try {
          // Verification may have changed -o since the attempt ended. Publish only
          // the bytes validated in memory and check the resulting object digest.
          const bytes = Buffer.from(ok ? result.finalMessage : `${error}\n`, "utf8");
          fs.writeFileSync(spec.lastMessageFile, bytes);
          handoff = publishWorkerReport({
            dataDir, swarmId, workerName: name, turn, lastMessageFile: spec.lastMessageFile,
            outcome: ok ? "succeeded" : "failed", summary,
            summaryTruncated: (ok ? result.finalMessage : error).length > 700, inputs: spec.attachments || [], git,
          });
          if (!handoff?.artifactId || handoff.bytes !== bytes.length || handoff.sha256 !== sha256Buffer(bytes)) {
            throw new Error("Worker handoff does not match validated delivery");
          }
        } catch (err) {
          ok = false;
          handoff = null;
          error = `Failed to publish worker handoff: ${err.message}`;
          summary = summarize(error);
          logDiagnostic(spec, err);
        }
      }
      const finishedAt = nowIso();
      const verifyStatus = verify?.status || (current.verifyStatus === "running" ? (cancelled ? "cancelled" : "spawn_error") : null);
      const verifyExitCode = verify?.exitCode ?? null;
      receipt = {
        schemaVersion: 1, turn, dispatchId: dispatchId || null, reservationId: reservationId || null,
        outcome: cancelled ? "killed" : ok ? "succeeded" : "failed", reportArtifactId: handoff?.artifactId || null,
        reportSha256: handoff?.sha256 || null, verifyStatus, verifyExitCode, finishedAt,
      };
      writeJsonAtomic(resultPath, receipt);
    }
    const finalCancelled = receipt.outcome === "killed";
    const finalOk = receipt.outcome === "succeeded";
    return {
      ...stats, ...progress, heartbeatAt: receipt.finishedAt, finishedAt: receipt.finishedAt,
      threadId: stats.threadId || current.threadId || null,
      retryCount: current.retryCount ?? stats.retryCount,
      status: finalCancelled ? "killed" : finalOk ? "waiting" : "failed", retrying: false, nextRetryAt: null,
      exitCode, exitSignal, verifyStatus: receipt.verifyStatus, verifyExitCode: receipt.verifyExitCode,
      lastSummary: summary, error: finalOk ? null : summarize(error, 4096),
      reportArtifactId: receipt.reportArtifactId, reportSha256: receipt.reportSha256,
    };
  });
}

async function commitTurnWithRetry(spec, runtime, payload) {
  const delays = [60, 180, 400];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return commitTurn(spec, runtime, payload);
    } catch (err) {
      logDiagnostic(spec, err);
      if (attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

function postCompletion(spec, meta) {
  const { dataDir, swarmId, name, turn } = spec;
  const ok = meta.status === "waiting";
  const handoff = readJsonSafe(spec.handoffFile || path.join(workerDir(dataDir, swarmId, name), `turn-${turn}.handoff.json`));
  const retryTag = meta.retryCount ? ` after ${meta.retryCount} auto-retr${meta.retryCount === 1 ? "y" : "ies"}` : "";
  const post = appendBoardPost(dataDir, swarmId, {
    from: name, to: "coordinator", kind: !ok ? "error" : spec.gatedCandidate === true ? "candidate" : "report", turn,
    eventId: `${name}:t${turn}:${spec.reservationId || "legacy"}:done`,
    body: `[Turn ${turn} ${ok ? `done${retryTag}` : `failed (exit=${meta.exitCode}${retryTag})`}] ${meta.lastSummary}`,
    handoff: handoff && meta.reportArtifactId ? {
      artifactId: handoff.artifactId, path: handoff.objectAbsPath || spec.lastMessageFile,
      bytes: handoff.bytes, sha256: handoff.sha256, truncated: handoff.summaryTruncated,
    } : null,
  });
  mutateWorkerMeta(dataDir, swarmId, name, spec, (current) =>
    current.status === meta.status ? { lastBoardSeqSeen: post.seq } : null);
}

function ownsTurn(current) {
  return ["starting", "running"].includes(current.status) && (!current.runnerPid || current.runnerPid === process.pid);
}

async function main() {
  const spec = readJsonSafe(process.argv[2]);
  if (!spec) throw new Error("Worker spec missing or unreadable");
  const { dataDir, swarmId, name, turn, reservationId, pipelineRef } = spec;
  const controller = new AbortController();
  const runtime = {
    dir: workerDir(dataDir, swarmId, name), signal: controller.signal, progress: {},
    child: null, terminatingSignal: null, needsNewline: false,
    stats: { retryCount: 0, retryMax: getMaxTransientRetries(), retryHistory: [],
      usage: null, usageComplete: true, threadId: spec.threadId || null },
  };
  const stop = (signal) => {
    runtime.terminatingSignal ||= signal;
    controller.abort();
    runtime.child?.kill(signal);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  runtime.update = (patch) => {
    const change = mutateWorkerMeta(dataDir, swarmId, name, spec, (current) => {
      if (!ownsTurn(current) || current.cancelRequested || controller.signal.aborted) return null;
      return typeof patch === "function" ? patch(current) : patch;
    });
    if (!change.applied) throw new Error("Worker cancelled or reservation superseded");
    return change.current;
  };
  const claimed = mutateWorkerMeta(dataDir, swarmId, name, spec, (current) => {
    if (!ownsTurn(current) || current.cancelRequested) return null;
    return { status: "running", runnerPid: process.pid, retryMax: runtime.stats.retryMax, heartbeatAt: nowIso() };
  });
  if (!claimed.applied) return;
  const workspace = { provider: spec.worktree ? "codex" : "shared", ...(spec.workspace || claimed.current.workspace) };
  const heartbeat = setInterval(() => {
    try {
      runtime.update({ ...runtime.progress, heartbeatAt: nowIso() });
    } catch (err) {
      if (err.code === "LOCK_TIMEOUT") return;
      stop("SIGTERM");
    }
  }, 5000);
  heartbeat.unref();
  let result, verify, git, failure;
  try {
    const timeoutSec = validateVerifyTimeout(spec.verifyTimeoutSec ?? 300);
    fs.writeFileSync(spec.eventsFile, "");
    fs.writeFileSync(spec.stderrFile, "");
    result = await executeTurn(spec, runtime);
    if (result.spawnErr) logDiagnostic(spec, result.spawnErr);
    if (result.ok && Array.isArray(spec.verifyCmd) && spec.verifyCmd.length > 0) {
      if (workspace.provider !== "codex") {
        runtime.update({ verifyStatus: "running", heartbeatAt: nowIso() });
        verify = await runVerification({
          dataDir, swarmId, workerName: name, turn, reservationId, pipelineRef, argv: spec.verifyCmd,
          cwd: workspace.actualCwd || spec.cwd, timeoutSec, signal: controller.signal,
        });
      } else {
        verify = { status: "spawn_error", exitCode: null };
        logDiagnostic(spec, "Cannot verify a CLI-managed checkout with unknown working directory.");
      }
    }
    if (!controller.signal.aborted) git = captureWorkspace(spec, workspace, runtime.dir);
  } catch (err) {
    failure = err;
    if (!result) runtime.stats.usageComplete = false;
    if (!controller.signal.aborted) logDiagnostic(spec, err);
  } finally {
    clearInterval(heartbeat);
  }
  try {
    const committed = await commitTurnWithRetry(spec, runtime, { result, verify, git, failure });
    if (!committed.applied) return;
    const meta = committed.current;
    process.exitCode = meta.status === "failed" ? 1 : 0;
    if (meta.status !== "killed") {
      try { postCompletion(spec, meta); } catch (err) { logDiagnostic(spec, err); }
    }
  } finally {
    await wakePipelines(spec);
  }
}

main().catch((err) => {
  const spec = readJsonSafe(process.argv[2]);
  if (spec?.stderrFile) logDiagnostic(spec, err);
  else process.stderr.write(`worker-runner fatal: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
