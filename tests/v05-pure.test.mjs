import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createSwarm,
  getDashboardState,
  getDataDir,
  resolveExecutionOptions,
  sendToWorker,
  spawnWorkers,
  waitForWorkers,
  workerDir,
} from "../server/swarm-core.mjs";
import { createPipeline, tickPipeline } from "../server/pipeline.mjs";
import { summarizeTelemetry } from "../server/telemetry.mjs";
import { buildCodexArgs, PURE_CODEX_FLAGS } from "../server/worker-runner.mjs";

const MCP_SERVER = path.resolve(import.meta.dirname, "..", "server", "mcp-server.mjs");

function makeTempDir(t, prefix = "codex-swarm-pure-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMockCodex(dir, body) {
  const bin = path.join(dir, "mock-codex.mjs");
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

function runCli(dataDir, cliArgs, env = {}) {
  const res = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", dataDir, "--cli", ...cliArgs], {
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, ...env },
  });
  assert.ifError(res.error);
  return res;
}

test("buildCodexArgs injects exact official pure flags for exec and review", () => {
  const execArgs = buildCodexArgs({
    action: "exec",
    pure: true,
    cwd: "/tmp/proj",
    sandbox: "read-only",
    lastMessageFile: "/tmp/out.md",
    reasoningEffort: "medium",
    profile: "ignored-profile",
    skipGitRepoCheck: true,
  });
  assert.deepEqual(execArgs.slice(0, 1 + PURE_CODEX_FLAGS.length), ["exec", ...PURE_CODEX_FLAGS]);
  assert.ok(execArgs.includes("-s") && execArgs.includes("read-only"));
  assert.ok(!execArgs.includes("-p"));

  const reviewArgs = buildCodexArgs({
    action: "review",
    pure: true,
    lastMessageFile: "/tmp/rev.md",
    reviewTarget: { uncommitted: true },
  });
  assert.deepEqual(reviewArgs.slice(0, 2 + PURE_CODEX_FLAGS.length), ["exec", "review", ...PURE_CODEX_FLAGS]);
  assert.ok(reviewArgs.includes("--uncommitted"));

  const normalArgs = buildCodexArgs({
    action: "exec",
    pure: false,
    cwd: "/tmp/proj",
    lastMessageFile: "/tmp/out.md",
    profile: "myprof",
  });
  for (const flag of ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--disable"]) {
    assert.ok(!normalArgs.includes(flag), `normal exec must not include ${flag}`);
  }
  assert.ok(normalArgs.includes("-p") && normalArgs.includes("myprof"));
});

test("pure mode resolution: explicit > swarm.defaultPure > CODEX_SWARM_PURE env > false, and model/profile guards", (t) => {
  const prevEnv = process.env.CODEX_SWARM_PURE;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.CODEX_SWARM_PURE;
    else process.env.CODEX_SWARM_PURE = prevEnv;
  });

  delete process.env.CODEX_SWARM_PURE;
  assert.equal(resolveExecutionOptions({ swarm: {} }).pure, false);
  assert.equal(resolveExecutionOptions({ swarm: { defaultPure: true } }).pure, true);
  assert.equal(resolveExecutionOptions({ explicit: { pure: false }, swarm: { defaultPure: true } }).pure, false);

  // Swarm routing-group defaultModel is stripped when worker is pure, while explicit direct model passes through.
  const stripped = resolveExecutionOptions({
    explicit: { pure: true },
    swarm: { defaultModel: "auto/gpt-6.3-astra" },
  });
  assert.equal(stripped.pure, true);
  assert.equal(stripped.model, null);
  assert.equal(stripped.requestedModel, null);

  const direct = resolveExecutionOptions({
    explicit: { pure: true, model: "gpt-5.4" },
    swarm: { defaultModel: "auto/gpt-6.3-astra" },
  });
  assert.equal(direct.pure, true);
  assert.equal(direct.model, "gpt-5.4");

  // Explicit routing-group model with pure=true throws clearly.
  assert.throws(
    () => resolveExecutionOptions({ explicit: { pure: true, model: "auto/gpt-6.3-astra" } }),
    /Routing group model.*cannot be used with pure=true/
  );
  assert.throws(
    () => resolveExecutionOptions({ explicit: { pure: true, model: "group/astra6.3" } }),
    /Routing group model.*cannot be used with pure=true/
  );

  // Env fallback CODEX_SWARM_PURE=1
  process.env.CODEX_SWARM_PURE = "1";
  assert.equal(resolveExecutionOptions({ swarm: {} }).pure, true);
  assert.equal(resolveExecutionOptions({ swarm: { defaultPure: false } }).pure, false);
  assert.equal(resolveExecutionOptions({ explicit: { pure: false }, swarm: {} }).pure, false);
});

