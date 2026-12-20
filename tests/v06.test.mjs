import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AppServerClient,
  buildPureExecArgs,
  classifyTurnError,
  PURE_CODEX_FLAGS,
} from "../server/app-server.mjs";
import { BoardStore, parseMentions } from "../server/board.mjs";
import { buildDashboardState, executeTool, TOOLS } from "../server/mcp-server.mjs";
import { getMaxConcurrentConfig, listQuotaTiers, MAX_CONCURRENT_LIMIT, setMaxConcurrent, setQuotaTier } from "../server/quota-tiers.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { CrossProcessSlotPool } from "../server/slot-lock.mjs";
import { compactHistoricalLogs, summarizeTelemetry } from "../server/telemetry.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");
const MCP_SERVER = path.resolve(import.meta.dirname, "..", "server", "mcp-server.mjs");
const DASHBOARD_HTML = path.resolve(import.meta.dirname, "..", "ui", "dist", "dashboard.html");

function makeTempDir(t, prefix = "codex-swarm-v06-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  const run = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  run(["add", "README.md"]);
  run(["commit", "-m", "init"]);
}

function makeMockPureCodex(dir, body) {
  const bin = path.join(dir, "mock-pure-codex.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
const emit = (ev) => console.log(JSON.stringify(ev));
${body}
`,
    { mode: 0o755 }
  );
  return bin;
}

function createRuntime(t, dataDir, opts = {}) {
  const appServer = new AppServerClient({ codexBin: opts.codexBin || MOCK_APP_SERVER });
  const rt = new SwarmRuntime(dataDir, { appServer, ...opts });
  t.after(async () => { await rt.close(); });
  return rt;
}

test("1. quota tiers default to medium, custom concurrency cap 1..64 & Plan A tier reset", (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  for (const tier of listQuotaTiers()) {
    assert.equal(tier.defaultReasoningEffort, "medium", `tier ${tier.id} must default to medium`);
  }
  assert.equal(MAX_CONCURRENT_LIMIT, 64);

  const custom = setMaxConcurrent(dataDir, 48);
  assert.equal(custom.maxConcurrent, 48);
  assert.equal(custom.source, "settings");
  assert.throws(() => setMaxConcurrent(dataDir, 65), /between 1 and 64/);
  assert.throws(() => setMaxConcurrent(dataDir, 0), /between 1 and 64/);

  // Plan A: explicitly selecting a quota tier resets custom cap to that tier's default.
  setQuotaTier(dataDir, "plus");
  const afterTier = getMaxConcurrentConfig(dataDir);
  assert.equal(afterTier.maxConcurrent, 4);
  assert.equal(afterTier.source, "tier");
});

test("2. classifyTurnError enforces hard_quota zero-retry fail-fast vs transient retries", () => {
  assert.deepEqual(
    classifyTurnError({ message: "You've hit your usage limit", codexErrorInfo: "usageLimitExceeded" }).retryable,
    false
  );
  assert.equal(
    classifyTurnError({ message: "usage cap reached", codexErrorInfo: "rateLimitExceeded" }).kind,
    "hard_quota"
  );
  assert.equal(
    classifyTurnError({ message: "insufficient_quota" }).retryable,
    false
  );
  // Transient errors remain retryable.
  assert.equal(
    classifyTurnError({ message: "429 too many requests", codexErrorInfo: "rateLimitExceeded" }).retryable,
    true
  );
  assert.equal(
    classifyTurnError({ message: "502", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }).retryable,
    true
  );
  assert.equal(
    classifyTurnError({ message: "workspace routing discovery failed" }).retryable,
    true
  );
});

test("3. board strict contextId binding, explicit_missing, and channels/mentions routing", (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir);
  const board = new BoardStore(dataDir);

  const s1 = board.createOrRenameSwarm({ title: "Chat A", cwd: workDir, contextId: "conv-A", newSwarm: true });
  const s2 = board.createOrRenameSwarm({ title: "Chat B", cwd: workDir, contextId: "conv-B", newSwarm: true });

  // Strict context binding isolates parallel conversations.
  assert.equal(board.selectSwarm({ contextId: "conv-A" }).session.swarmId, s1.swarmId);
  assert.equal(board.selectSwarm({ contextId: "conv-B" }).session.swarmId, s2.swarmId);

  const unbound = board.selectSwarm({ contextId: "conv-C" });
  assert.equal(unbound.session, null);
  assert.equal(unbound.selectionSource, "context_unbound");

  const missing = board.selectSwarm({ swarmId: "sw-nonexistent" });
  assert.equal(missing.session, null);
  assert.equal(missing.selectionSource, "explicit_missing");
  assert.equal(missing.selectionError, "SWARM_NOT_FOUND");

  const emptyExplicit = board.selectSwarm({ swarmId: "" });
  assert.equal(emptyExplicit.selectionError, "SWARM_NOT_FOUND");

  const parsed = parseMentions("@alice @#backend check #4 and @all");
  assert.equal(parsed.all, true);
  assert.deepEqual(parsed.members, ["alice"]);
  assert.deepEqual(parsed.channels, ["backend"]);
  assert.throws(() => parseMentions("@#main"), /Cannot mention @#main/);
});

test("4. Zero-DAG app-server v2: dynamicTools, peer wakeup, turn/steer, fork, model hot-swap, and telemetry", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir);

  const rt = createRuntime(t, dataDir);
  const meta = rt.setTitle({ title: "Zero-DAG Live", cwd: workDir, contextId: "ctx-1" });
  assert.equal(meta.defaultEffort, "medium");

  // Spawn @a (delayed dynamicTool handoff to @b) then @b (starts after @a's brief seq so mock directives don't leak).
  rt.addWorkers(meta.swarmId, "coordinator", {
    name: "a",
    brief: `[[DELAY:150]] [[TOOL:post_message:{"text":"@b please check"}]] [[REPLY:a-done]]`,
  });
  rt.addWorkers(meta.swarmId, "coordinator", {
    name: "b",
    brief: "[[REPLY:@coordinator [done] B initial]]",
  });
  const initWoken = await rt.waitForBoard(meta.swarmId, { since: 0, timeoutSec: 10 });
  assert.equal(initWoken.timedOut, false);
  const woken = await rt.waitForBoard(meta.swarmId, { since: initWoken.head, timeoutSec: 10 });
  assert.equal(woken.timedOut, false);
  assert.ok(woken.messages.some((m) => m.agent === "b" && m.text.includes("OK model=")));

  // Test turn/steer on an actively working worker.
  const steerBefore = rt.board.resolveSwarm(meta.swarmId).head;
  rt.addWorkers(meta.swarmId, "coordinator", {
    name: "steeree",
    brief: "[[DELAY:300]] [[REPLY:@coordinator base]]",
  });
  await new Promise((r) => setTimeout(r, 80));
  const steerRes = rt.postMessage(meta.swarmId, { text: "@steeree EXTRA_STEER" });
  assert.ok(steerRes.steered.includes("steeree") || steerRes.woken.includes("steeree") || steerRes.queued.includes("steeree"));
  const steerDone = await rt.waitForBoard(meta.swarmId, { since: steerBefore, timeoutSec: 10 });
  assert.ok(steerDone.messages.some((m) => m.agent === "steeree" && m.text.includes("EXTRA_STEER")));

  // Test warm thread/fork + model/effort hot-swap.
  const forkBefore = rt.board.resolveSwarm(meta.swarmId).head;
  rt.addWorkers(meta.swarmId, "coordinator", {
    name: "forked",
    fork: "b",
    brief: "[[ECHO_HISTORY]]",
  });
  const forkDone = await rt.waitForBoard(meta.swarmId, { since: forkBefore, timeoutSec: 10 });
  assert.ok(forkDone.messages.some((m) => m.agent === "forked" && m.text.includes("HISTORY[")));

  const swapped = rt.switchModel(meta.swarmId, "coordinator", { name: "steeree", model: "gpt-6.3-astra", effort: "high" });
  assert.deepEqual(swapped.updated, ["steeree"]);
  assert.equal(swapped.effort, "high");

  // Verify structured telemetry ledger recorded turns.
  const summary = summarizeTelemetry(dataDir, { days: 7 });
  assert.ok(summary.counts.turns >= 4, `expected >=4 telemetry turns, got ${summary.counts.turns}`);
  assert.equal(summary.outcomes.succeeded, summary.counts.turns);
});

test("5. automatic write isolation (Git auto-worktree + merge_check + integrate + deleteSwarm) and non-Git serialization", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "git-repo");
  fs.mkdirSync(repoDir);
  initGitRepo(repoDir);

  const rt = createRuntime(t, dataDir);
  const meta = rt.setTitle({ title: "Auto Worktree", cwd: repoDir, contextId: "ctx-wt" });

  // Batch of 2 workspace-write workers on a Git repo MUST auto-isolate into managed worktrees.
  const added = rt.addWorkers(meta.swarmId, "coordinator", {
    name: "author",
    tasks: ["slice A [[REPLY:@coordinator [done] A]]", "slice B [[REPLY:@coordinator [done] B]]"],
    sandbox: "workspace-write",
    brief: "Edit your file",
  });
  assert.equal(added.autoWorktree, true);
  assert.equal(added.members.length, 2);
  for (const m of added.members) {
    assert.equal(m.workspace.mode, "worktree");
    assert.equal(m.autoWorktree, true);
    assert.ok(fs.existsSync(m.workspace.worktreeRoot));
  }
  await new Promise((r) => setTimeout(r, 250));

  // Simulate disjoint edits (tracked + untracked) in each worktree and integrate.
  fs.writeFileSync(path.join(added.members[0].workspace.worktreeRoot, "a.txt"), "from A\n");
  fs.writeFileSync(path.join(added.members[1].workspace.worktreeRoot, "b.txt"), "from B\n");

  const mc = rt.runMergeCheck(meta.swarmId);
  assert.equal(mc.status, "clean");
  const dry = rt.runIntegrate(meta.swarmId, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.untrackedFiles.sort(), ["a.txt", "b.txt"]);
  assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false, "dryRun must not write files");

  const applied = rt.runIntegrate(meta.swarmId, { dryRun: false });
  assert.equal(applied.ok, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "a.txt"), "utf8"), "from A\n");
  assert.equal(fs.readFileSync(path.join(repoDir, "b.txt"), "utf8"), "from B\n");

  // deleteSwarm cleans up worktrees and context bindings.
  const wtRoot0 = added.members[0].workspace.worktreeRoot;
  await rt.deleteSwarm(meta.swarmId);
  assert.equal(fs.existsSync(wtRoot0), false);
  assert.equal(rt.board.getContextSwarmId("ctx-wt"), null);

  // Non-Git directory: concurrent writers serialize cleanly instead of crashing.
  const nonGitDir = path.join(dir, "plain-dir");
  fs.mkdirSync(nonGitDir);
  const m2 = rt.setTitle({ title: "Non-Git Writers", cwd: nonGitDir, newSwarm: true });
  const nonGitAdded = rt.addWorkers(m2.swarmId, "coordinator", {
    name: "writer",
    tasks: ["[[DELAY:120]] [[REPLY:@coordinator [done] W1]]", "[[DELAY:120]] [[REPLY:@coordinator [done] W2]]"],
    sandbox: "workspace-write",
    brief: "Write safely",
  });
  assert.equal(nonGitAdded.autoWorktree, false);
  assert.equal(nonGitAdded.members[0].workspace.mode, "inherit");
  assert.ok(nonGitAdded.members[0].workspace.serializeDir);
});

test("6. pure zero-memory mode: exact CLI flags, routing-group guard, one-shot enforcement, telemetry", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);
  const callsLog = path.join(dir, "pure-calls.jsonl");

  const args = buildPureExecArgs({ cwd: workDir, sandbox: "read-only", effort: "medium", lastMessageFile: path.join(dir, "out.md"), skipGitRepoCheck: true });
  assert.deepEqual(args.slice(0, 1 + PURE_CODEX_FLAGS.length), ["exec", ...PURE_CODEX_FLAGS]);

  const mockPure = makeMockPureCodex(dir, `
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ args }) + "\\n");
    emit({ type: "thread.started", thread_id: "pure-thread-001" });
    emit({ type: "turn.started" });
    const text = "PURE_V06_OK";
    if (outFile) fs.writeFileSync(outFile, text);
    emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text, phase: "final_answer" } });
    emit({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 600, output_tokens: 15 } });
  `);

  const rt = createRuntime(t, dataDir, { codexBin: mockPure });
  const meta = rt.setTitle({ title: "Pure Swarm", cwd: workDir, defaultModel: "auto/gpt-6.3-astra", defaultPure: true });
  assert.equal(meta.defaultPure, true);

  // Explicit routing group with pure=true rejected before spawning.
  assert.throws(
    () => rt.addWorkers(meta.swarmId, "coordinator", { name: "bad", brief: "hi", model: "auto/gpt-6.3-astra" }),
    /Routing group model.*cannot be used with pure=true/
  );

  // Inherited routing group defaultModel is stripped to null, exact pure flags passed.
  const added = rt.addWorkers(meta.swarmId, "coordinator", { name: "scout", brief: "Audit cleanly" });
  assert.equal(added.members[0].pure, true);
  assert.equal(added.members[0].model, null);

  const res = await rt.waitForBoard(meta.swarmId, { since: added.briefSeqs[0], timeoutSec: 10 });
  assert.equal(res.timedOut, false);
  assert.ok(res.messages.some((m) => m.agent === "scout" && m.text.includes("PURE_V06_OK")));

  const calls = fs.readFileSync(callsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 1 + PURE_CODEX_FLAGS.length), ["exec", ...PURE_CODEX_FLAGS]);
  assert.ok(!calls[0].args.includes("-m"));

  // Cannot hot-swap, fork, or re-wake pure ephemeral worker.
  assert.throws(() => rt.switchModel(meta.swarmId, "coordinator", { name: "scout", effort: "high" }), /pure zero-memory/);
  assert.throws(() => rt.addWorkers(meta.swarmId, "coordinator", { name: "child", fork: "scout", brief: "hi", pure: false }), /Cannot fork pure/);
  const ping = rt.postMessage(meta.swarmId, { text: "@scout follow up" });
  assert.deepEqual(ping.skippedPure, ["scout"]);

  const summary = summarizeTelemetry(dataDir, { days: 7 });
  assert.equal(summary.adoption.pureTurns, 1);
});

test("7. peer ping-pong circuit breaker, cross-process slot lock, MCP tools & Dashboard HTML integrity", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);

  // Cross-process slot lock enforces cap & cleans dead PIDs.
  setMaxConcurrent(dataDir, 2);
  const pool = new CrossProcessSlotPool(dataDir);
  await pool.acquire("s:w1", null, { swarmId: "s", name: "w1" });
  await pool.acquire("s:w2", null, { swarmId: "s", name: "w2" });
  assert.equal(pool.stats().active, 2);
  let w3Acquired = false;
  const p3 = pool.acquire("s:w3", null, { swarmId: "s", name: "w3" }).then(() => { w3Acquired = true; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(w3Acquired, false);
  pool.release("s:w1");
  await p3;
  assert.equal(w3Acquired, true);
  pool.releaseAllLocal();

  // Peer ping-pong circuit breaker trips after CODEX_SWARM_MAX_PEER_WAKES.
  const prevMaxPeer = process.env.CODEX_SWARM_MAX_PEER_WAKES;
  process.env.CODEX_SWARM_MAX_PEER_WAKES = "2";
  t.after(() => {
    if (prevMaxPeer === undefined) delete process.env.CODEX_SWARM_MAX_PEER_WAKES;
    else process.env.CODEX_SWARM_MAX_PEER_WAKES = prevMaxPeer;
  });

  const rt = createRuntime(t, dataDir);
  const meta = rt.setTitle({ title: "Circuit Test", cwd: workDir, contextId: "ctx-cb" });
  rt.board.addMemberRecord(meta.swarmId, { name: "pinger", sandbox: "read-only" });
  rt.board.addMemberRecord(meta.swarmId, { name: "ponger", sandbox: "read-only" });
  // Simulate 3 peer posts targeting @ponger without coordinator intervention.
  rt.postMessage(meta.swarmId, { agent: "pinger", text: "@ponger msg 1" });
  rt.postMessage(meta.swarmId, { agent: "pinger", text: "@ponger msg 2" });
  const r3 = rt.postMessage(meta.swarmId, { agent: "pinger", text: "@ponger msg 3" });
  assert.deepEqual(r3.circuitBroken, ["ponger"]);
  const posts = rt.board.resolveSwarm(meta.swarmId).posts;
  assert.ok(posts.some((p) => p.agent === "monitor" && /circuit breaker tripped/.test(p.text)));

  // MCP tool schema sizes stay compact (< 4KB each) and include all fused actions.
  for (const tool of TOOLS) {
    const bytes = Buffer.byteLength(JSON.stringify(tool), "utf8");
    assert.ok(bytes < 4096, `MCP tool "${tool.name}" schema too large (${bytes}B)`);
  }
  const dash = buildDashboardState(rt, { contextId: "ctx-cb" });
  assert.equal(dash.selectionSource, "context");
  assert.equal(dash.maxConcurrent, 2);
  assert.equal(dash.currentSwarm.meta.swarmId, meta.swarmId);

  // Built dashboard HTML integrity check.
  const html = fs.readFileSync(DASHBOARD_HTML, "utf8");
  assert.equal((html.match(/<!doctype html>/gi) || []).length, 1);
  assert.ok(!/<form\b/i.test(html));
  assert.ok(html.includes("btn-cap-inc") && html.includes("btn-follow") && html.includes("data-effort-swap"));

  // Telemetry compact_logs handles transcripts/*.jsonl cleanly.
  const tFile = rt.board.transcriptFilePath(meta.swarmId, "ponger");
  fs.mkdirSync(path.dirname(tFile), { recursive: true });
  fs.writeFileSync(tFile, `${JSON.stringify({ type: "agentMessage", text: "x".repeat(4000) })}\n`);
  const compacted = compactHistoricalLogs(dataDir, { minBytes: 1024 });
  assert.equal(compacted.compressed, 1);
  assert.ok(fs.existsSync(`${tFile}.gz`));
  const readBack = rt.board.readTranscript(meta.swarmId, "ponger", 10);
  assert.equal(readBack.length, 1);

  // CLI set_concurrency and telemetry work end-to-end.
  const cliSet = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", dataDir, "--cli", "set_concurrency", "16"], { encoding: "utf8" });
  assert.equal(cliSet.status, 0, cliSet.stderr);
  assert.match(cliSet.stdout, /custom cap 16/);
  const cliTel = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", dataDir, "--cli", "telemetry", '{"days":7}'], { encoding: "utf8" });
  assert.equal(cliTel.status, 0, cliTel.stderr);
  assert.match(cliTel.stdout, /Codex Swarm Telemetry Summary/);

  // Explicit app write tools require swarmId.
  await assert.rejects(() => executeTool(rt, "app_post_message", { text: "hi" }), /swarmId is required/);
});
