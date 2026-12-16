import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createSwarm, findActiveWriterConflict, getDashboardState, getDataDir, getGitCheckoutIdentity,
  killWorker, parseWorkerEvents, pauseWorker, readBoard, reconcileWorker, resolveExecutionOptions,
  selectBoardPostsForWorker, sendToWorker, spawnWorkers, swarmDir, workerDir, writeJsonAtomic,
} from "../server/swarm-core.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-core-"));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  const data = getDataDir(path.join(root, "data"));
  const { swarmId } = createSwarm(data, { cwd, contextId: "first" });
  const bin = path.join(root, "fake-codex.mjs");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from 'node:fs';
fs.readFileSync(0);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread' }));
if (fs.existsSync('hold')) await new Promise(resolve => setTimeout(resolve, 10000));
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'finished');
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } }));
`, { mode: 0o755 });
  const old = process.env.CODEX_BIN;
  process.env.CODEX_BIN = bin;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  function seed(name, fields = {}) {
    const dir = workerDir(data, swarmId, name);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, "meta.json"), { swarmId, name, cwd, turnCount: 1, threadId: "thread",
      sandbox: "workspace-write", status: "running", runnerPid: process.pid, ...fields });
    return dir;
  }
  async function finish(worker) {
    for (let i = 0; i < 300; i++) {
      const w = reconcileWorker(data, worker.swarmId, worker.name);
      if (w.status === "waiting") return w;
      assert.ok(["running", "starting"].includes(w.status), w.error || w.status);
      await delay(30);
    }
    assert.fail(`Timed out waiting for ${worker.name}`);
  }
  const opts = { swarmId, name: "author", brief: "run", sandbox: "workspace-write" };
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  return { data, root, cwd, swarmId, seed, finish, opts, git };
}

test("medium defaults preserve worker, previous and swarm choices", t => {
  const { data } = fixture(t);
  assert.equal(getDashboardState(data).currentSwarm.meta.defaultReasoningEffort, "medium");
  assert.equal(resolveExecutionOptions().reasoningEffort, "medium");
  for (const reasoningEffort of ["low", "medium", "high", "xhigh", "max", "ultra"]) {
    const swarm = { defaultReasoningEffort: reasoningEffort };
    assert.equal(resolveExecutionOptions({ swarm }).reasoningEffort, reasoningEffort);
    assert.equal(resolveExecutionOptions({ previous: { reasoningEffort } }).reasoningEffort, reasoningEffort);
    assert.equal(resolveExecutionOptions({ explicit: { reasoningEffort } }).reasoningEffort, reasoningEffort);
  }
});

test("cross-swarm Git subdirectories share a checkout, linked worktrees and batch writers are isolated", async t => {
  const { data, cwd, git, seed, opts, finish, swarmId } = fixture(t);
  git("init");
  const sub = path.join(cwd, "sub");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "file"), "tracked");
  git("add", "sub");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "initial");
  seed("author", { cwd: sub, sandbox: "danger-full-access" });
  seed("resume", { status: "waiting", runnerPid: null });
  assert.throws(() => sendToWorker(data, { swarmId, name: "resume", message: "go" }), { code: "WRITER_CHECKOUT_BUSY" });
  const other = createSwarm(data, { cwd });
  const [worker] = spawnWorkers(data, { ...opts, swarmId: other.swarmId }).workers;
  const completed = await finish(worker);
  assert.equal(completed.autoWorktree, true);
  assert.equal(completed.worktreeStrategy, "managed");
  assert.equal(completed.worktreePath, completed.cwd);
  assert.notEqual(completed.cwd, cwd);
  assert.equal(getGitCheckoutIdentity(completed.cwd).commonDir, getGitCheckoutIdentity(sub).commonDir);
  assert.equal(findActiveWriterConflict(data, completed.cwd), null);
  assert.ok(readBoard(data, other.swarmId).some(p => p.kind === "system" && /managed Git worktree/.test(p.body)));
  seed("author", { status: "waiting", runnerPid: null });
  const batch = spawnWorkers(data, { ...opts, n: 2 }).workers;
  await Promise.all(batch.map(finish));
  assert.ok(batch.every(w => w.autoWorktree));
  assert.notEqual(batch[0].worktreePath, batch[1].worktreePath);
});

test("non-Git and unborn checkouts serialize writers across aliases, with read-only and explicit opt-outs", async t => {
  const { data, cwd, root, git, seed, opts, finish, swarmId } = fixture(t);
  const alias = path.join(root, "alias");
  fs.symlinkSync(cwd, alias);
  assert.throws(() => spawnWorkers(data, { ...opts, tasks: ["a", "b"] }), { code: "NON_GIT_WRITER_BUSY" });
  seed("busy", { cwd: root, worktreePath: alias, status: "cancelling" });
  assert.equal(findActiveWriterConflict(data, cwd, { excludeSwarmId: swarmId, excludeWorkerName: "busy" }), null);
  assert.throws(() => spawnWorkers(data, opts), err => err.code === "NON_GIT_WRITER_BUSY" &&
    err.activeWriter.name === "busy" && err.canonicalCwd === fs.realpathSync(cwd));
  seed("resume", { status: "waiting", runnerPid: null });
  assert.throws(() => sendToWorker(data, { swarmId, name: "resume", message: "go" }), { code: "NON_GIT_WRITER_BUSY" });
  const readers = spawnWorkers(data, { ...opts, n: 2, sandbox: "read-only" }).workers;
  await Promise.all(readers.map(finish));
  assert.ok(readers.every(w => !w.worktree));
  await finish(sendToWorker(data, { swarmId, name: readers[0].name, message: "read again" }).worker);
  await finish(spawnWorkers(data, { ...opts, allowSharedCheckout: true }).workers[0]);
  git("init");
  assert.equal(getGitCheckoutIdentity(alias).hasHead, false);
  assert.throws(() => spawnWorkers(data, { ...opts, name: "next" }), { code: "NON_GIT_WRITER_BUSY" });
});

test("dashboard selection is strict, pins context, and reports list and board truncation", t => {
  const { data, cwd, swarmId, seed } = fixture(t);
  seed("live");
  const other = createSwarm(data, { cwd, contextId: "second" });
  const board = path.join(swarmDir(data, other.swarmId), "board.jsonl");
  fs.appendFileSync(board, '{"body":"post"}\n'.repeat(80));
  const state = getDashboardState(data, { contextId: "second", swarmLimit: 1 });
  assert.equal(state.selectionSource, "context");
  assert.equal(state.contextSwarmId, other.swarmId);
  assert.deepEqual(state.swarms.map(s => s.swarmId), [other.swarmId]);
  assert.equal(state.swarmsTruncated, true);
  assert.equal(state.totalBoardPosts, 81);
  assert.equal(state.boardTruncated, true);
  assert.equal(state.currentSwarm.board.length, 80);
  assert.equal(getDashboardState(data, swarmId).selectedSwarmId, swarmId);
  assert.equal(getDashboardState(data, { swarmId, contextId: "second" }).selectionSource, "explicit");
  const missing = getDashboardState(data, { swarmId: "missing", contextId: "second" });
  assert.equal(missing.selectionSource, "explicit_missing");
  assert.equal(missing.selectionError, "SWARM_NOT_FOUND");
  assert.equal(missing.requestedSwarmId, "missing");
  assert.equal(missing.selectedSwarm, null);
  assert.equal(missing.currentSwarm, null);
  assert.equal(missing.fleet.length, 1);
  assert.equal(missing.totalSwarms, 2);
  const unbound = getDashboardState(data, { contextId: "unknown" });
  assert.equal(unbound.selectionSource, "context_unbound");
  assert.equal(unbound.contextSwarmId, null);
  assert.equal(unbound.selectedSwarmId, null);
  assert.equal(getDashboardState(data).selectionSource, "global_active");
  fs.unlinkSync(path.join(data, "active.json"));
  assert.equal(getDashboardState(data).selectionSource, "latest");
  for (let i = 0; i < 60; i++) createSwarm(data, { cwd });
  const capped = getDashboardState(data, { contextId: "second" });
  assert.equal(capped.totalSwarms, 62);
  assert.equal(capped.swarms.length, 60);
  assert.ok(capped.swarms.some(s => s.swarmId === other.swarmId));
});

test("priority delivery clears a hundred peer reports without losing or repeating messages", () => {
  const posts = Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, kind: "report", from: "peer", to: "coordinator", body: "old" }));
  posts.push({ seq: 101, to: "author", kind: "decision" }, { seq: 102, to: "all", kind: "decision" },
    { seq: 103, to: "author", kind: "message" }, { seq: 104, to: "author", kind: "error" });
  const seen = [];
  let page = selectBoardPostsForWorker(posts, "author");
  assert.deepEqual(page.selected.slice(-4).map(p => p.seq), [101, 102, 103, 104]);
  assert.equal(page.lastDeliveredSeq, 6);
  for (let i = 0; i < 12; i++) {
    seen.push(...page.selected.map(p => p.seq));
    if (!page.omittedCount) break;
    page = selectBoardPostsForWorker(posts, "author", { sinceSeq: page.lastDeliveredSeq, deliveredAhead: page.deliveredAhead });
  }
  assert.deepEqual(seen.sort((a, b) => a - b), posts.map(p => p.seq));
});

test("pause signals a verified runner, drains, retains the checkout and resumes the same thread", async t => {
  const { data, swarmId, seed, finish, cwd, opts, git } = fixture(t);
  git("init");
  fs.writeFileSync(path.join(cwd, "hold"), "");
  git("add", "hold");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "initial");
  const [worker] = spawnWorkers(data, { ...opts, name: "pause", worktree: true }).workers;
  let running;
  for (let i = 0; i < 200; i++) {
    running = reconcileWorker(data, swarmId, "pause");
    if (running.threadId && running.codexPid) break;
    await delay(25);
  }
  assert.equal(running.threadId, "thread");
  assert.ok(running.codexPid);
  // The sandbox denies ps. Supply only this fixture's process listings and use real SIGTERM.
  const commands = new Map([
    [String(running.runnerPid), `node worker-runner.mjs ${worker.specFile}`],
    [String(running.codexPid), `node ${process.env.CODEX_BIN} exec -o ${worker.lastMessageFile}`],
  ]);
  const original = childProcess.spawnSync;
  try {
    childProcess.spawnSync = (cmd, args, options) => cmd === "ps" && commands.has(args[1])
      ? { status: 0, stdout: commands.get(args[1]) } : original(cmd, args, options);
    syncBuiltinESMExports();
    pauseWorker(data, swarmId, "pause");
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(worker.cancelFile, "utf8"), '{"mode":"pause"}\n');
  let paused;
  for (let i = 0; i < 120; i++) {
    paused = reconcileWorker(data, swarmId, "pause");
    if (paused.status === "paused") break;
    const row = getDashboardState(data).currentSwarm.workers[0];
    if (row.status !== "paused") assert.equal(row.canResume, false);
    await delay(25);
  }
  assert.ok(!readBoard(data, swarmId).some(p => p.kind === "error"));
  fs.unlinkSync(path.join(worker.cwd, "hold"));
  assert.deepEqual([paused.status, paused.threadId, paused.turnCount, paused.worktreePath], ["paused", "thread", 1, worker.worktreePath]);
  assert.equal(getDashboardState(data).currentSwarm.workers[0].canResume, true);
  const resumed = sendToWorker(data, { swarmId, name: "pause", message: "continue" }).worker;
  assert.equal(resumed.turnCount, 2);
  assert.equal(resumed.threadId, "thread");
  await finish(resumed);
  seed("stop", { status: "starting", runnerPid: null, preparingPid: process.pid });
  killWorker(data, swarmId, "stop");
  const stopped = getDashboardState(data).currentSwarm.workers.find(w => w.name === "stop");
  assert.deepEqual([stopped.status, stopped.canResume], ["killed", false]);
  assert.throws(() => sendToWorker(data, { swarmId, name: "stop", message: "go" }), /cannot be resumed/);
});

test("dashboard sums prior and current turns once and distinguishes partial and pending usage", async t => {
  const { data, swarmId, opts, finish, seed } = fixture(t);
  assert.equal(getDashboardState(data).usageStatus, "pending");
  await finish(spawnWorkers(data, opts).workers[0]);
  for (const turn of [2, 3]) {
    const worker = sendToWorker(data, { swarmId, name: opts.name, message: "continue" }).worker;
    assert.equal(worker.usage, null);
    assert.equal(worker.cumulativeUsage.input_tokens, 10 * (turn - 1));
    await finish(worker);
    const state = getDashboardState(data);
    assert.equal(state.usageStatus, "reported");
    assert.deepEqual(state.cumulativeUsage, { input_tokens: 10 * turn, output_tokens: 3 * turn });
    assert.deepEqual(state.currentSwarm.workers[0].cumulativeUsage, state.cumulativeUsage);
  }
  seed("pending");
  const state = getDashboardState(data);
  assert.deepEqual([state.usageStatus, state.reportedWorkers, state.totalWorkers], ["partial", 1, 2]);
});

test("chronicle is a warning and unrelated errors stay errors", t => {
  const { root } = fixture(t);
  const file = path.join(root, "events.jsonl");
  for (const [message, kind] of [["Under-development features enabled: chronicle", "warning"], ["broken", "error"]]) {
    fs.appendFileSync(file, JSON.stringify({ type: "item.completed", item: { type: "error", message } }) + "\n");
    const parsed = parseWorkerEvents(file);
    assert.equal(parsed.timeline.at(-1).kind, kind);
    assert.equal(parsed.latestActivity.startsWith("Error:"), kind === "error");
  }
});

test("silent command escalates at 900s while verification and retry backoff remain exempt", t => {
  const { root, data, seed } = fixture(t);
  const eventsFile = path.join(root, "events.jsonl");
  fs.writeFileSync(eventsFile, JSON.stringify({ type: "item.started", item: { type: "command_execution", id: "c", command: "sleep" } }) + "\n");
  const fields = { eventsFile, lastProgressAt: new Date(Date.now() - 900000).toISOString() };
  seed("silent", fields);
  seed("verify", { ...fields, verifyStatus: "running" });
  seed("retry", { ...fields, retrying: true });
  seed("short", { eventsFile, lastProgressAt: new Date(Date.now() - 600000).toISOString() });
  const stalls = Object.fromEntries(getDashboardState(data).fleet.map(w => [w.name, w.stall]));
  assert.equal(stalls.silent.level, "critical");
  assert.equal(stalls.silent.reason, "Long-running silent command (>15m, possible hang)");
  assert.deepEqual([stalls.verify.level, stalls.retry.level, stalls.short.level], ["ok", "ok", "warning"]);
});