test("pure spawn rejects invalid options before auto-creating a swarm", (t) => {
  const dir = makeTempDir(t);
  const dataDir = getDataDir(path.join(dir, "data"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);

  assert.throws(
    () => spawnWorkers(dataDir, { name: "bad1", brief: "hi", cwd: workDir, pure: "yes" }),
    /pure must be a boolean/
  );
  assert.throws(
    () => spawnWorkers(dataDir, { name: "bad2", brief: "hi", cwd: workDir, pure: true, profile: "foo" }),
    /Cannot combine pure=true/
  );
  assert.throws(
    () => spawnWorkers(dataDir, { name: "bad3", brief: "hi", cwd: workDir, pure: true, model: "auto/gpt-6.3-astra" }),
    /Routing group model/
  );
  assert.equal(fs.readdirSync(path.join(dataDir, "swarms")).length, 0);
});

test("end-to-end pure worker: exact CLI flags, fresh_exec retry (no resume), blocks sendToWorker, dashboard & telemetry", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = getDataDir(path.join(dir, "data"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);
  const callsLog = path.join(dir, "calls.jsonl");

  const mockBin = makeMockCodex(
    dir,
    `
    const count = fs.existsSync(${JSON.stringify(callsLog)})
      ? fs.readFileSync(${JSON.stringify(callsLog)}, "utf8").trim().split("\\n").filter(Boolean).length
      : 0;
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ attempt: count + 1, args }) + "\\n");
    emit({ type: "thread.started", thread_id: "01a27000-0000-0000-0000-000000000111" });
    emit({ type: "turn.started" });
    if (count === 0) {
      // Emit progress then transient 502 so runner would normally try resume unless pure forces fresh_exec.
      emit({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "echo hi", exit_code: 0, status: "completed" } });
      emit({ type: "turn.failed", error: { message: "502 Bad Gateway" } });
      process.exit(1);
    }
    const text = "PURE_OK";
    if (outFile) fs.writeFileSync(outFile, text);
    emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text, phase: "final_answer" } });
    emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 20 } });
    `
  );

  const prevBin = process.env.CODEX_BIN;
  const prevRetry = process.env.CODEX_SWARM_RETRY_BASE_MS;
  process.env.CODEX_BIN = mockBin;
  process.env.CODEX_SWARM_RETRY_BASE_MS = "0";
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevBin;
    if (prevRetry === undefined) delete process.env.CODEX_SWARM_RETRY_BASE_MS;
    else process.env.CODEX_SWARM_RETRY_BASE_MS = prevRetry;
  });

  const swarm = createSwarm(dataDir, {
    title: "Pure Swarm",
    cwd: workDir,
    defaultModel: "auto/gpt-6.3-astra",
    defaultPure: true,
  });
  assert.equal(swarm.defaultPure, true);

  const { workers } = spawnWorkers(dataDir, {
    swarmId: swarm.swarmId,
    name: "scout",
    brief: "Say PURE_OK",
    sandbox: "read-only",
  });
  assert.equal(workers[0].pure, true);
  assert.equal(workers[0].model, null);

  const waited = await waitForWorkers(dataDir, { swarmId: swarm.swarmId, names: ["scout"], timeoutSec: 15 });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.workers[0].status, "waiting");
  assert.equal(waited.workers[0].retryCount, 1);

  const calls = fs.readFileSync(callsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 1 + PURE_CODEX_FLAGS.length), ["exec", ...PURE_CODEX_FLAGS]);
    assert.ok(!call.args.includes("resume"), "pure worker retry must never call codex exec resume");
    assert.ok(!call.args.includes("-m"), "routing group defaultModel must be stripped in pure mode");
  }

  // Manual swarm_send must fail fast with PURE_WORKER_EPHEMERAL.
  assert.throws(
    () => sendToWorker(dataDir, { swarmId: swarm.swarmId, name: "scout", message: "follow up" }),
    (err) => err.code === "PURE_WORKER_EPHEMERAL" && /--ephemeral/.test(err.message)
  );

  // Dashboard state reports pure=true, canResume=false, resumeBlockedReason="PURE_EPHEMERAL".
  const dash = getDashboardState(dataDir, { swarmId: swarm.swarmId });
  const row = dash.currentSwarm.workers.find((w) => w.name === "scout");
  assert.equal(row.pure, true);
  assert.equal(row.canResume, false);
  assert.equal(row.resumeBlockedReason, "PURE_EPHEMERAL");

  // CLI swarm_status displays defaultPure and pure tag.
  const statusCli = runCli(dataDir, ["swarm_status", JSON.stringify({ swarmId: swarm.swarmId })]);
  assert.equal(statusCli.status, 0, statusCli.stderr);
  assert.match(statusCli.stdout, /Default mode: pure \(zero-memory\)/);
  assert.match(statusCli.stdout, /@scout \[waiting\].* pure /);

  // Telemetry records pureTurns.
  const summary = summarizeTelemetry(dataDir, { days: 7 });
  assert.equal(summary.adoption.pureTurns, 1);
});

