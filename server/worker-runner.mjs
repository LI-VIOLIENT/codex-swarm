#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { publishWorkerReport } from "./artifacts.mjs";
import { captureGitSnapshot } from "./git-state.mjs";
import { tickSwarmPipelines } from "./pipeline.mjs";
import {
  appendBoardPost,
  buildChildEnv,
  readJsonSafe,
  withFileLock,
  workerDir,
  writeJsonAtomic,
} from "./swarm-core.mjs";

function nowIso() {
  return new Date().toISOString();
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

function flushStream(stream) {
  return new Promise((resolve) => {
    try {
      stream.end(resolve);
    } catch {
      resolve();
    }
  });
}

async function main() {
  const specPath = process.argv[2];
  if (!specPath || !fs.existsSync(specPath)) {
    process.exit(1);
  }
  const spec = readJsonSafe(specPath);
  if (!spec) process.exit(1);

  const wDir = workerDir(spec.dataDir, spec.swarmId, spec.name);
  const metaPath = path.join(wDir, "meta.json");
  const workerLockPath = path.join(wDir, ".meta.lock");

  // Guard every metadata transition by (turn, reservationId) when present (v0.3) while keeping v0.2 compat
  const updateMeta = (patch) => {
    return withFileLock(workerLockPath, () => {
      const cur = readJsonSafe(metaPath, {});
      if (cur.status === "killed") return cur;
      if (spec.reservationId && cur.reservationId && cur.reservationId !== spec.reservationId) {
        return cur;
      }
      if (spec.turn && cur.turnCount && cur.turnCount !== spec.turn) {
        return cur;
      }
      const next = { ...cur, ...patch };
      delete next.launchDeadlineMs;
      writeJsonAtomic(metaPath, next);
      return next;
    });
  };

  const eventsStream = fs.createWriteStream(spec.eventsFile, { flags: "w" });
  const stderrStream = fs.createWriteStream(spec.stderrFile, { flags: "w" });

  const args = buildCodexArgs(spec);
  const usesStdinPrompt = args[args.length - 1] === "-";

  const child = spawn(spec.codexBin, args, {
    cwd: spec.cwd,
    env: buildChildEnv(),
    stdio: [usesStdinPrompt ? "pipe" : "ignore", "pipe", "pipe"],
  });

  updateMeta({
    status: "running",
    runnerPid: process.pid,
    codexPid: child.pid,
  });

  if (usesStdinPrompt && child.stdin) {
    const promptBody = fs.existsSync(spec.promptPath)
      ? fs.readFileSync(spec.promptPath, "utf8")
      : "";
    child.stdin.write(promptBody);
    child.stdin.end();
  }

  let lineBuf = "";
  const stdoutDecoder = new StringDecoder("utf8");
  let threadId = spec.threadId || null;
  let lastFinalMessage = "";
  let lastAnyMessage = "";
  let usage = null;
  const errors = [];

  const handleEventLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.type === "thread.started" && ev.thread_id) {
        threadId = ev.thread_id;
        updateMeta({ threadId });
      } else if (ev.type === "item.completed" && ev.item) {
        if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
          lastAnyMessage = ev.item.text;
          if (ev.item.phase === "final_answer") {
            lastFinalMessage = ev.item.text;
          }
        } else if (ev.item.type === "error" && typeof ev.item.message === "string") {
          if (!ev.item.message.includes("is ignoring")) {
            errors.push(ev.item.message);
          }
        }
      } else if (ev.type === "turn.completed" && ev.usage) {
        usage = ev.usage;
      } else if (ev.type === "error" && typeof ev.message === "string") {
        errors.push(ev.message);
      }
    } catch {
      // Non-JSON stdout line
    }
  };

  child.stdout.on("data", (chunk) => {
    eventsStream.write(chunk);
    lineBuf += stdoutDecoder.write(chunk);
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() || "";
    for (const l of lines) handleEventLine(l);
  });

  child.stderr.on("data", (chunk) => {
    stderrStream.write(chunk);
  });

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));

  let finalized = false;

  const finalize = async ({ ok, exitCode, signal, spawnErr }) => {
    if (finalized) return;
    finalized = true;

    if (spawnErr) {
      stderrStream.write(`Spawn error: ${spawnErr.message}\n`);
    } else {
      lineBuf += stdoutDecoder.end();
      if (lineBuf.trim()) handleEventLine(lineBuf);
    }
    await Promise.all([flushStream(eventsStream), flushStream(stderrStream)]);

    let finalMessage = "";
    if (!spawnErr && fs.existsSync(spec.lastMessageFile)) {
      finalMessage = fs.readFileSync(spec.lastMessageFile, "utf8").trim();
    }
    if (!spawnErr && !finalMessage && ok) {
      finalMessage = (lastFinalMessage || lastAnyMessage || "").trim();
      if (finalMessage) {
        try {
          fs.writeFileSync(spec.lastMessageFile, finalMessage + "\n", "utf8");
        } catch {
          // ignore
        }
      }
    }

    const fullText = spawnErr
      ? `Failed to spawn ${spec.codexBin}: ${spawnErr.message}`
      : ok
        ? finalMessage || "(completed with empty message)"
        : errors.join("\n") || finalMessage || `Exited with code ${exitCode}${signal ? ` (${signal})` : ""}`;

    const summary = summarize(fullText);
    const summaryTruncated = fullText.length > 700;

    // Check if killed/superseded before publishing
    const curBefore = readJsonSafe(metaPath, {});
    if (
      curBefore.status === "killed" ||
      (spec.reservationId && curBefore.reservationId && curBefore.reservationId !== spec.reservationId)
    ) {
      process.exit(0);
    }

    // 1. Capture Git provenance snapshot (never for cli-managed unknown worktrees unless verified)
    let gitSnap = null;
    try {
      const ws = spec.workspace || curBefore.workspace || {};
      const provider = ws.provider || (spec.worktree ? "codex" : "shared");
      if (provider !== "codex") {
        gitSnap = captureGitSnapshot(spec.cwd, {
          requestedCwd: spec.requestedCwd || spec.cwd,
          provider,
          resolution: ws.resolution || "verified",
          baseCommit: ws.baseCommit || null,
        });
        const gitFile = spec.gitFile || path.join(wDir, `turn-${spec.turn}.git.json`);
        writeJsonAtomic(gitFile, gitSnap);
      }
    } catch {
      // Git snapshot is best-effort
    }

    // 2. Publish immutable lossless report artifact + turn-N.handoff.json BEFORE committing terminal meta
    let handoffManifest = null;
    try {
      handoffManifest = publishWorkerReport({
        dataDir: spec.dataDir,
        swarmId: spec.swarmId,
        workerName: spec.name,
        turn: spec.turn,
        lastMessageFile: spec.lastMessageFile,
        outcome: ok ? "succeeded" : "failed",
        summary,
        summaryTruncated,
        inputs: spec.attachments || [],
        git: gitSnap?.isGit
          ? {
              branch: gitSnap.branch,
              dirty: gitSnap.dirty,
              counts: gitSnap.counts,
              actualCwd: gitSnap.actualCwd,
            }
          : null,
      });
    } catch {
      // Do not fail turn commit if artifact publish hits an unexpected IO error
    }

    // 3. Commit terminal status FIRST (so any woken downstream dispatcher immediately sees the freed budget slot!)
    const updated = updateMeta({
      status: ok ? "waiting" : "failed",
      threadId: threadId || curBefore.threadId || null,
      runnerPid: null,
      codexPid: null,
      finishedAt: nowIso(),
      exitCode,
      usage: usage || curBefore.usage || null,
      lastSummary: summary,
      error: ok ? null : (spawnErr ? fullText : errors.join("; ") || `Codex exited with code ${exitCode}`),
    });

    if (updated.status === "killed") {
      process.exit(0);
    }

    // 4. Publish idempotent board post with lossless report pointer
    const boardPost = appendBoardPost(spec.dataDir, spec.swarmId, {
      from: spec.name,
      to: "coordinator",
      kind: ok ? "report" : "error",
      turn: spec.turn,
      eventId: `${spec.name}:t${spec.turn}:${spec.reservationId || "legacy"}:done`,
      body: `[Turn ${spec.turn} ${ok ? "done" : `failed (exit=${exitCode})`}] ${summary}`,
      handoff: handoffManifest
        ? {
            artifactId: handoffManifest.artifactId,
            path: handoffManifest.objectAbsPath || spec.lastMessageFile,
            bytes: handoffManifest.bytes,
            sha256: handoffManifest.sha256,
            truncated: summaryTruncated,
          }
        : {
            artifactId: `report-${spec.name}-t${spec.turn}`,
            path: spec.lastMessageFile,
            truncated: summaryTruncated,
          },
    });

    updateMeta({ lastBoardSeqSeen: boardPost.seq });

    // 5. Wake any dependent pipeline nodes in this swarm after terminal state is durable!
    try {
      tickSwarmPipelines(spec.dataDir, spec.swarmId);
    } catch {
      // Pipeline tick will also reconcile on next wait/status call
    }

    process.exit(ok ? 0 : 1);
  };

  child.on("error", (err) => {
    void finalize({ ok: false, exitCode: -1, signal: null, spawnErr: err });
  });

  child.on("close", (code, signal) => {
    void finalize({ ok: code === 0, exitCode: code, signal, spawnErr: null });
  });
}

main().catch((err) => {
  process.stderr.write(`worker-runner fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
