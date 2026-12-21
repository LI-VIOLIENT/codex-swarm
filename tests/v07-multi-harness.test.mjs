import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BoardBridge, callBoardBridge } from "../server/board-bridge.mjs";
import { detectHarnesses, normalizeEffortForHarness, normalizeHarness } from "../server/drivers/index.mjs";
import { buildDashboardState, executeTool } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { formatTelemetrySummary, summarizeTelemetry } from "../server/telemetry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_APP_SERVER = path.join(__dirname, "mock-app-server.mjs");
const MOCK_CLAUDE = path.join(__dirname, "mock-claude.mjs");
const MOCK_PI_RPC = path.join(__dirname, "mock-pi-rpc.mjs");
const BRIDGE_MCP = path.resolve(__dirname, "..", "server", "bridge-mcp.mjs");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeExecutableWrapper(dir, name, scriptPath) {
  const wrapper = path.join(dir, name);
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return wrapper;
}

function initGitRepo(dir) {
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  fs.writeFileSync(path.join(dir, "README.md"), "# Multi-Harness Test\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");
}

function makeRuntime(dataDir, binDir) {
  return new SwarmRuntime(dataDir, {
    codexBin: makeExecutableWrapper(binDir, "codex-mock", MOCK_APP_SERVER),
    claudeBin: makeExecutableWrapper(binDir, "claude-mock", MOCK_CLAUDE),
    piBin: makeExecutableWrapper(binDir, "pi-mock", MOCK_PI_RPC),
    ompBin: makeExecutableWrapper(binDir, "omp-mock", MOCK_PI_RPC),
  });
}

async function waitFor(fn, timeoutMs = 10_000, stepMs = 40) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("1. harness normalization, effort mapping, and binary detection", () => {
  assert.equal(normalizeHarness(undefined), "codex");
  assert.equal(normalizeHarness("codex-cli"), "codex");
  assert.equal(normalizeHarness("claude-code"), "claude");
  assert.equal(normalizeHarness("cc"), "claude");
  assert.equal(normalizeHarness("pi-agent"), "pi");
  assert.equal(normalizeHarness("oh-my-pi"), "omp");
  assert.throws(() => normalizeHarness("unknown-agent"), /Invalid harness/);

  assert.equal(normalizeEffortForHarness("claude", "ultra"), "max");
  assert.equal(normalizeEffortForHarness("pi", "ultra"), "max");
  assert.equal(normalizeEffortForHarness("omp", "medium"), "medium");

  const binDir = mkTmp("cs-bin-");
  try {
    const claudeBin = makeExecutableWrapper(binDir, "claude-mock", MOCK_CLAUDE);
    const detected = detectHarnesses({ claudeBin });
    assert.equal(detected.claude.available, true);
    assert.equal(detected.claude.bin, claudeBin);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("2. BoardBridge token auth + bridge-mcp.mjs stdio MCP roundtrip", async () => {
  const seen = [];
  const bridge = new BoardBridge({
    onToolCall: async (req) => {
      seen.push(req);
      return { success: true, text: JSON.stringify({ echoed: req.tool, by: req.workerName, args: req.arguments }) };
    },
  });
  try {
    const sock = await bridge.ensureStarted();
    const tok = bridge.issueToken("sw-1", "claude-a");

    // Unauthorized token rejected
    const bad = await callBoardBridge({ socketPath: sock, token: "deadbeef", tool: "post_message", arguments: { text: "hi" } });
    assert.equal(bad.success, false);
    assert.match(bad.text, /Unauthorized/);

    // Full stdio MCP call through bridge-mcp.mjs
    const child = spawn(process.execPath, [BRIDGE_MCP], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SWARM_BRIDGE_SOCK: sock, SWARM_BRIDGE_TOKEN: tok },
    });
    const responses = new Map();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id != null) responses.set(msg.id, msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "post_message", arguments: { text: "@coordinator hello" } } }) + "\n");
    await waitFor(() => responses.has(3), 5000);
    child.stdin.end();

    const tools = responses.get(2).result.tools.map((t) => t.name);
    assert.deepEqual(tools, ["post_message", "read_board", "swarm"]);
    const callRes = responses.get(3).result;
    assert.equal(callRes.isError, false);
    assert.equal(JSON.parse(callRes.content[0].text).by, "claude-a");
    assert.equal(seen.length, 1);

    // Revoked token rejected
    bridge.revokeWorker("sw-1", "claude-a");
    const revoked = await callBoardBridge({ socketPath: sock, token: tok, tool: "post_message", arguments: { text: "after revoke" } });
    assert.equal(revoked.success, false);
  } finally {
    await bridge.close();
  }
});