test("pure pipeline supports verify_revise and reviewOf loops via fresh ephemeral turns without resume", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = getDataDir(path.join(dir, "data"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);
  const callsLog = path.join(dir, "pipe-calls.jsonl");
  const markerFile = path.join(workDir, "fixed.txt");

  const mockBin = makeMockCodex(
    dir,
    `
    const calls = fs.existsSync(${JSON.stringify(callsLog)})
      ? fs.readFileSync(${JSON.stringify(callsLog)}, "utf8").trim().split("\\n").filter(Boolean).map(l => JSON.parse(l))
      : [];
    const isCritic = prompt.includes("@critic");
    const roleCalls = calls.filter(c => c.isCritic === isCritic).length;
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ isCritic, args }) + "\\n");
    emit({ type: "thread.started", thread_id: "01a27000-0000-0000-0000-000000000222" });
    emit({ type: "turn.started" });
    let text;
    if (!isCritic) {
      if (roleCalls >= 1) fs.writeFileSync(${JSON.stringify(markerFile)}, "ok\\n");
      text = roleCalls === 0 ? "Initial attempt without marker" : "Fixed marker file";
    } else {
      text = "Verified marker file exists.\\nVERDICT: PASS";
    }
    if (outFile) fs.writeFileSync(outFile, text);
    emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text, phase: "final_answer" } });
    emit({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 20 } });
    `
  );

  const prevBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = mockBin;
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevBin;
  });

  const swarm = createSwarm(dataDir, { title: "Pure Pipeline", cwd: workDir, defaultPure: true });
  const pipe = createPipeline(dataDir, {
    swarmId: swarm.swarmId,
    name: "pure-gated",
    nodes: [
      {
        id: "author",
        preset: "implement",
        sandbox: "workspace-write",
        brief: "Create fixed.txt",
        verifyCmd: [process.execPath, "-e", `process.exit(require('fs').existsSync(${JSON.stringify(markerFile)}) ? 0 : 1)`],
        maxRevisions: 1,
      },
      {
        id: "critic",
        preset: "audit",
        sandbox: "read-only",
        reviewOf: "author",
        brief: "Verify fixed.txt",
      },
    ],
  });

  const deadline = Date.now() + 20_000;
  let current = pipe;
  while (current.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    current = tickPipeline(dataDir, swarm.swarmId, pipe.pipelineId);
  }
  assert.equal(current.status, "completed", JSON.stringify(current.nodes, null, 2));
  const authorNode = current.nodes.find((n) => n.id === "author");
  const criticNode = current.nodes.find((n) => n.id === "critic");
  assert.equal(authorNode.state, "succeeded");
  assert.equal(authorNode.verifyRevisions, 1);
  assert.equal(authorNode.turn, 2);
  assert.equal(criticNode.state, "succeeded");
  assert.equal(criticNode.lastVerdict, "PASS");

  const calls = fs.readFileSync(callsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 3); // author t1 + author t2 (verify_revise) + critic t1
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 1 + PURE_CODEX_FLAGS.length), ["exec", ...PURE_CODEX_FLAGS]);
    assert.ok(!call.args.includes("resume"));
  }
  const spec2 = JSON.parse(fs.readFileSync(path.join(workerDir(dataDir, swarm.swarmId, "author"), "turn-2.spec.json"), "utf8"));
  assert.equal(spec2.action, "exec");
  assert.equal(spec2.pure, true);
});
