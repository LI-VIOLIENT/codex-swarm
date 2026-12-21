import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { detectHarnesses, normalizeEffortForHarness, normalizeHarness } from "../server/drivers/index.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { summarizeTelemetry } from "../server/telemetry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_DSH = path.join(__dirname, "mock-dsh.mjs");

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
  fs.writeFileSync(path.join(dir, "README.md"), "# DSH Test\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");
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

test("1. dsh harness aliases, effort normalization, detection, and model listing", async () => {
  assert.equal(normalizeHarness("dsh"), "dsh");
  assert.equal(normalizeHarness("deepseek"), "dsh");
  assert.equal(normalizeHarness("deepseek-harness"), "dsh");
  assert.equal(normalizeEffortForHarness("dsh", "ultra"), "max");
  assert.equal(normalizeEffortForHarness("dsh", "high"), "high");
  assert.equal(normalizeEffortForHarness("dsh", "invalid"), "medium");

  const binDir = mkTmp("cs-dsh-bin-");
  const dataDir = mkTmp("cs-dsh-data-");
  try {
    const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);
    const detected = detectHarnesses({ dshBin });
    assert.equal(detected.dsh.available, true);
    assert.equal(detected.dsh.bin, dshBin);

    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = path.join(dataDir, "empty-dsh-home");
    const rt = new SwarmRuntime(dataDir, { dshBin });
    try {
      const listed = await rt.listModels({ harness: "dsh" });
      assert.equal(listed.harness, "dsh");
      assert.equal(listed.defaultModel, "deepseek-flash");
      assert.ok(listed.models.some((m) => m.slug === "deepseek-v4-pro"));
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      await rt.close();
    }
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("2. dsh worker posts via Board Bridge MCP, resumes via --session-id, and records telemetry", async () => {
  const dataDir = mkTmp("cs-dsh-bridge-");
  const binDir = mkTmp("cs-dsh-bin2-");
  const workDir = mkTmp("cs-dsh-wd-");
  const logFile = path.join(dataDir, "dsh.log");
  process.env.MOCK_DSH_LOG = logFile;
  const rt = new SwarmRuntime(dataDir, { dshBin: makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH) });
  try {
    const meta = rt.setTitle({ title: "DSH Bridge Test", cwd: workDir, contextId: "ctx-dsh-1" });
    const swarmId = meta.swarmId;

    rt.addWorkers(swarmId, "coordinator", {
      name: "w-dsh",
      harness: "dsh",
      model: "deepseek-v4-flash",
      effort: "high",
      brief: "Post to board. [[POST:@coordinator [done] dsh bridge ok]] [[REPLY:done]]",
    });

    const p1 = await waitFor(() => rt.board.sessions.get(swarmId).posts.find((p) => p.agent === "w-dsh" && p.text.includes("dsh bridge ok")));
    assert.ok(p1);
    await waitFor(() => rt.board.sessions.get(swarmId).members["w-dsh"].state === "waiting");

    const member1 = rt.board.sessions.get(swarmId).members["w-dsh"];
    assert.ok(member1.threadId?.startsWith("session-"));
    assert.equal(member1.usage?.inputTokens, 150);
    assert.equal(member1.usage?.cachedInputTokens, 60);
    assert.equal(member1.usage?.reasoningOutputTokens, 12);

    // Second turn: wake via @w-dsh and verify --session-id resume
    rt.postMessage(swarmId, { agent: "coordinator", text: "@w-dsh follow-up [[POST:@coordinator [done] resumed ok]]" });
    await waitFor(() => rt.board.sessions.get(swarmId).posts.some((p) => p.agent === "w-dsh" && p.text.includes("resumed ok")));
    await waitFor(() => rt.board.sessions.get(swarmId).members["w-dsh"].state === "waiting");

    const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logs.length, 2);
    assert.equal(logs[0].resumeId, null);
    assert.equal(logs[0].permissionMode, "read-only");
    assert.equal(logs[0].approvalPolicy, "never");
    assert.equal(logs[1].resumeId, logs[0].sessionId);

    // Fork must fail cleanly for dsh
    assert.throws(
      () => rt.addWorkers(swarmId, "coordinator", { name: "w-dsh-fork", harness: "dsh", fork: "w-dsh", brief: "fork" }),
      /does not support session fork/
    );

    const summary = summarizeTelemetry(dataDir, { days: 1 });
    assert.ok((summary.adoption?.harnesses?.dsh || 0) >= 2);
  } finally {
    delete process.env.MOCK_DSH_LOG;
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("3. dsh pure mode disables persistence/skills and managed worktree passes --add-dir .git", async () => {
  const dataDir = mkTmp("cs-dsh-wt-");
  const binDir = mkTmp("cs-dsh-bin3-");
  const repoDir = mkTmp("cs-dsh-repo-");
  initGitRepo(repoDir);
  const logFile = path.join(dataDir, "dsh-wt.log");
  process.env.MOCK_DSH_LOG = logFile;
  const rt = new SwarmRuntime(dataDir, { dshBin: makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH) });
  try {
    const meta = rt.setTitle({ title: "DSH Worktree & Pure", cwd: repoDir, contextId: "ctx-dsh-wt" });
    const swarmId = meta.swarmId;

    // Pure worker
    rt.addWorkers(swarmId, "coordinator", {
      name: "w-pure",
      harness: "dsh",
      pure: true,
      brief: "Audit only [[REPLY:@coordinator [done] pure audit complete]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).posts.some((p) => p.agent === "w-pure" && p.text.includes("pure audit complete")));

    // Managed worktree writer
    rt.addWorkers(swarmId, "coordinator", {
      name: "w-wt",
      harness: "dsh",
      workspace: "worktree",
      sandbox: "workspace-write",
      brief: "Write file [[WRITE:hello.txt=from-dsh]] [[POST:@coordinator [done] wrote hello.txt]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).posts.some((p) => p.agent === "w-wt" && p.text.includes("wrote hello.txt")));
    await waitFor(() => rt.board.sessions.get(swarmId).members["w-wt"].state === "waiting");

    const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const pureLog = logs.find((l) => l.permissionMode === "read-only");
    const wtLog = logs.find((l) => l.permissionMode === "workspace-write");
    assert.ok(pureLog, "expected pure log");
    assert.ok(pureLog.patchEntries.some((e) => e.id === "session-persistence-jsonl" && e.disabled === true));
    assert.ok(pureLog.patchEntries.some((e) => e.id === "agent-instructions" && e.disabled === true));
    assert.ok(!pureLog.patchEntries.some((e) => Array.isArray(e.insert)), "pure mode must not inject MCP board bridge");

    assert.ok(wtLog, "expected worktree log");
    assert.equal(wtLog.addDirs.length, 1);
    assert.equal(wtLog.addDirs[0], fs.realpathSync(path.join(repoDir, ".git")));

    const wtFile = path.join(rt.board.sessions.get(swarmId).members["w-wt"].workspace.actualCwd, "hello.txt");
    assert.equal(fs.readFileSync(wtFile, "utf8"), "from-dsh");
  } finally {
    delete process.env.MOCK_DSH_LOG;
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("4. dsh hard quota fails fast with 0 retries and interrupt stops active turn", async () => {
  const dataDir = mkTmp("cs-dsh-err-");
  const binDir = mkTmp("cs-dsh-bin4-");
  const workDir = mkTmp("cs-dsh-wd4-");
  const rt = new SwarmRuntime(dataDir, { dshBin: makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH) });
  try {
    const meta = rt.setTitle({ title: "DSH Error & Interrupt", cwd: workDir, contextId: "ctx-dsh-err" });
    const swarmId = meta.swarmId;

    rt.addWorkers(swarmId, "coordinator", {
      name: "w-quota",
      harness: "dsh",
      brief: "[[ERROR:quota:credit balance is too low]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).members["w-quota"].lastError);
    const mq = rt.board.sessions.get(swarmId).members["w-quota"];
    assert.equal(mq.lastError.retryable, false);
    assert.equal(mq.retryCount, 0);

    rt.addWorkers(swarmId, "coordinator", {
      name: "w-slow",
      harness: "dsh",
      brief: "[[SLOW:15000]]",
    });
    await waitFor(() => rt.board.sessions.get(swarmId).members["w-slow"].state === "working");
    await rt.interruptWorker(swarmId, "coordinator", { name: "w-slow" });
    await waitFor(() => rt.board.sessions.get(swarmId).members["w-slow"].state === "waiting");
  } finally {
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("5. dsh custom llm-pi-ai profile (bailian) lists profile default model and omits unsupported reasoningEffort", async () => {
  const dataDir = mkTmp("cs-dsh-custom-");
  const binDir = mkTmp("cs-dsh-bin5-");
  const workDir = mkTmp("cs-dsh-wd5-");
  const fakeDshHome = mkTmp("cs-dsh-home-");
  const patchDir = path.join(fakeDshHome, "profiles", "headless");
  fs.mkdirSync(patchDir, { recursive: true });
  fs.writeFileSync(
    path.join(patchDir, "cordis.patch.yml"),
    [
      "- id: credentials",
      "  disabled: false",
      "- id: agent-default-model",
      "  config:",
      "    provider: bailian",
      "    model: deepseek-v4.1-flash-1214",
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      bailian:",
      "        displayName: 阿里云百炼",
      "        api: openai-completions",
      "        models:",
      "          - id: deepseek-v4.1-flash-1214",
      "            name: deepseek-v4.1-flash-1214",
    ].join("\n") + "\n",
    "utf8"
  );
  const logFile = path.join(dataDir, "dsh-custom.log");
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = fakeDshHome;
  process.env.MOCK_DSH_LOG = logFile;
  const rt = new SwarmRuntime(dataDir, { dshBin: makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH) });
  try {
    const listed = await rt.listModels({ harness: "dsh" });
    assert.equal(listed.defaultModel, "deepseek-v4.1-flash-1214");
    assert.equal(listed.models[0].slug, "deepseek-v4.1-flash-1214");
    assert.equal(listed.models[0].isDefault, true);
    assert.deepEqual(listed.models[0].reasoningLevels, []);
    assert.ok(!listed.models.some((m) => m.slug === "deepseek-v4-flash"), "custom provider should not advertise incompatible native slugs by default");

    const listedAll = await rt.listModels({ harness: "dsh", all: true });
    assert.ok(listedAll.models.some((m) => m.slug === "deepseek-official/deepseek-v4-flash"));

    const meta = rt.setTitle({ title: "DSH Custom Provider", cwd: workDir, contextId: "ctx-dsh-custom" });
    rt.addWorkers(meta.swarmId, "coordinator", {
      name: "w-bailian",
      harness: "dsh",
      effort: "high",
      brief: "Test custom provider [[POST:@coordinator [done] bailian ok]]",
    });
    await waitFor(() => rt.board.sessions.get(meta.swarmId).posts.some((p) => p.agent === "w-bailian" && p.text.includes("bailian ok")));
    await waitFor(() => rt.board.sessions.get(meta.swarmId).members["w-bailian"].state === "waiting");

    const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logs.length, 1);
    const adm = logs[0].patchEntries.find((e) => e.id === "agent-default-model");
    assert.equal(adm?.config?.reasoningEffort, undefined, "must omit reasoningEffort for custom provider without reasoningEfforts");
  } finally {
    delete process.env.MOCK_DSH_LOG;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await rt.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(fakeDshHome, { recursive: true, force: true });
  }
});