test("3. 4-harness relay (Claude -> Pi -> OMP -> Codex -> Coordinator) on one shared board + telemetry", async () => {
  const dataDir = mkTmp("cs-v07-relay-");
  const binDir = mkTmp("cs-v07-bins-");
  const workDir = mkTmp("cs-v07-wd-");
  const rt = makeRuntime(dataDir, binDir);
  try {
    const meta = rt.setTitle({ title: "4-Harness Relay", cwd: workDir, contextId: "ctx-relay" });
    const swarmId = meta.swarmId;

    // Add all 4 harness workers
    rt.addWorkers(swarmId, "coordinator", {
      name: "w-codex",
      harness: "codex",
      brief: "Wait for OMP then finish. [[REPLY:@coordinator [done] full 4-harness relay complete]]",
    });
    rt.addWorkers(swarmId, "coordinator", {
      name: "w-omp",
      harness: "omp",
      brief: "[[POST:@w-codex handoff from omp]] [[REPLY:omp done]]",
    });
    rt.addWorkers(swarmId, "coordinator", {
      name: "w-pi",
      harness: "pi",
      brief: "[[POST:@w-omp handoff from pi]] [[REPLY:pi done]]",
    });
    rt.addWorkers(swarmId, "coordinator", {
      name: "w-claude",
      harness: "claude",
      brief: "[[POST:@w-pi handoff from claude]] [[REPLY:claude done]]",
    });

    await waitFor(() => {
      const s = rt.board.sessions.get(swarmId);
      return ["w-codex", "w-omp", "w-pi", "w-claude"].every((n) => s.members[n].state === "waiting" && s.members[n].turns >= 1)
        && s.posts.some((p) => p.agent === "w-claude" && p.text.includes("handoff from claude"))
        && s.posts.some((p) => p.agent === "w-pi" && p.text.includes("handoff from pi"))
        && s.posts.some((p) => p.agent === "w-omp" && p.text.includes("handoff from omp"))
        && s.posts.some((p) => p.agent === "w-codex" && p.text.includes("full 4-harness relay complete"));
    }, 10_000);

    const s = rt.board.sessions.get(swarmId);
    assert.equal(s.members["w-claude"].harness, "claude");
    assert.equal(s.members["w-pi"].harness, "pi");
    assert.equal(s.members["w-omp"].harness, "omp");
    assert.equal(s.members["w-codex"].harness, "codex");
    assert.equal(s.members["w-claude"].usageReported, true);
    assert.equal(s.members["w-pi"].usageReported, true);
    assert.equal(s.members["w-omp"].usageReported, true);

    // Dashboard state exposes harnesses + member harness tags
    const dash = buildDashboardState(rt, { swarmId });
    assert.equal(dash.schemaVersion, 7);
    assert.ok(dash.harnesses.claude.available);
    assert.ok(dash.harnesses.pi.available);
    assert.ok(dash.harnesses.omp.available);
    assert.equal(dash.currentSwarm.members.find((m) => m.name === "w-claude").harness, "claude");

    // Telemetry records all 4 harnesses in adoption.harnesses
    const summary = summarizeTelemetry(dataDir, { days: 1 });
    assert.ok(summary.adoption.harnesses.claude >= 1);
    assert.ok(summary.adoption.harnesses.pi >= 1);
    assert.ok(summary.adoption.harnesses.omp >= 1);
    assert.ok(summary.adoption.harnesses.codex >= 1);
    assert.match(formatTelemetrySummary(summary), /harnesses=/);

    // models action queries per-harness catalogs
    const claudeModels = await executeTool(rt, "codex_swarm", { action: "models", harness: "claude" });
    assert.match(claudeModels, /claude-sonnet-4-6/);
    const piModels = await executeTool(rt, "codex_swarm", { action: "models", harness: "pi" });
    assert.match(piModels, /mock-pi\/primary-model/);
  } finally {
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("4. live steering, interrupt, same-harness fork (cross-harness rejected), and model hot-swap", async () => {
  const dataDir = mkTmp("cs-v07-ctrl-");
  const binDir = mkTmp("cs-v07-ctrl-bin-");
  const workDir = mkTmp("cs-v07-ctrl-wd-");
  const claudeLog = path.join(dataDir, "claude.log");
  const piLog = path.join(dataDir, "pi.log");
  process.env.MOCK_CLAUDE_LOG = claudeLog;
  process.env.MOCK_PI_RPC_LOG = piLog;
  const rt = makeRuntime(dataDir, binDir);
  try {
    const meta = rt.setTitle({ title: "Control Test", cwd: workDir, contextId: "ctx-ctrl" });
    const swarmId = meta.swarmId;

    // Slow Claude worker steered live mid-turn
    rt.addWorkers(swarmId, "coordinator", {
      name: "c1",
      harness: "claude",
      brief: "[[SLOW:1500]] [[REPLY:@coordinator claude-steered-ok]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).members.c1.state === "working" && rt.drivers.claude.activeProcs.has(`${swarmId}:c1`), 5000);
    const steerRes = rt.postMessage(swarmId, { agent: "coordinator", text: "@c1 MID_TURN_NOTE" });
    assert.deepEqual(steerRes.steered, ["c1"]);
    await waitFor(() => rt.board.sessions.get(swarmId).members.c1.state === "waiting", 6000);
    const c1Post = rt.board.sessions.get(swarmId).posts.find((p) => p.agent === "c1");
    assert.match(c1Post.text, /MID_TURN_NOTE/);

    // Cross-harness fork is rejected; same-harness fork succeeds with --fork-session
    assert.throws(
      () => rt.addWorkers(swarmId, "coordinator", { name: "bad-fork", harness: "pi", fork: "c1", brief: "nope" }),
      /Cannot fork claude worker/
    );
    rt.addWorkers(swarmId, "coordinator", {
      name: "c1-fork",
      harness: "claude",
      fork: "c1",
      brief: "[[REPLY:@coordinator fork-done]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).members["c1-fork"].state === "waiting" && rt.board.sessions.get(swarmId).members["c1-fork"].turns === 1, 6000);

    // Model + effort hot-swap on Claude
    rt.switchModel(swarmId, "coordinator", { name: "c1", model: "claude-opus-4-6", effort: "high" });
    rt.postMessage(swarmId, { agent: "coordinator", text: "@c1 [[REPLY:@coordinator after-swap]]" });
    await waitFor(() => rt.board.sessions.get(swarmId).members.c1.turns === 2 && rt.board.sessions.get(swarmId).members.c1.state === "waiting", 6000);

    const claudeCalls = fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(claudeCalls.some((c) => c.isFork && c.resumeId === rt.board.sessions.get(swarmId).members.c1.threadId));
    assert.ok(claudeCalls.some((c) => !c.isFork && c.model === "claude-opus-4-6" && c.effort === "high"));

    // Slow Pi worker interrupted cleanly
    rt.addWorkers(swarmId, "coordinator", {
      name: "p1",
      harness: "pi",
      brief: "[[SLOW:4000]] [[REPLY:should-not-finish]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).members.p1.state === "working" && rt.drivers.pi.activeTurns.has(`${swarmId}:p1`), 5000);
    const intRes = await rt.interruptWorker(swarmId, "coordinator", { name: "p1" });
    assert.deepEqual(intRes.interrupted, ["p1"]);
    await waitFor(() => rt.board.sessions.get(swarmId).members.p1.state === "waiting", 5000);
  } finally {
    delete process.env.MOCK_CLAUDE_LOG;
    delete process.env.MOCK_PI_RPC_LOG;
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("5. cross-harness automatic Git worktree write isolation + merge_check + integrate", async () => {
  const dataDir = mkTmp("cs-v07-wt-");
  const binDir = mkTmp("cs-v07-wt-bin-");
  const repoDir = mkTmp("cs-v07-repo-");
  initGitRepo(repoDir);
  const rt = makeRuntime(dataDir, binDir);
  try {
    const meta = rt.setTitle({ title: "Cross-Harness Writers", cwd: repoDir, contextId: "ctx-wt" });
    const swarmId = meta.swarmId;

    // Writer 1 (Claude) starts writing slowly on shared repo (workspace: inherit)
    rt.addWorkers(swarmId, "coordinator", {
      name: "writer-claude",
      harness: "claude",
      sandbox: "workspace-write",
      brief: "[[SLOW:900]] [[WRITE:from-claude.txt=hello-from-claude]] [[REPLY:@coordinator [done] claude wrote file]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).members["writer-claude"].state === "working", 5000);
    // Writer 2 (OMP) and Writer 3 (Pi) targeting same Git repo MUST auto-isolate into managed worktrees!
    const ompAdded = rt.addWorkers(swarmId, "coordinator", {
      name: "writer-omp",
      harness: "omp",
      sandbox: "workspace-write",
      brief: "[[WRITE:from-omp.txt=hello-from-omp]] [[REPLY:@coordinator [done] omp wrote file]]",
    });
    const piAdded = rt.addWorkers(swarmId, "coordinator", {
      name: "writer-pi",
      harness: "pi",
      sandbox: "workspace-write",
      brief: "[[WRITE:from-pi.txt=hello-from-pi]] [[REPLY:@coordinator [done] pi wrote file]]",
    });
    assert.equal(ompAdded.autoWorktree, true);
    assert.equal(piAdded.autoWorktree, true);
    assert.equal(ompAdded.members[0].workspace.mode, "worktree");
    assert.equal(piAdded.members[0].workspace.mode, "worktree");

    await waitFor(() => {
      const s = rt.board.sessions.get(swarmId);
      return ["writer-claude", "writer-omp", "writer-pi"].every((n) => s.members[n].state === "waiting" && s.members[n].turns >= 1);
    }, 10_000);

    const check = rt.runMergeCheck(swarmId);
    assert.equal(check.status, "clean");
    const integrated = rt.runIntegrate(swarmId, { dryRun: false, includeUntracked: true, strategy: "patch" });
    assert.equal(integrated.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, "from-claude.txt"), "utf8"), "hello-from-claude");
    assert.equal(fs.readFileSync(path.join(repoDir, "from-omp.txt"), "utf8"), "hello-from-omp");
    assert.equal(fs.readFileSync(path.join(repoDir, "from-pi.txt"), "utf8"), "hello-from-pi");
  } finally {
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("6. per-harness pure zero-memory mode flags (Claude OAuth vs API-key --bare, Pi, OMP) & one-shot guard", async () => {
  const dataDir = mkTmp("cs-v07-pure-");
  const binDir = mkTmp("cs-v07-pure-bin-");
  const workDir = mkTmp("cs-v07-pure-wd-");
  const claudeLog = path.join(dataDir, "claude-pure.log");
  const piLog = path.join(dataDir, "pi-pure.log");
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  process.env.MOCK_CLAUDE_LOG = claudeLog;
  process.env.MOCK_PI_RPC_LOG = piLog;

  const rt = makeRuntime(dataDir, binDir);
  try {
    const meta = rt.setTitle({ title: "Pure Multi-Harness", cwd: workDir, defaultPure: true, contextId: "ctx-pure" });
    const swarmId = meta.swarmId;

    rt.addWorkers(swarmId, "coordinator", { name: "pc-oauth", harness: "claude", brief: "[[REPLY:@coordinator pure-claude-oauth]]" });
    rt.addWorkers(swarmId, "coordinator", { name: "pp-pure", harness: "pi", brief: "[[REPLY:@coordinator pure-pi]]" });
    rt.addWorkers(swarmId, "coordinator", { name: "po-pure", harness: "omp", brief: "[[REPLY:@coordinator pure-omp]]" });

    await waitFor(() => {
      const s = rt.board.sessions.get(swarmId);
      return ["pc-oauth", "pp-pure", "po-pure"].every((n) => s.members[n].state === "waiting" && s.members[n].turns === 1);
    }, 10_000);

    // Test ANTHROPIC_API_KEY enables --bare on Claude pure mode
    process.env.ANTHROPIC_API_KEY = "test-anthropic-api-key";
    rt.addWorkers(swarmId, "coordinator", { name: "pc-apikey", harness: "claude", brief: "[[REPLY:@coordinator pure-claude-apikey]]" });
    await waitFor(() => rt.board.sessions.get(swarmId).members["pc-apikey"].state === "waiting" && rt.board.sessions.get(swarmId).members["pc-apikey"].turns === 1, 8000);

    const cLogs = fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const oauthCall = cLogs[0];
    const apiKeyCall = cLogs[1];
    assert.ok(oauthCall.argv.includes("--no-session-persistence"));
    assert.ok(oauthCall.argv.includes("--strict-mcp-config"));
    assert.ok(oauthCall.argv.includes("--disable-slash-commands"));
    assert.ok(!oauthCall.argv.includes("--mcp-config"));
    assert.ok(!oauthCall.argv.includes("--bare"), "must NOT pass --bare without ANTHROPIC_API_KEY");
    assert.ok(apiKeyCall.argv.includes("--bare"), "MUST pass --bare when ANTHROPIC_API_KEY is set");

    const pLogs = fs.readFileSync(piLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const piCall = pLogs.find((c) => !c.isOmp);
    const ompCall = pLogs.find((c) => c.isOmp);
    assert.ok(piCall.argv.includes("--no-session") && piCall.argv.includes("--no-mcp") && !piCall.argv.includes("-e"));
    assert.ok(ompCall.argv.includes("--no-session") && ompCall.argv.includes("--no-rules") && ompCall.argv.includes("--no-lsp") && !ompCall.argv.includes("-e"));

    // One-shot enforcement: mentioning pure workers skips them
    const ping = rt.postMessage(swarmId, { agent: "coordinator", text: "@pc-oauth @pp-pure @po-pure follow up" });
    assert.deepEqual(ping.skippedPure.sort(), ["pc-oauth", "po-pure", "pp-pure"]);
  } finally {
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
    delete process.env.MOCK_CLAUDE_LOG;
    delete process.env.MOCK_PI_RPC_LOG;
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("7. channel #prefix normalization, Codex effort fallback, and Claude/OMP regression guards", async () => {
  const { resolveCodexEffort } = await import("../server/app-server.mjs");
  const dataDir = mkTmp("cs-v07-reg-");
  const binDir = mkTmp("cs-v07-reg-bin-");
  const workDir = mkTmp("cs-v07-reg-wd-");
  const fakeCodexHome = mkTmp("cs-v07-codexhome-");
  fs.writeFileSync(path.join(fakeCodexHome, "config.toml"), 'model = "custom-provider/reasoning-model"\nmodel_catalog_json = "' + path.join(fakeCodexHome, "cat.json") + '"\n');
  fs.writeFileSync(path.join(fakeCodexHome, "cat.json"), JSON.stringify({
    models: [{ slug: "custom-provider/reasoning-model", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] }],
  }));
  assert.equal(resolveCodexEffort("medium", "custom-provider/reasoning-model", { codexHome: fakeCodexHome }), "high");
  assert.equal(resolveCodexEffort("low", "custom-provider/reasoning-model", { codexHome: fakeCodexHome }), "low");

  const rt = makeRuntime(dataDir, binDir);
  try {
    const meta = rt.setTitle({ title: "Regression Guards", cwd: workDir, contextId: "ctx-reg" });
    const swarmId = meta.swarmId;
    // Posting and reading with "#main" normalizes cleanly to "main"
    const posted = rt.postMessage(swarmId, { agent: "coordinator", channel: "#main", text: "hello hash channel" });
    assert.equal(posted.post.channel, "main");
    const read = rt.readBoard(swarmId, { channel: "#main", limit: 5 });
    assert.ok(read.messages.some((m) => m.text === "hello hash channel"));
  } finally {
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(fakeCodexHome, { recursive: true, force: true });
  }
});

test("8. default effort: omp=max, other harnesses=medium, harness switch never leaks defaultEffort", async () => {
  const dataDir = mkTmp("cs-v07-effort-");
  const binDir = mkTmp("cs-v07-effort-bin-");
  const workDir = mkTmp("cs-v07-effort-wd-");
  const rt = makeRuntime(dataDir, binDir);
  try {
    const meta = rt.setTitle({ title: "Effort Defaults", cwd: workDir, contextId: "ctx-effort", defaultHarness: "omp" });
    assert.equal(meta.defaultHarness, "omp");
    assert.equal(meta.defaultEffort, "max");
    const swarmId = meta.swarmId;

    const ompAdded = rt.addWorkers(swarmId, "coordinator", { name: "e-omp", harness: "omp", brief: "effort probe [[REPLY:@coordinator omp-ok]]" });
    assert.equal(ompAdded.members[0].effort, "max");
    // Switching harness on codex_worker_add must not leak the omp swarm's defaultEffort ("max").
    const codexAdded = rt.addWorkers(swarmId, "coordinator", { name: "e-codex", harness: "codex", brief: "effort probe [[REPLY:@coordinator codex-ok]]" });
    assert.equal(codexAdded.members[0].effort, "medium");
    const piAdded = rt.addWorkers(swarmId, "coordinator", { name: "e-pi", harness: "pi", brief: "effort probe [[REPLY:@coordinator pi-ok]]" });
    assert.equal(piAdded.members[0].effort, "medium");
    const claudeAdded = rt.addWorkers(swarmId, "coordinator", { name: "e-claude", harness: "claude", brief: "effort probe [[REPLY:@coordinator claude-ok]]" });
    assert.equal(claudeAdded.members[0].effort, "medium");
    const highAdded = rt.addWorkers(swarmId, "coordinator", { name: "e-high", harness: "omp", effort: "high", brief: "effort probe [[REPLY:@coordinator high-ok]]" });
    assert.equal(highAdded.members[0].effort, "high");

    const meta2 = rt.setTitle({ title: "Codex Default", cwd: workDir, contextId: "ctx-effort-2", newSwarm: true, defaultHarness: "codex" });
    assert.equal(meta2.defaultHarness, "codex");
    assert.equal(meta2.defaultEffort, "medium");
    const ompFromCodex = rt.addWorkers(meta2.swarmId, "coordinator", { name: "e-omp2", harness: "omp", brief: "effort probe [[REPLY:@coordinator omp2-ok]]" });
    assert.equal(ompFromCodex.members[0].effort, "max");
    const codexFromCodex = rt.addWorkers(meta2.swarmId, "coordinator", { name: "e-codex2", harness: "codex", brief: "effort probe [[REPLY:@coordinator codex2-ok]]" });
    assert.equal(codexFromCodex.members[0].effort, "medium");

    await waitFor(() => {
      const s1 = rt.board.sessions.get(swarmId);
      const s2 = rt.board.sessions.get(meta2.swarmId);
      return ["e-omp", "e-codex", "e-pi", "e-claude", "e-high"].every((n) => s1.members[n].state === "waiting" && s1.members[n].turns >= 1)
        && ["e-omp2", "e-codex2"].every((n) => s2.members[n].state === "waiting" && s2.members[n].turns >= 1);
    }, 15_000);

    // Renaming by swarmId without changing defaultHarness must preserve existing defaultEffort.
    const renamedOmp = rt.setTitle({ swarmId, title: "Effort Defaults Renamed" });
    assert.equal(renamedOmp.title, "Effort Defaults Renamed");
    assert.equal(renamedOmp.defaultEffort, "max");
    const metaHigh = rt.setTitle({ title: "High Default", cwd: workDir, contextId: "ctx-effort-3", newSwarm: true, defaultEffort: "high" });
    assert.equal(metaHigh.defaultEffort, "high");
    const renamedHigh = rt.setTitle({ swarmId: metaHigh.swarmId, title: "High Default Renamed" });
    assert.equal(renamedHigh.defaultEffort, "high");
  } finally {
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
