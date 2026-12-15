// Run with node --experimental-vm-modules tests/v04.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test as registerTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { listSwarmArtifacts, publishWorkerReport, resolveArtifact, resolveWorkerReport } from "../server/artifacts.mjs";
import { captureGitSnapshot, prepareManagedWorktree } from "../server/git-state.mjs";
import { runMergeCheck } from "../server/merge-check.mjs";
import { cancelPipeline, createPipeline, getPipeline, pipelinePath, tickPipeline } from "../server/pipeline.mjs";
import {
  buildWorkerContract, parseWorkerVerdict, QUALITY_PROFILES, validatePreset, WORKER_PRESETS,
} from "../server/prompt-presets.mjs";
import { getQuotaTierConfig, listQuotaTiers, normalizeQuotaTier, QUOTA_TIERS, setQuotaTier } from "../server/quota-tiers.mjs";
import {
  appendBoardPost, createSwarm, getDashboardState, getMaxConcurrent, isPidAlive, listGlobalRunningWorkers,
  parseWorkerEvents, PLUGIN_ROOT, readBoard, readWorkerOutput, reconcileWorker, resolveCodexBin,
  sendToWorker, spawnWorkers, waitForWorkers, workerDir, writeJsonAtomic,
} from "../server/swarm-core.mjs";

const read = file => fs.readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const names = workers => workers.map(w => w.name).sort();
const node = (id, fields) => ({ id, brief: `Deliver ${id}`, skipGitRepoCheck: true, ...fields });
const scenarios = new Map();
const test = isMainThread ? registerTest : () => {};

function assertResume({ args }, name) {
  assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
  assert.equal(args.at(-2), `thread-${name}`);
}

function runnerActive(pid) {
  if (!isPidAlive(Number(pid))) return false;
  // A Linux container's PID 1 may not reap detached grandchildren promptly.
  if (process.platform === "linux") {
    try {
      return !/^State:\s+Z/m.test(read(`/proc/${pid}/status`));
    } catch (error) {
      if (error.code === "ENOENT") return false;
    }
  }
  return true;
}

// Capture what the CLI actually received on stdin, including the full contents
// of the pinned files. A held turn only finishes when the test releases it.
const mockCli = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const args = process.argv.slice(2);
const out = args[args.indexOf("-o") + 1];
const root = process.env.CODEX_SWARM_DATA_DIR;
const name = path.basename(path.dirname(out));
const turn = Number(path.basename(out).match(/^turn-(\d+)/)[1]);
const key = path.join(root, name + "." + turn);
if (fs.existsSync(key + ".drain")) process.on("SIGTERM", () => {});
fs.writeFileSync(path.join(root, "runners", String(process.ppid)), "");
const prompt = fs.readFileSync(0, "utf8");
const inputs = [...prompt.matchAll(/^\s*Full file \(lossless\): (.+)$/gm)]
  .map(m => fs.readFileSync(m[1], "utf8"));
fs.writeFileSync(key + ".tmp", JSON.stringify({ args, prompt, inputs, cwd: process.cwd() }));
fs.renameSync(key + ".tmp", key + ".input");
const emit = event => console.log(JSON.stringify(event));
emit({ type: "thread.started", thread_id: "thread-" + name });
const end = Date.now() + 15000;
while (fs.existsSync(key + ".hold") && !fs.existsSync(path.join(root, "cleanup"))) {
  if (Date.now() >= end) throw new Error("Mock turn was never released: " + key);
  await delay(10);
}
const text = fs.existsSync(key + ".reply") ? fs.readFileSync(key + ".reply", "utf8") : name + " T" + turn + "\n";
const stale = fs.existsSync(key + ".stale");
const output = stale ? "Earlier commentary\nVERDICT: PASS\n" : text;
if (stale) emit({ type: "item.completed", item: { id: "draft", type: "agent_message", phase: "commentary", text: output } });
fs.writeFileSync(out, output);
emit({ type: "item.completed", item: { id: "answer", type: "agent_message", phase: "final_answer", text } });
emit({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } });
`;

async function until(check, label, timeout = 8000) {
  const end = performance.now() + timeout;
  do {
    const value = check();
    if (value) return value;
    await delay(15);
  } while (performance.now() < end);
  assert.fail(`Timed out waiting for ${label}`);
}

// Install a one-shot preload in the detached runner launched by start().
// Neither the mock CLI nor later runners inherit the fault.
function withRunnerFault(source, start) {
  const previous = process.env.NODE_OPTIONS;
  const preload = `
    import fs from "node:fs";
    import path from "node:path";
    delete process.env.NODE_OPTIONS;
    const root = process.env.CODEX_SWARM_DATA_DIR;
    ${source}
  `;
  try {
    process.env.NODE_OPTIONS = `--import=data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`;
    return start();
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
}

function scenario(title, run) {
  scenarios.set(title, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v04-"));
    const cwd = path.join(dir, "work");
    const bin = path.join(dir, "mock-codex.mjs");
    const env = process.env;
    try {
      fs.mkdirSync(cwd);
      fs.mkdirSync(path.join(dir, "runners"));
      fs.writeFileSync(bin, mockCli, { mode: 0o755 });
      process.env = {
        ...env, CODEX_BIN: bin, CODEX_HOME: dir, CODEX_SWARM_DATA_DIR: dir,
        CODEX_SWARM_MAX_CONCURRENT: "24", CODEX_SWARM_MAX_RETRIES: "2", CODEX_SWARM_RETRY_BASE_MS: "0",
        GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
      };
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete process.env[key];
      assert.equal(resolveCodexBin(), bin);
      const swarm = title => createSwarm(dir, {
        title, cwd, defaultQualityProfile: "deep", defaultReasoningEffort: "xhigh",
      }).swarmId;
      const swarmId = swarm(title);
      const file = (name, turn, suffix) => path.join(workerDir(dir, swarmId, name), `turn-${turn}.${suffix}`);
      const key = (name, turn) => path.join(dir, `${name}.${turn}`);
      const start = options => createPipeline(dir, { swarmId, ...options });
      // No tick in polling helpers. Only the production runner may advance the DAG.
      const snapshot = pipe => getPipeline(dir, pipe.swarmId, pipe.pipelineId);
      async function finish(pipe, expected = "completed") {
        const result = await until(() => {
          const current = snapshot(pipe);
          return current.status !== "running" && current;
        }, pipe.pipelineId);
        assert.equal(result.status, expected, JSON.stringify(result.nodes.map(n => [n.id, n.state, n.error])));
        return result.nodes;
      }
      await run({
        dir, cwd, swarm, swarmId, file, start, snapshot, finish, key,
        meta: name => path.join(workerDir(dir, swarmId, name), "meta.json"),
        tick: pipe => tickPipeline(dir, swarmId, pipe.pipelineId),
        input: (name, turn = 1) => json(key(name, turn) + ".input"),
        hold: (name, turn = 1) => fs.writeFileSync(key(name, turn) + ".hold", ""),
        release: (name, turn = 1) => fs.unlinkSync(key(name, turn) + ".hold"),
        reply: (name, turn, text) => fs.writeFileSync(key(name, turn) + ".reply", text),
        arrived: (name, turn = 1) => until(() => fs.existsSync(key(name, turn) + ".input"), `${name} T${turn} CLI`),
        spec: (name, turn = 1) => json(file(name, turn, "spec.json")),
        artifact: id => read(resolveArtifact(dir, swarmId, id).readablePath),
      });
    } finally {
      try {
        // A runner can still be posting to the board or waking another swarm
        // after terminal meta is visible. Drain it before deleting its files.
        fs.writeFileSync(path.join(dir, "cleanup"), "");
        await until(() => !listGlobalRunningWorkers(dir).length &&
          !fs.readdirSync(path.join(dir, "runners")).some(runnerActive), "detached runners to exit");
      } finally {
        process.env = env;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
}

test("P2-05 retry jitter spreads deterministic samples across the entire delay interval", () => {
  // Evaluate the private pure helper without starting worker-runner's main().
  const source = read(path.join(PLUGIN_ROOT, "server/worker-runner.mjs"));
  const helper = source.match(/^function computeRetryDelayMs\([^)]*\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(helper);
  let sample = 0;
  const math = Object.create(Math);
  math.random = () => sample;
  const retry = vm.runInNewContext(`(${helper})`, { Math: math, process: { env: {} } });
  const buckets = Array(10).fill(0);
  let atMinimum = 0;
  for (let i = 0; i < 3000; i++) {
    sample = i / 3000;
    const ms = retry(1);
    assert.ok(Number.isInteger(ms) && ms >= 1000 && ms < 3000);
    if (ms === 1000) atMinimum++;
    buckets[Math.floor((ms - 1000) / 200)]++;
  }
  assert.deepEqual(buckets, Array(10).fill(300));
  assert.ok(atMinimum <= 2, `${atMinimum} retries clustered at 1000ms`);
});

test("verdict grammar accepts one exact marker with evidence", () => {
  for (const verdict of ["PASS", "REVISE"]) {
    for (const text of [`evidence\nVERDICT: ${verdict}`, `\uFEFFVERDICT: ${verdict}\r\n\r\nevidence\r\n`,
      `\uFEFFevidence\r\nVERDICT: ${verdict}  \n\n`]) {
      assert.deepEqual(parseWorkerVerdict(text), { valid: true, verdict, reason: null });
    }
  }
  for (const text of [null, "", "no marker", "VERDICT: PASS", "\uFEFF\nVERDICT: REVISE\n  ",
    "reason\nVERDICT: PASS\nVERDICT: PASS", "VERDICT: PASS\nreason\nVERDICT: REVISE",
    "quoted verdict: pass\nVERDICT: PASS", "reason\nverdict: PASS", "reason\nVERDICT: revise",
    "reason\nVERDICT: PASS\nafterword", "reason\n**VERDICT: PASS**"]) {
    const result = parseWorkerVerdict(text);
    assert.equal(result.valid, false, String(text));
    assert.equal(result.verdict, null);
    assert.ok(result.reason);
  }
});

scenario("P1-08 and P2 merge check handles renames and publishes patches only for stable comparisons", f => {
  const git = (cwd, ...args) => execFileSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8" });
  const write = (cwd, file, text) => fs.writeFileSync(path.join(cwd, file), text);
  const main = f.cwd;
  git(main, "init", "-q");
  git(main, "config", "user.name", "Swarm Test");
  git(main, "config", "user.email", "test@example.invalid");
  write(main, "old name.txt", "original\n");
  write(main, "other.txt", "baseline\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "base");
  const primary = () => ({
    head: git(main, "rev-parse", "HEAD").trim(), status: git(main, "status", "--porcelain=v2", "-z"),
    index: digest(fs.readFileSync(path.join(main, ".git/index"))),
    files: fs.readdirSync(main).filter(n => n !== ".git").sort().map(n => [n, read(path.join(main, n))]),
  });
  const before = primary();
  const { dir, swarmId } = f;
  const [left, right] = ["left", "right"].map(name => {
    const workspace = prepareManagedWorktree({ dataDir: dir, swarmId, name, baseCwd: main });
    writeJsonAtomic(path.join(workerDir(dir, swarmId, name), "meta.json"), {
      name, swarmId, status: "waiting", workspace, turnCount: 1,
    });
    return workspace.actualCwd;
  });
  git(left, "mv", "old name.txt", "new name.txt");
  git(left, "commit", "-qm", "rename");
  write(left, "stage.txt", "staged\n");
  git(left, "add", "stage.txt");
  write(left, "extra.txt", "untracked only\n");
  write(right, "other.txt", "changed\n");
  const clean = runMergeCheck(dir, { swarmId });
  assert.equal(clean.status, "clean");
  assert.equal(clean.complete, true);
  assert.deepEqual(clean.independentGroups, [["left", "right"]]);
  assert.deepEqual(clean.workers[0].committedPaths.sort(), ["new name.txt", "old name.txt"]);
  assert.deepEqual(clean.workers[0].stagedPaths, ["stage.txt"]);
  assert.deepEqual(clean.workers[1].unstagedPaths, ["other.txt"]);
  // The second right metadata read is its post-collection check. Left has
  // already passed its own check, so only the final full-set scan catches it.
  const leftMeta = json(f.meta("left"));
  try {
    const stale = afterRead(f.meta("right"), 2, () => {
      writeJsonAtomic(f.meta("left"), { ...leftMeta, turnCount: 2, reservationId: "new", status: "running" });
    }, () => runMergeCheck(dir, { swarmId, emitPatches: true }));
    assert.deepEqual([stale.status, stale.complete, stale.changedWorkers], ["incomplete", false, ["left"]]);
    assert.deepEqual(stale.patches, []);
    assert.deepEqual(listSwarmArtifacts(dir, swarmId).filter(a => a.artifactId.startsWith("patch-")), []);
    assert.deepEqual(stale.independentGroups, []);
    assert.deepEqual(JSON.parse(f.artifact(stale.reportArtifactId)), stale);
  } finally {
    writeJsonAtomic(f.meta("left"), leftMeta);
  }
  write(right, "old name.txt", "modified rename source\n");
  write(right, "new name.txt", "untracked destination\n");
  const overlap = runMergeCheck(dir, { swarmId, emitPatches: true });
  assert.equal(overlap.status, "overlap");
  assert.deepEqual(overlap.overlaps, [{ a: "left", b: "right", paths: ["new name.txt", "old name.txt"], count: 2 }]);
  assert.deepEqual(overlap.manualReviewRequired.sort(), ["left", "right"]);
  assert.deepEqual(JSON.parse(f.artifact(overlap.reportArtifactId)), overlap);
  assert.equal(overlap.patches.length, 2);
  assert.deepEqual(listSwarmArtifacts(dir, swarmId).map(a => a.artifactId).filter(id => id.startsWith("patch-")).sort(),
    ["patch-left-t1", "patch-right-t1"]);
  for (const [i, cwd] of [left, right].entries()) {
    const patch = overlap.patches[i];
    const name = i ? "right" : "left";
    assert.equal(patch.artifactId, `patch-${name}-t1`);
    assert.equal(patch.includesUntracked, false);
    assert.deepEqual(patch.untrackedFiles, [i ? "new name.txt" : "extra.txt"]);
    const expected = git(cwd, "diff", "--binary", "--full-index", before.head, "--");
    assert.ok(expected.length);
    assert.equal(f.artifact(patch.artifactId), expected);
    assert.equal(patch.sha256, digest(expected));
    const snapshot = captureGitSnapshot(cwd, { provider: "managed", baseCommit: before.head });
    writeJsonAtomic(f.file(name, 1, "git.json"), snapshot);
  }
  const overview = getDashboardState(dir, { swarmId }).currentSwarm.worktreeOverview;
  assert.deepEqual([overview.checkoutCount, overview.overlapPathCount, overview.unmergedPathCount], [2, 2, 0]);
  assert.deepEqual(overview.overlaps.map(o => o.path).sort(), overlap.overlaps[0].paths);
  assert.deepEqual(primary(), before);
});

scenario("all six role contracts reach exec and resume with inherited settings", async ({ dir, swarmId, input, spec }) => {
  const presets = ["default", "research", "architect", "implement", "audit", "judge"];
  assert.deepEqual(Object.keys(WORKER_PRESETS).sort(), [...presets].sort());
  for (const preset of ["__proto__", "toString"]) {
    assert.throws(() => validatePreset(preset), /preset/i);
    assert.throws(() => spawnWorkers(dir, { swarmId, name: "bad", brief: "invalid", preset }), /preset/i);
    assert.ok(!fs.existsSync(workerDir(dir, swarmId, "bad")));
  }
  assert.throws(() => buildWorkerContract({ preset: "implement", verdictRequired: true }), /verdict/i);
  for (const turn of [1, 2]) {
    for (const name of presets) {
      if (turn === 1) spawnWorkers(dir, {
        swarmId, name, preset: name, brief: "Evaluate", sliceTarget: `slice-${name}`, isolatedContext: true,
        verdictRequired: ["audit", "judge"].includes(name), skipGitRepoCheck: true,
        ...(name === "research" && { qualityProfile: "exhaustive" }),
      });
      else sendToWorker(dir, { swarmId, name, message: "Continue" });
    }
    const result = await waitForWorkers(dir, { swarmId, names: presets, timeoutSec: 6 });
    assert.equal(result.timedOut, false);
    for (const w of result.workers) {
      const { name } = w;
      const { args, prompt } = input(name, turn);
      const s = spec(name, turn);
      const quality = name === "research" ? "exhaustive" : "deep";
      assert.equal(w.status, "waiting", w.error);
      assert.equal(w.turnCount, turn);
      assert.equal(s.preset, name);
      assert.equal(s.qualityProfile, quality);
      assert.equal(s.isolatedContext, true);
      assert.ok(args.includes("model_reasoning_effort=xhigh"));
      if (turn === 2) assertResume({ args }, name);
      else assert.notEqual(args[1], "resume");
      for (const marker of [WORKER_PRESETS[name], QUALITY_PROFILES[quality], `slice-${name}`, "[Handoff]"]) {
        assert.ok(prompt.includes(marker), `${name} T${turn} missing ${marker}`);
      }
      assert.equal(prompt.includes("[Quality Gate]"), ["audit", "judge"].includes(name));
    }
  }
});

scenario("verification retries with both immutable logs and releases only the accepted turn", async f => {
  const verifyCmd = [process.execPath, "-e", `
    const fs = require('node:fs');
    if (!fs.existsSync('checked')) {
      fs.writeFileSync('checked', '1');
      console.log('first stdout'); console.error('first stderr'); process.exitCode = 7;
    } else console.log('second stdout');`];
  f.hold("fix", 2);
  const pipe = f.start({ nodes: [node("fix", { verifyCmd }), node("ship", { dependsOn: ["fix"] })] });
  await f.arrived("fix", 2);
  assert.equal(f.snapshot(pipe).nodes[1].state, "pending");
  assert.ok(!fs.existsSync(f.file("ship", 1, "spec.json")));
  const output = stream => readWorkerOutput(f.dir, { swarmId: f.swarmId, name: "fix", turn: 1, stream }).content;
  const first = JSON.parse(output("verify"));
  assert.deepEqual([first.status, first.exitCode, first.pipelineId], ["failed", 7, pipe.pipelineId]);
  assert.equal(first.reservationId, f.spec("fix").reservationId);
  const revision = f.spec("fix", 2);
  assert.equal(revision.action, "resume");
  assertResume(f.input("fix", 2), "fix");
  assert.deepEqual(revision.verifyCmd, verifyCmd);
  assert.deepEqual(revision.attachments.map(a => a.artifactId).sort(), ["verify-fix-t1-err", "verify-fix-t1-out"]);
  assert.deepEqual(f.input("fix", 2).inputs.sort(), ["first stderr\n", "first stdout\n"]);
  for (const [stream, id, expected] of [["verify-stdout", first.stdoutArtifactId, "first stdout\n"],
    ["verify-stderr", first.stderrArtifactId, "first stderr\n"]]) {
    assert.equal(output(stream), expected);
    assert.equal(f.artifact(id), expected);
  }
  f.release("fix", 2);
  const [fix, ship] = await f.finish(pipe);
  assert.deepEqual([fix.verifyRevisions, fix.completedTurn, fix.lastVerify.status, ship.state], [1, 2, "passed", "succeeded"]);
  assert.equal(json(f.file("fix", 2, "result.json")).verifyStatus, "passed");
  assert.deepEqual(f.input("ship").inputs, ["fix T2\n"]);
});

scenario("verification exhaustion blocks descendants", async f => {
  const pipe = f.start({ nodes: [
    node("broken", { verifyCmd: [process.execPath, "-e", "process.exitCode = 9"], maxRevisions: 1 }),
    node("blocked", { dependsOn: ["broken"] }),
  ] });
  const [broken, blocked] = await f.finish(pipe, "failed");
  assert.deepEqual([broken.state, broken.errorCode, broken.turn, broken.verifyRevisions], ["failed", "VERIFY_EXHAUSTED", 2, 1]);
  assert.deepEqual([blocked.state, blocked.attempt], ["blocked", 0]);
});

scenario("P0-01 stale PASS output cannot override a REVISE or empty final answer", async f => {
  const cases = [
    ["conflict", "Missing tests\nVERDICT: REVISE", /conflicts with -o/i],
    ["empty", "", /empty final answer/i],
  ];
  const nodes = cases.flatMap(([name, answer]) => {
    f.reply(name, 1, answer);
    fs.writeFileSync(f.key(name, 1) + ".stale", "");
    return [node(`author-${name}`), node(name, { reviewOf: `author-${name}` }),
      node(`after-${name}`, { dependsOn: [`author-${name}`] })];
  });
  const result = await f.finish(f.start({ nodes }), "failed");
  for (const [name, answer, error] of cases) {
    const messages = read(f.file(name, 1, "events.jsonl")).trim().split("\n").map(JSON.parse)
      .filter(e => e.item?.type === "agent_message").map(e => e.item);
    assert.match(messages[0].text, /VERDICT: PASS/);
    assert.deepEqual([messages[1].phase, messages[1].text], ["final_answer", answer]);
    const critic = result.find(n => n.id === name);
    assert.deepEqual([critic.state, critic.errorCode, critic.lastVerdict], ["failed", "WORKER_FAILED", null]);
    assert.match(critic.error, error);
    assert.equal(json(f.file(name, 1, "result.json")).outcome, "failed");
    assert.throws(() => resolveArtifact(f.dir, f.swarmId, `report-${name}-t1`),
      /has no successful terminal result \(failed\)/);
    const failed = resolveWorkerReport(f.dir, f.swarmId, { name, turn: 1, allowFailed: true });
    assert.equal(failed.outcome, "failed");
    assert.match(read(failed.readablePath), error);
    assert.doesNotMatch(read(failed.readablePath), /VERDICT: PASS/);
    assert.equal(result.find(n => n.id === `author-${name}`).state, "failed");
    assert.equal(result.find(n => n.id === `after-${name}`).state, "blocked");
    assert.ok(!fs.existsSync(f.file(`after-${name}`, 1, "spec.json")));
  }
});

scenario("P0-02, P1-01 and B2-P1-05 protect the real owner and allow revision despite a pending namesake", async f => {
  // Put the verdict beyond both the board preview and the worker summary.
  const critique = "Missing evidence.\n".repeat(100) + "VERDICT: REVISE\n";
  f.reply("critic", 1, critique);
  f.reply("critic", 2, "Verified the correction.\nVERDICT: PASS\n");
  f.hold("critic", 1);
  f.hold("critic", 2);
  f.hold("consumer");
  f.hold("long");
  let other;
  const pipe = f.start({ nodes: [
    node("author", { verifyCmd: [process.execPath, "-e", "console.log('checked')"] }),
    node("critic", { reviewOf: "author" }),
    // An author-only dependency must still wait for the critic.
    node("consumer", { dependsOn: ["author"] }),
  ] });
  for (const turn of [1, 2]) {
    await f.arrived("critic", turn);
    const [author, critic, consumer] = f.snapshot(pipe).nodes;
    assert.deepEqual([author.state, author.candidateTurn, author.completedTurn], ["awaiting_review", turn, null]);
    assert.deepEqual([author.lastVerify.turn, author.lastVerify.status], [turn, "passed"]);
    if (turn === 1) {
      other = f.start({ name: "Q", nodes: [
        node("long"), node("author", { dependsOn: ["long"] }), node("other-critic", { reviewOf: "author" }),
      ] });
      await f.arrived("long");
    }
    const pending = f.snapshot(other).nodes[1];
    assert.deepEqual([pending.state, pending.attempt, pending.turn, pending.reservationId], ["pending", 0, null, null]);
    assert.equal(f.spec("author", turn).pipelineRef.pipelineId, pipe.pipelineId);
    assert.equal(f.spec("author", turn).reservationId, author.reservationId);
    const dashboard = getDashboardState(f.dir, { swarmId: f.swarmId });
    assert.equal(dashboard.fleetStats.awaitingReview, 1);
    const row = dashboard.currentSwarm.workers.find(w => w.name === "author");
    assert.deepEqual([row.canResume, row.resumeBlockedReason], [false, "PIPELINE_OWNED"]);
    for (const options of [{}, { pipelineRef: row.pipelineRef, dispatchId: author.dispatchId }]) {
      assert.throws(() => sendToWorker(f.dir, {
        swarmId: f.swarmId, name: "author", message: "Manual edit", ...options,
      }), { code: "PIPELINE_OWNED" });
    }
    assert.equal(json(f.meta("author")).turnCount, turn);
    assert.ok(!fs.existsSync(f.file("author", turn + 1, "spec.json")));
    const posts = readBoard(f.dir, f.swarmId).filter(p => p.from === "author");
    assert.deepEqual(posts.map(p => p.kind), Array(turn).fill("candidate"));
    assert.equal(posts.at(-1).handoff.sha256, author.reportSha256);
    assert.equal(consumer.state, "pending");
    assert.ok(!fs.existsSync(f.file("consumer", 1, "spec.json")));
    const reviewer = f.spec("critic", turn);
    assert.deepEqual([reviewer.preset, reviewer.sandbox, reviewer.verdictRequired], ["audit", "read-only", true]);
    assert.equal(reviewer.action, turn === 1 ? "exec" : "resume");
    assert.deepEqual(f.input("critic", turn).inputs, [`author T${turn}\n`]);
    assert.equal(critic.reviewInput.sha256, author.reportSha256);
    assert.equal(critic.reviewInput.turn, turn);
    if (turn === 2) {
      assert.equal(f.spec("author", 2).action, "resume");
      assertResume(f.input("author", 2), "author");
      assertResume(f.input("critic", 2), "critic");
      assert.deepEqual(f.input("author", 2).inputs, [critique]);
      assert.deepEqual([author.lastVerdict, author.reviewRevisions, critic.reviewRounds], ["REVISE", 1, 1]);
    }
    f.release("critic", turn);
  }
  // The first observable downstream dispatch must already include both successes.
  await until(() => {
    const [a, c, d] = f.snapshot(pipe).nodes;
    assert.equal(a.state === "succeeded", c.state === "succeeded");
    if (d.state === "pending") return false;
    for (const n of [a, c]) {
      assert.deepEqual([n.state, n.completedTurn, n.lastVerdict, n.reviewRounds], ["succeeded", 2, "PASS", 2]);
    }
    return true;
  }, "joint release of author and critic");
  await f.arrived("consumer");
  assert.deepEqual(f.input("consumer").inputs, ["author T2\n"]);
  assert.doesNotMatch(f.input("consumer").prompt, /author T1|Missing evidence/);
  f.release("consumer");
  assert.equal((await f.finish(pipe))[2].state, "succeeded");
  f.tick(pipe);
  for (const name of ["author", "critic"]) {
    const posts = readBoard(f.dir, f.swarmId).filter(p => p.from === name);
    assert.deepEqual(posts.map(p => [p.kind, p.turn]), [["candidate", 1], ["candidate", 2], ["report", 2]]);
    assert.equal(posts.at(-1).handoff.artifactId, `report-${name}-t2`);
  }
  assert.equal(f.snapshot(other).nodes[1].state, "pending");
  assert.equal(getDashboardState(f.dir, { swarmId: f.swarmId }).currentSwarm.workers.find(w => w.name === "author").canResume, true);
  cancelPipeline(f.dir, { swarmId: f.swarmId, pipelineId: other.pipelineId });
  f.release("long");
  await f.finish(other, "cancelled");
});

scenario("P1-01 and P1-07 sibling cannot see a pending candidate and critic uses the shared author cwd", async f => {
  const cwd = path.join(f.cwd, "custom checkout");
  fs.mkdirSync(cwd);
  const review = node("review", { reviewOf: "writer", verifyCmd: [process.execPath, "-e", "console.log('checked')"] });
  assert.throws(() => f.start({ nodes: [node("writer", { worktree: true, worktreeStrategy: "codex" }), review] }),
    /worktreeStrategy.*codex/i);
  assert.ok(!fs.existsSync(f.meta("writer")));
  f.reply("writer", 1, "UNACCEPTED_DRAFT\n");
  f.reply("review", 1, "Checked work\nVERDICT: PASS");
  f.hold("sibling");
  const pipe = f.start({ maxParallel: 1, nodes: [node("writer", { cwd }), node("sibling"), review] });
  await f.arrived("sibling");
  const [writer, sibling, critic] = f.snapshot(pipe).nodes;
  assert.deepEqual([writer.state, sibling.state, critic.state], ["awaiting_review", "running", "ready"]);
  const posts = readBoard(f.dir, f.swarmId);
  const candidate = posts.find(p => p.from === "writer" && p.kind === "candidate");
  assert.ok(candidate.seq < posts.find(p => p.to === "sibling" && p.kind === "brief").seq);
  assert.equal(f.spec("sibling").isolatedContext, false);
  const { prompt, inputs } = f.input("sibling");
  assert.deepEqual(inputs, []);
  assert.doesNotMatch(prompt, /UNACCEPTED_DRAFT|writer -> coordinator/);
  assert.ok(!prompt.includes(candidate.handoff.path));
  f.release("sibling");
  const accepted = await f.finish(pipe);
  assert.equal(accepted[2].lastVerify.status, "passed");
  assert.equal(f.spec("review").cwd, cwd);
  assert.equal(fs.realpathSync(f.input("review").cwd), fs.realpathSync(cwd));
  assert.deepEqual(f.input("review").inputs, ["UNACCEPTED_DRAFT\n"]);
  for (const name of ["writer", "review"]) {
    await until(() => readBoard(f.dir, f.swarmId).some(p => p.from === name && p.kind === "report"), `${name} accepted report`);
    const deliveries = readBoard(f.dir, f.swarmId).filter(p => p.from === name);
    assert.deepEqual(deliveries.map(p => p.kind), ["candidate", "report"]);
    assert.equal(deliveries[1].handoff.sha256, deliveries[0].handoff.sha256);
  }
});

scenario("B2-P1-03 rejected judge and critic reports block only their branches and stay out of sibling prompts", async f => {
  f.reply("strict", 1, "Still broken\nVERDICT: REVISE");
  f.reply("ambiguous", 1, "VERDICT: PASS\nConflicting evidence\nVERDICT: REVISE");
  f.reply("judge", 1, "Rejected judgment with no marker");
  f.hold("b");
  const pipe = f.start({ maxParallel: 1, nodes: [
    node("a"), node("strict", { reviewOf: "a", maxReviewRounds: 1 }), node("after-a", { dependsOn: ["a"] }),
    node("b"), node("ambiguous", { reviewOf: "b" }), node("after-b", { dependsOn: ["b"] }),
    node("judge", { preset: "judge", verdictRequired: true }), node("after-judge", { dependsOn: ["judge"] }),
    node("independent"),
  ] });
  // Inspect the next ordinary worker as soon as the first review fails,
  // before later board entries can push any leaked verdict out of context.
  await f.arrived("b");
  assert.equal(f.snapshot(pipe).nodes[1].errorCode, "REVIEW_EXHAUSTED");
  assert.doesNotMatch(f.input("b").prompt, /Still broken/);
  f.release("b");
  await f.arrived("judge");
  assert.doesNotMatch(f.input("judge").prompt, /Still broken|Conflicting evidence/);
  const nodes = await f.finish(pipe, "failed");
  for (const [i, code] of [[0, "REVIEW_EXHAUSTED"], [3, "INVALID_VERDICT"]]) {
    for (const n of nodes.slice(i, i + 2)) assert.deepEqual([n.state, n.errorCode, n.turn], ["failed", code, 1]);
    assert.deepEqual([nodes[i + 2].state, nodes[i + 2].attempt], ["blocked", 0]);
  }
  assert.deepEqual([nodes[6].errorCode, nodes[7].state], ["INVALID_VERDICT", "blocked"]);
  assert.equal(nodes.at(-1).state, "succeeded");
  const board = readBoard(f.dir, f.swarmId);
  const sibling = board.find(p => p.to === "independent" && p.kind === "brief");
  const { prompt, inputs } = f.input("independent");
  assert.equal(f.spec("independent").isolatedContext, false);
  assert.deepEqual(inputs, []);
  assert.doesNotMatch(prompt, /Rejected judgment|Still broken|Conflicting evidence/);
  for (const name of ["judge", "ambiguous", "strict"]) {
    const posts = board.filter(p => p.from === name);
    assert.deepEqual(posts.map(p => p.kind), ["candidate"]);
    assert.ok(posts[0].seq < sibling.seq);
    assert.ok(!prompt.includes(posts[0].handoff.path));
  }
});

scenario("Best-of-N with an earlier peer report and full Unicode inputs for the judge", async f => {
  const tasks = ["first approach", "second approach", "third approach"];
  const reports = tasks.map((_, i) => `PEER_RESULT_${i}\n${"多轮🚀".repeat(3000)}\nEND_${i}\n`);
  reports.forEach((text, i) => f.reply(`choice-${i + 1}`, 1, text));
  appendBoardPost(f.dir, f.swarmId, { from: "prior", kind: "report", body: "PRIVATE_PEER_REPORT" });
  appendBoardPost(f.dir, f.swarmId, { from: "coordinator", kind: "decision", body: "PUBLIC_CRITERIA" });
  f.hold("choice-2");
  f.reply("select", 1, "Choice 2 meets the criteria.\nVERDICT: PASS\n");
  const pipe = f.start({
    maxParallel: 2,
    fanOut: { prefix: "choice", tasks, brief: "Propose", isolatedContext: true, skipGitRepoCheck: true },
    reduce: node("select", { verdictRequired: true }),
  });
  await f.arrived("choice-3");
  const posts = readBoard(f.dir, f.swarmId);
  const first = posts.find(p => p.from === "choice-1" && p.kind === "report");
  assert.ok(first.seq < posts.find(p => p.to === "choice-3" && p.kind === "brief").seq);
  assert.ok(!fs.existsSync(f.file("select", 1, "spec.json")));
  f.release("choice-2");
  const nodes = await f.finish(pipe);
  for (const [i, task] of tasks.entries()) {
    const { inputs, prompt } = f.input(`choice-${i + 1}`);
    assert.deepEqual(inputs, []);
    assert.ok(prompt.includes(task) && prompt.includes("PUBLIC_CRITERIA"));
    assert.doesNotMatch(prompt, /PRIVATE_PEER_REPORT|PEER_RESULT_|FULL REPORT \(/);
  }
  assert.equal(nodes.at(-1).preset, "judge");
  assert.equal(nodes.at(-1).lastVerdict, "PASS");
  await until(() => readBoard(f.dir, f.swarmId).some(p => p.from === "select" && p.kind === "report"), "judge publication");
  assert.deepEqual(readBoard(f.dir, f.swarmId).filter(p => p.from === "select").map(p => p.kind), ["candidate", "report"]);
  assert.deepEqual(f.input("select").inputs, reports);
  const attachments = f.spec("select").attachments;
  assert.deepEqual(attachments.map(a => a.sha256), reports.map(digest));
  assert.deepEqual(attachments.map(a => a.bytes), reports.map(r => Buffer.byteLength(r)));
});

function mcp(dir, name, args) {
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const response = JSON.parse(execFileSync(process.execPath, [path.join(PLUGIN_ROOT, "server/mcp-server.mjs"), "--data-dir", dir], {
    input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 4000,
  }));
  assert.equal(response.result.isError, false, response.result.content[0].text);
  return response.result;
}

scenario("MCP queueIfBusy wakes across swarms and enforces maxParallel even with spare capacity", async f => {
  process.env.CODEX_SWARM_MAX_CONCURRENT = "3";
  const other = f.swarm("other");
  for (const name of ["holder-1", "holder-2", "batch-1", "batch-2", "batch-3"]) f.hold(name);
  const { workers } = spawnWorkers(f.dir, {
    swarmId: f.swarmId, name: "holder", n: 2, brief: "Occupy two slots", skipGitRepoCheck: true,
  });
  await Promise.all(workers.map(w => f.arrived(w.name)));
  const pipe = mcp(f.dir, "swarm_spawn", {
    swarmId: other, name: "batch", brief: "Run", n: 3, queueIfBusy: true, maxParallel: 2, skipGitRepoCheck: true,
  }).structuredContent;
  assert.deepEqual([pipe.swarmId, pipe.started, pipe.queued, pipe.maxParallel], [other, 1, 2, 2]);
  await f.arrived("batch-1");
  const dashboard = () => getDashboardState(f.dir, { swarmId: other });
  const full = dashboard();
  assert.deepEqual(names(full.fleet), ["batch-1", "holder-1", "holder-2"]);
  assert.deepEqual(full.queue.map(q => q.reason), ["global_capacity", "global_capacity"]);
  assert.equal(full.fleetStats.queued, 2);
  // No wait/status/tick calls while waiting for the other swarm's runner.
  f.release("holder-1");
  f.release("holder-2");
  await f.arrived("batch-2");
  await until(() => workers.every(w => !runnerActive(w.runnerPid)), "both cross-swarm wakeups");
  assert.deepEqual(names(dashboard().fleet), ["batch-1", "batch-2"]);
  assert.equal(f.snapshot(pipe).nodes[2].queueReason, "max_parallel");
  f.release("batch-1");
  await f.arrived("batch-3");
  assert.deepEqual(names(dashboard().fleet), ["batch-2", "batch-3"]);
  f.release("batch-2");
  f.release("batch-3");
  assert.deepEqual((await f.finish(pipe)).map(n => n.attempt), [1, 1, 1]);
  assert.equal(dashboard().fleetStats.occupied, 0);
});

// Inject a concurrent change just after a specific synchronous read. Restore
// immediately, including when the operation throws. No production hooks needed.
function afterRead(file, nth, inject, operation) {
  const original = fs.readFileSync;
  let count = 0;
  try {
    fs.readFileSync = function (target, ...args) {
      const value = original(target, ...args);
      if (target === file && ++count === nth) inject();
      return value;
    };
    const result = operation();
    assert.ok(count >= nth, `Injection point not reached for ${file}`);
    return result;
  } finally {
    fs.readFileSync = original;
  }
}

scenario("P1-02 explicit turn and artifact ID reject a provisional -o file, including during verification", async f => {
  const { dir, swarmId } = f;
  const name = "provisional";
  const last = f.file(name, 1, "last.md");
  const holdVerify = path.join(f.cwd, "hold-verify");
  fs.writeFileSync(holdVerify, "");
  f.hold(name);
  spawnWorkers(dir, {
    swarmId, name, brief: "Verify before publishing", skipGitRepoCheck: true,
    verifyCmd: [process.execPath, "-e", `
      const fs = require("node:fs");
      while (fs.existsSync("hold-verify") && !fs.existsSync("../cleanup"))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    `], verifyTimeoutSec: 4,
  });
  await f.arrived(name);
  fs.writeFileSync(last, "temporary output");
  function assertUncommitted() {
    assert.equal(json(f.meta(name)).status, "running");
    assert.ok(fs.statSync(last).size > 0);
    assert.ok(!fs.existsSync(f.file(name, 1, "handoff.json")));
    for (const allowFailed of [false, true]) {
      assert.throws(() => resolveWorkerReport(dir, swarmId, { name, turn: 1, allowFailed }), /still running/);
    }
    assert.throws(() => resolveArtifact(dir, swarmId, "report-provisional-t1"), /still running/);
  }
  assertUncommitted();
  f.release(name);
  await until(() => json(f.meta(name)).verifyStatus === "running", "verification in progress");
  assertUncommitted();
  fs.unlinkSync(holdVerify);
  await until(() => json(f.meta(name)).status === "waiting", "committed report");
  assert.equal(resolveWorkerReport(dir, swarmId, { name, turn: 1 }).outcome, "succeeded");
  assert.equal(f.artifact("report-provisional-t1"), "provisional T1\n");
});

scenario("B2-P1-04 interrupted v3 handoff stays ineligible after recovery and a real second turn", async f => {
  const { dir, swarmId } = f;
  const name = "interrupted";
  const ref = { name, turn: 1 };
  const artifactId = `report-${name}-t1`;
  const receipt = f.file(name, 1, "result.json");
  const options = { name, swarmId, brief: "Deliver", skipGitRepoCheck: true };
  f.reply(name, 1, "UNCOMMITTED_T1");
  const { workers: [first] } = withRunnerFault(`
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(to) === "turn-1.result.json") throw new Error("Injected receipt interruption");
      return rename(from, to);
    };
  `, () => spawnWorkers(dir, options));
  await until(() => !runnerActive(first.runnerPid), "interrupted runner exit");
  assert.equal(f.spec(name).schemaVersion, 3);
  assert.match(read(f.file(name, 1, "stderr.log")), /Injected receipt interruption/);
  const published = json(f.file(name, 1, "handoff.json"));
  assert.equal(published.outcome, "succeeded");
  assert.equal(read(published.objectAbsPath), "UNCOMMITTED_T1");
  assert.ok(!fs.existsSync(receipt));

  function assertHidden(reason) {
    assert.throws(() => resolveWorkerReport(dir, swarmId, ref), reason);
    assert.throws(() => resolveArtifact(dir, swarmId, artifactId), reason);
    const dashboard = getDashboardState(dir, { swarmId }).currentSwarm;
    assert.ok(!dashboard.artifacts.some(a => a.artifactId === artifactId));
    assert.ok(!listSwarmArtifacts(dir, swarmId).some(a => a.artifactId === artifactId));
    assert.notEqual(dashboard.workers[0].reportArtifactId, artifactId);
  }
  assertHidden(/still running/);
  assert.equal(reconcileWorker(dir, swarmId, name).status, "failed");
  const recovered = json(receipt);
  assert.deepEqual([recovered.turn, recovered.reservationId, recovered.outcome], [1, first.reservationId, "failed"]);
  assertHidden(/terminal result/);

  f.hold(name, 2);
  spawnWorkers(dir, options);
  await f.arrived(name, 2);
  assertHidden(/terminal result/);
  assert.throws(() => resolveWorkerReport(dir, swarmId, name), /terminal result/);
  // Also cover pre-fix recovery data with no receipt at all, plus a receipt
  // carrying the right report bytes but the wrong reservation.
  fs.unlinkSync(receipt);
  assertHidden(/missing or invalid terminal result/);
  writeJsonAtomic(receipt, {
    ...recovered, outcome: "succeeded", reportArtifactId: artifactId, reportSha256: published.sha256,
    reservationId: f.spec(name, 2).reservationId,
  });
  assertHidden(/mismatched terminal result/);
  writeJsonAtomic(receipt, recovered);
  f.release(name, 2);
  await until(() => json(f.meta(name)).status === "waiting", "successful T2");
  assertHidden(/terminal result/);
  assert.equal(resolveWorkerReport(dir, swarmId, name).turn, 2);
  const current = getDashboardState(dir, { swarmId }).currentSwarm;
  assert.deepEqual(current.artifacts.map(a => a.artifactId), [`report-${name}-t2`]);
  assert.equal(current.workers[0].reportArtifactId, `report-${name}-t2`);
});

scenario("P1-03 MCP any reports first-tick completions and explicit already-finished triggers", async f => {
  // Replay the snapshot between a real terminal commit and its first tick.
  f.hold("slow");
  f.hold("done");
  const pipe = f.start({ nodes: [node("done"), node("slow")] });
  await f.arrived("done");
  const pid = json(f.meta("done")).runnerPid;
  f.release("done");
  await until(() => !runnerActive(pid), "first worker's completion tick");
  assert.equal(f.snapshot(pipe).nodes[0].state, "succeeded");
  assert.equal(pipe.nodes[0].state, "running");
  writeJsonAtomic(pipelinePath(f.dir, f.swarmId, pipe.pipelineId), pipe);
  const wait = options => mcp(f.dir, "swarm_wait", {
    swarmId: f.swarmId, mode: "any", settleMs: 0, timeoutSec: 1, ...options,
  }).content[0].text;
  const first = wait({ pipelineId: pipe.pipelineId });
  assert.match(first, /Newly completed node\(s\): done/);
  const existing = wait({ pipelineId: pipe.pipelineId, ignoreAlreadyFinished: false });
  assert.doesNotMatch(existing, /Newly completed/);
  for (const text of [first, existing]) {
    assert.match(text, /BATCH READY/);
    assert.match(text, /Triggered node\(s\): done/);
    assert.match(text, /@done.*succeeded/);
    assert.doesNotMatch(text, /TIMED OUT/);
  }
  const direct = wait({ names: ["done", "slow"], ignoreAlreadyFinished: false });
  assert.match(direct, /BATCH READY \(1 finished, 1 still running\)/);
  assert.match(direct, /@done \[waiting\]/);
  assert.doesNotMatch(direct, /0 newly finished|TIMED OUT/);
  f.release("slow");
  await f.finish(pipe);
});

scenario("P1-03 any pins the original reservation when another turn starts between polls", async f => {
  const { dir, swarmId } = f;
  const file = f.meta("fast");
  const original = {
    name: "fast", swarmId, status: "running", turnCount: 1, runnerPid: process.pid,
    reservationId: "first", dispatchId: "dispatch-1",
  };
  try {
    writeJsonAtomic(file, original);
    const pending = waitForWorkers(dir, { swarmId, mode: "any", settleMs: 0, timeoutSec: 1 });
    writeJsonAtomic(f.file("fast", 1, "result.json"), {
      turn: 1, reservationId: "first", dispatchId: "dispatch-1", outcome: "succeeded", reportArtifactId: "report-fast-t1",
    });
    writeJsonAtomic(file, { ...original, turnCount: 2, reservationId: "second", dispatchId: "dispatch-2" });
    const batch = await pending;
    assert.equal(batch.timedOut, false);
    assert.deepEqual(batch.triggered.map(w => [w.turnCount, w.reservationId, w.reportArtifactId]), [[1, "first", "report-fast-t1"]]);
    assert.deepEqual(batch.stillRunning.map(w => [w.turnCount, w.reservationId]), [[2, "second"]]);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

scenario("P1-04 and B2-P1-01 cancellation retains capacity, commits killed and wakes both swarms without polling ticks", async f => {
  const { dir, swarmId } = f;
  process.env.CODEX_SWARM_MAX_CONCURRENT = "1";
  f.hold("draining");
  f.hold("next");
  f.hold("remote");
  fs.writeFileSync(f.key("draining", 1) + ".drain", "");
  const pipe = f.start({ maxParallel: 1, nodes: [node("draining"), node("next")] });
  await f.arrived("draining");
  const pid = json(f.meta("draining")).runnerPid;
  const remote = f.start({ swarmId: f.swarm("remote"), nodes: [node("remote")] });
  assert.equal(remote.nodes[0].queueReason, "global_capacity");
  const stopped = mcp(dir, "swarm_kill", { swarmId, name: "draining" });
  assert.deepEqual(stopped.structuredContent.killed, []);
  assert.deepEqual(stopped.structuredContent.cancelling, ["draining"]);
  assert.match(stopped.content[0].text, /cancelling=draining/);
  assert.equal(json(f.meta("draining")).status, "cancelling");
  assert.deepEqual(names(listGlobalRunningWorkers(dir)), ["draining"]);
  assert.equal(getDashboardState(dir, { swarmId }).fleetStats.occupied, 1);
  const [first, second] = f.snapshot(pipe).nodes;
  assert.deepEqual([first.state, second.state, second.queueReason], ["running", "ready", "max_parallel"]);
  assert.ok(!fs.existsSync(f.meta("next")));
  f.release("draining");
  await until(() => !runnerActive(pid), "cancelled runner exit");
  assert.equal(json(f.meta("draining")).status, "killed");
  const receipt = json(f.file("draining", 1, "result.json"));
  assert.equal(receipt.outcome, "killed");
  assert.equal(receipt.reservationId, first.reservationId);
  assert.equal(receipt.reportArtifactId, null);
  // Only one global slot. Accept either dispatch order but require both
  // starts to come from runner wakeups, with neither wait nor manual tick.
  const queued = ["next", "remote"];
  const started = await until(() => queued.find(name => fs.existsSync(f.key(name, 1) + ".input")), "first automatic wake");
  assert.deepEqual(names(listGlobalRunningWorkers(dir)), [started]);
  const remaining = queued.find(name => name !== started);
  f.release(started);
  await f.arrived(remaining);
  f.release(remaining);
  assert.deepEqual((await f.finish(pipe, "cancelled")).map(n => n.state), ["cancelled", "succeeded"]);
  assert.equal((await f.finish(remote))[0].attempt, 1);

  // Exercise immediate cancellation separately, since it triggers an MCP tick.
  writeJsonAtomic(f.meta("reserved"), {
    swarmId, name: "reserved", status: "starting", turnCount: 1, startedAt: new Date().toISOString(),
  });
  const immediate = mcp(dir, "swarm_kill", { swarmId, name: "reserved" });
  assert.deepEqual(immediate.structuredContent.killed, ["reserved"]);
  assert.match(immediate.content[0].text, /killed=reserved/);
});

scenario("B2-P1-02 runner persists .wake and retries budget and board timeouts without external ticks", async f => {
  // The first board acquisition posts the upstream completion. Only inject
  // faults during dispatch, starting with the first budget acquisition.
  const pipe = withRunnerFault(`
    const mkdir = fs.mkdirSync;
    const write = fs.writeFileSync;
    const locks = [".budget.lock", ".board.lock"];
    fs.mkdirSync = (file, ...args) => {
      if (path.basename(file) === locks[0]) {
        const lock = locks.shift();
        fs.appendFileSync(path.join(root, "trace"), lock + "\\n");
        throw Object.assign(new Error("Injected dispatch timeout " + lock), { code: "LOCK_TIMEOUT" });
      }
      return mkdir(file, ...args);
    };
    fs.writeFileSync = (file, ...args) => {
      const result = write(file, ...args);
      if (typeof file === "string" && path.basename(path.dirname(file)) === ".wake") {
        const pipeline = path.join(path.dirname(path.dirname(file)), path.basename(file) + ".json");
        const next = JSON.parse(fs.readFileSync(pipeline, "utf8")).nodes[1];
        fs.appendFileSync(path.join(root, "trace"), [file, next.state, next.queueReason].join(" ") + "\\n");
      }
      return result;
    };
  `, () => f.start({ nodes: [node("upstream"), node("successor", { dependsOn: ["upstream"] })] }));
  const [upstream, successor] = await f.finish(pipe);
  const wake = path.join(path.dirname(pipelinePath(f.dir, f.swarmId, pipe.pipelineId)), ".wake", pipe.pipelineId);
  assert.deepEqual(read(path.join(f.dir, "trace")).trim().split("\n"), [
    ".budget.lock", `${wake} ready lock_timeout`, ".board.lock", `${wake} ready lock_timeout`,
  ]);
  assert.ok(!fs.existsSync(wake));
  assert.deepEqual([upstream.state, successor.state, successor.attempt, successor.turn], ["succeeded", "succeeded", 1, 1]);
  assert.deepEqual(f.input("successor").inputs, ["upstream T1\n"]);
  assert.equal(readBoard(f.dir, f.swarmId).filter(p => p.to === "successor" && p.kind === "brief").length, 1);
});

scenario("P1-05 a contending process persists .wake and the lock holder dispatches the successor", async f => {
  f.hold("done");
  f.hold("successor");
  const pipe = f.start({ nodes: [node("done"), node("successor", { dependsOn: ["done"] })] });
  await f.arrived("done");
  const dir = path.dirname(pipelinePath(f.dir, f.swarmId, pipe.pipelineId));
  const wake = path.join(dir, ".wake", pipe.pipelineId);
  const file = f.meta("done");
  let marked = false;
  const updated = afterRead(file, 1, () => {
    // The owner already saw "running". Complete the real worker while
    // the owner holds the lock, then force a competing tick to time out.
    f.release("done");
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { tickPipeline } from "./server/pipeline.mjs";
      const [file, ...args] = process.argv.slice(1);
      while (JSON.parse(fs.readFileSync(file, "utf8")).status !== "waiting")
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      let now = Date.now();
      Date.now = () => now;
      Atomics.wait = () => { now += 6000; return "timed-out"; };
      tickPipeline(...args);
    `, file, f.dir, f.swarmId, pipe.pipelineId], { cwd: PLUGIN_ROOT, timeout: 2500 });
    marked = fs.existsSync(wake);
  }, () => f.tick(pipe));
  assert.equal(marked, true);
  assert.equal(fs.existsSync(wake), false);
  // Inspect the owner's own return value before a later tick could hide a lost wake.
  assert.deepEqual(updated.nodes.map(n => n.state), ["succeeded", "running"]);
  await f.arrived("successor");
  assert.deepEqual(f.input("successor").inputs, ["done T1\n"]);
  f.release("successor");
  assert.equal((await f.finish(pipe))[1].attempt, 1);
});

scenario("P1-06 two queued pipelines reuse a failed worker only under a fresh turn binding", async f => {
  const { dir, swarmId } = f;
  process.env.CODEX_SWARM_MAX_CONCURRENT = "1";
  const blocker = f.meta("busy");
  writeJsonAtomic(blocker, { name: "busy", swarmId, status: "running", runnerPid: process.pid });
  let first, second;
  try {
    [first, second] = ["first", "second"].map(name => f.start({ name, nodes: [node("same")] }));
    for (const pipe of [first, second]) {
      const [queued] = pipe.nodes;
      assert.equal(queued.queueReason, "global_capacity");
      assert.equal(queued.expectedTurn, null);
      assert.equal(queued.dispatchId, null);
    }
  } finally {
    fs.unlinkSync(blocker);
  }
  f.reply("same", 1, ""); // Fail the first turn and let its runner wake the second pipeline.
  f.hold("same", 2);
  f.tick(first);
  await f.arrived("same", 2);
  const [failed] = await f.finish(first, "failed");
  assert.deepEqual([failed.turn, failed.errorCode], [1, "WORKER_FAILED"]);
  const worker = json(f.meta("same"));
  const [owner] = f.snapshot(second).nodes;
  assert.deepEqual([owner.state, owner.turn, worker.turnCount], ["running", 2, 2]);
  assert.equal(worker.pipelineRef.pipelineId, second.pipelineId);
  assert.equal(worker.reservationId, owner.reservationId);
  assert.equal(worker.dispatchId, owner.dispatchId);
  assert.notEqual(owner.dispatchId, failed.dispatchId);
  f.release("same", 2);
  assert.equal((await f.finish(second))[0].completedTurn, 2);
  assert.deepEqual(listGlobalRunningWorkers(dir), []);
  // Independently verify the reservation guard even if the scheduler already
  // cleared stale intent before retrying the queued node.
  writeJsonAtomic(f.meta("stale"), { name: "stale", swarmId, turnCount: 1, status: "failed" });
  assert.throws(() => spawnWorkers(dir, {
    name: "stale", brief: "Old intent", swarmId, expectedTurn: 1, skipGitRepoCheck: true,
  }), { code: "EXECUTION_MISMATCH" });
  assert.ok(!fs.existsSync(f.file("stale", 2, "spec.json")));
});

scenario("a later successful turn cannot legitimize failed or empty historical reports", f => {
  const { dir, swarmId } = f;
  const name = "archive";
  writeJsonAtomic(path.join(workerDir(dir, swarmId, name), "meta.json"), { name, swarmId, status: "waiting", turnCount: 4 });
  // Older handoffs have no turn receipt. Vary outcome and byte count independently.
  for (const [turn, outcome, text] of [[1, "failed", ""], [2, "failed", "error"], [3, "succeeded", ""], [4, "succeeded", "ok"]]) {
    const lastMessageFile = f.file(name, turn, "last.md");
    fs.writeFileSync(lastMessageFile, text);
    publishWorkerReport({ dataDir: dir, swarmId, workerName: name, turn, lastMessageFile, outcome });
  }
  assert.equal(resolveWorkerReport(dir, swarmId, name).turn, 4);
  for (const turn of [1, 2, 3]) {
    assert.throws(() => resolveWorkerReport(dir, swarmId, { name, turn }), turn === 3 ? /empty/ : /failed/);
  }
  const explicit = resolveWorkerReport(dir, swarmId, { name, turn: 1, allowFailed: true });
  assert.deepEqual([explicit.outcome, explicit.bytes], ["failed", 0]);
});

scenario("incremental JSONL counts beyond the preview and isolates reused command IDs after retry", f => {
  const file = path.join(f.dir, "events.jsonl");
  const command = (type, id) => JSON.stringify({ type, item: { type: "command_execution", id, command: `echo ${id}` } });
  const lines = [];
  for (let i = 0; i < 135; i++) lines.push(command("item.started", i), command("item.completed", i));
  lines.push(command("item.started", "same"));
  fs.writeFileSync(file, lines.join("\n")); // No trailing newline before synthetic retry.
  const before = parseWorkerEvents(file, { maxCommands: 500 });
  assert.equal(before.commands.length, 120);
  assert.deepEqual([before.totalCommandCount, before.completedCommandCount, before.activeCommands.length], [136, 135, 1]);
  fs.appendFileSync(file, '\n{"type":"swarm.retry","attempt":1}\n');
  const after = parseWorkerEvents(file);
  assert.deepEqual(after.activeCommands, []);
  assert.equal(after.commands.at(-1).status, "interrupted");
  fs.appendFileSync(file, command("item.started", "same") + "\n" + command("item.completed", "same") + "\n");
  const final = parseWorkerEvents(file);
  assert.deepEqual([final.totalCommandCount, final.completedCommandCount, final.eventCount], [137, 136, 274]);
  assert.notEqual(final.commands.at(-1).id, before.activeCommands[0].id);
  assert.equal(final.commands.at(-1).attemptIndex, 1);
  assert.deepEqual(parseWorkerEvents(file), final);
});

scenario("progressive any waits return only newly completed workers in each batch", async f => {
  const { dir, swarmId } = f;
  const targets = ["stream-1", "stream-2", "stream-3"];
  for (const name of targets) f.hold(name);
  spawnWorkers(dir, { swarmId, name: "stream", n: 3, brief: "Collect", skipGitRepoCheck: true });
  await Promise.all(targets.map(name => f.arrived(name)));
  const wait = () => waitForWorkers(dir, { swarmId, mode: "any", ignoreAlreadyFinished: true, settleMs: 100, timeoutSec: 3 });
  const first = wait();
  f.release(targets[0]);
  f.release(targets[1]);
  const batch = await first;
  assert.equal(batch.timedOut, false);
  assert.deepEqual(names(batch.newlyCompleted), targets.slice(0, 2));
  assert.deepEqual(names(batch.stillRunning), [targets[2]]);
  assert.deepEqual(batch.alreadyFinished, []);
  const next = wait();
  // Leave the last worker held beyond the settle window. An old completion
  // incorrectly triggering the second wait would return an empty batch.
  await delay(180);
  f.release(targets[2]);
  const last = await next;
  assert.equal(last.timedOut, false);
  assert.deepEqual(names(last.newlyCompleted), [targets[2]]);
  assert.deepEqual(names(last.alreadyFinished), targets.slice(0, 2));
  assert.deepEqual(last.stillRunning, []);
  assert.ok(last.workers.every(w => w.status === "waiting"));
  assert.deepEqual((await wait()).newlyCompleted, []);
});

scenario("dashboard v4 counts a full fleet, flags stale heartbeats and exempts backoff and verification", f => {
  const { dir, swarmId } = f;
  const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
  // Synthetic live PIDs avoid starting 24 processes or sleeping through stall thresholds.
  const files = [];
  try {
    for (let i = 0; i < 24; i++) {
      const name = `fleet-${i}`;
      const file = path.join(workerDir(dir, swarmId, name), "meta.json");
      files.push(file);
      writeJsonAtomic(file, {
        name, swarmId, status: "running", runnerPid: process.pid, turnCount: 1,
        reasoningEffort: "xhigh", preset: "implement", qualityProfile: "deep", retryMax: 5,
        startedAt: ago(1100), heartbeatAt: ago(i === 0 ? 90 : 1), lastProgressAt: ago(i < 3 ? 1000 : 1),
        ...(i === 1 && { retrying: true, retryCount: 1, nextRetryAt: ago(-60), retryKind: "quota" }),
        ...(i === 2 && { verifyStatus: "running" }),
      });
    }
    const state = getDashboardState(dir, { swarmId });
    assert.equal(state.schemaVersion, 4);
    assert.deepEqual(state.fleetStats, {
      occupied: 24, starting: 0, executing: 22, retrying: 1, queued: 0,
      stalled: 1, verifying: 1, awaitingReview: 0, recentFailed: 0,
    });
    assert.deepEqual(state.queue, []);
    assert.deepEqual(names(state.recentAlerts), ["fleet-0"]);
    assert.equal(state.currentSwarm.worktreeOverview.checkoutCount, 0);
    for (const rows of [state.fleet, state.currentSwarm.workers]) {
      assert.equal(rows.length, 24);
      for (const w of rows) {
        assert.deepEqual([w.reasoningEffort, w.preset, w.qualityProfile, w.retryMax], ["xhigh", "implement", "deep", 5]);
        assert.equal(w.stall.level, w.name === "fleet-0" ? "critical" : "ok");
        assert.ok(Number.isFinite(w.stall.silenceSec));
        if (w.name === "fleet-0") assert.match(w.stall.reason, /heartbeat/i);
      }
    }
  } finally {
    for (const file of files) fs.rmSync(file, { force: true });
  }
});

test("dashboard ships a self-contained v0.4 module with fleet, review and worktree controls", () => {
  const html = read(path.join(PLUGIN_ROOT, "ui/dist/dashboard.html"));
  assert.equal(html.match(/<!doctype html>/gi)?.length, 1);
  assert.equal(html.match(/<script\b/gi)?.length, 1);
  assert.doesNotMatch(html, /<!--__APP_SCRIPT__-->|<form\b|<script\b[^>]*\bsrc=/i);
  assert.match(html, /<title>Codex Swarm 0\.4\.0<\/title>/);
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script);
  const module = new vm.SourceTextModule(script, { identifier: "dashboard.mjs" });
  assert.deepEqual(module.moduleRequests ?? module.dependencySpecifiers, []);
  for (const feature of ["fleetStats", "worktreeOverview", "awaiting_review", "data-jump-swarm",
    "data-open-worker", "data-open-artifact", "data-open-error", "data-retry-at"]) {
    assert.ok(script.includes(feature), `Missing dashboard feature ${feature}`);
  }
});

async function loadDashboard(elements = {}) {
  // Load the real UI module with an inert MCP host and no network or DOM dependency.
  const context = vm.createContext({
    document: { addEventListener() {}, getElementById: id => id === "app-shell" ? { addEventListener() {} } : elements[id] },
    setTimeout() {}, clearTimeout() {},
  });
  const source = read(path.join(PLUGIN_ROOT, "ui/src/app.js"));
  const ui = new vm.SourceTextModule(`${source}
    export { state, ingestState, renderWorkerDetail, renderWorktreeAlert, workerList, updateComposer, submitComposer };
    export function connectMock(host) { app = host; state.connected = true; }`, { context });
  await ui.link(() => new vm.SourceTextModule(`
    export class App { connect() { return new Promise(() => {}); } }
    export function applyDocumentTheme() {}
    export function applyHostFonts() {}
    export function applyHostStyleVariables() {}`, { context }));
  await ui.evaluate();
  return ui.namespace;
}

test("fleet jumps preserve the selected worker and historical detail never borrows the live turn", async () => {
  const { state, ingestState, renderWorkerDetail } = await loadDashboard();
  const worker = { name: "target", status: "running", turnCount: 2, reportArtifactId: "report-target-t2" };
  const swarm = { meta: { swarmId: "new" }, workers: [{ name: "other", status: "running" }, worker] };
  ingestState({ currentSwarm: { meta: { swarmId: "old" }, workers: [] } });
  state.pendingJump = { swarmId: "new", name: worker.name, turn: 1 };
  ingestState({ currentSwarm: swarm });
  assert.equal(state.selectedWorker, "target");
  assert.equal(state.selectedTurn, 1);
  state.workerDetail = { swarm: swarm.meta, worker, turn: 2, last: "LIVE_ONLY", lastTruncated: true };
  assert.doesNotMatch(renderWorkerDetail(swarm), /LIVE_ONLY|实时状态|report-target-t2/);
  state.workerDetail = { swarm: swarm.meta, worker, turn: 1, last: "HISTORICAL", lastTruncated: true };
  assert.match(renderWorkerDetail(swarm), /HISTORICAL/);
  assert.doesNotMatch(renderWorkerDetail(swarm), /实时状态|report-target-t2|btn-kill-selected/);
  state.workerDetail.handoff = { artifactId: "report-target-t1" };
  assert.match(renderWorkerDetail(swarm), /data-open-artifact="report-target-t1"/);
});

test("dashboard filters counts.conflicted and enforces canResume=false at display and submission", async () => {
  const classes = new Set();
  const input = { value: "Keep this draft", addEventListener() {} };
  const button = { addEventListener() {} };
  const ui = await loadDashboard({
    "composer-input": input, "composer-btn": button,
    "composer-bar": { classList: { add: c => classes.add(c), remove: c => classes.delete(c) } },
  });
  const calls = [];
  ui.connectMock({ callServerTool(request) { calls.push(request); return { isError: true }; } });
  const worker = { name: "author", status: "waiting", threadId: "thread-author", turnCount: 1, canResume: true };
  const swarm = { meta: { swarmId: "gated" }, workers: [worker] };
  ui.ingestState({ currentSwarm: swarm });
  ui.updateComposer();
  assert.equal(input.disabled, false);
  assert.equal(classes.has("hidden"), false);
  worker.canResume = false;
  worker.resumeBlockedReason = "PIPELINE_OWNED";
  await ui.submitComposer(); // Queued Enter from the previous render.
  assert.deepEqual(calls, []);
  assert.equal(input.value, "Keep this draft");
  ui.updateComposer();
  assert.ok(input.disabled && button.disabled && classes.has("hidden"));
  assert.match(ui.renderWorkerDetail(swarm), /评审保护/);
  const conflict = { name: "conflict", status: "waiting", gitSummary: { counts: { conflicted: 1 } } };
  const clean = { name: "clean", status: "waiting", gitSummary: { counts: { conflicted: 0 } } };
  assert.deepEqual(Array.from(ui.workerList([clean, conflict], "attention").rows, w => w.name), ["conflict"]);
  assert.match(ui.renderWorktreeAlert({ incomplete: true, overlapPathCount: 0, unmergedPathCount: 0 }), /不完整/);
});

scenario("quota tiers enforce 4/12/20/24/24 caps, persist settings and inherit swarm defaults", async f => {
  assert.deepEqual(
    listQuotaTiers().map(t => [t.id, t.maxConcurrent]),
    [["plus", 4], ["pro100", 12], ["pro200", 20], ["pro500", 24], ["unlimited", 24]]
  );
  assert.equal(normalizeQuotaTier("$20"), "plus");
  assert.equal(normalizeQuotaTier("pro-100"), "pro100");
  assert.equal(normalizeQuotaTier("200"), "pro200");
  assert.equal(normalizeQuotaTier("pro_500"), "pro500");
  assert.equal(normalizeQuotaTier("infinite"), "unlimited");
  assert.throws(() => normalizeQuotaTier("enterprise-x"), /Invalid quotaTier/);

  const prevCapEnv = process.env.CODEX_SWARM_MAX_CONCURRENT;
  const prevTierEnv = process.env.CODEX_SWARM_TIER;
  delete process.env.CODEX_SWARM_MAX_CONCURRENT;
  delete process.env.CODEX_SWARM_TIER;
  try {
    // Default without settings.json or env stays unlimited (24)
    assert.equal(getQuotaTierConfig(f.dir).id, "unlimited");
    assert.equal(getMaxConcurrent(f.dir), 24);

    // Persisting plus tier drops cap to 4 and is reflected in Dashboard state
    const savedPlus = setQuotaTier(f.dir, "plus");
    assert.equal(savedPlus.id, "plus");
    assert.equal(savedPlus.source, "settings");
    assert.equal(getMaxConcurrent(f.dir), 4);
    const dash = getDashboardState(f.dir, { swarmId: f.swarmId });
    assert.equal(dash.maxConcurrent, 4);
    assert.equal(dash.quotaTier.id, "plus");
    assert.equal(dash.quotaTiers.length, 5);
    assert.equal(dash.quotaTiers[0].shortLabel, "Plus · 4路");

    // Environment override takes precedence over settings.json
    process.env.CODEX_SWARM_TIER = "pro200";
    assert.equal(getQuotaTierConfig(f.dir).id, "pro200");
    assert.equal(getQuotaTierConfig(f.dir).source, "env");
    assert.equal(getMaxConcurrent(f.dir), 20);
    const savedWhilePinned = setQuotaTier(f.dir, "pro100");
    assert.equal(savedWhilePinned.id, "pro200");
    assert.equal(savedWhilePinned.savedTier, "pro100");
    delete process.env.CODEX_SWARM_TIER;

    assert.equal(getQuotaTierConfig(f.dir).id, "pro100");
    assert.equal(getMaxConcurrent(f.dir), 12);

    // Explicit swarm quotaTier inherits effort & quality defaults
    const swPro200 = createSwarm(f.dir, { title: "Pro200 Swarm", cwd: f.cwd, quotaTier: "pro200" });
    assert.equal(swPro200.quotaTier, "pro200");
    assert.equal(swPro200.defaultReasoningEffort, QUOTA_TIERS.pro200.defaultReasoningEffort);
    assert.equal(swPro200.defaultQualityProfile, QUOTA_TIERS.pro200.defaultQualityProfile);
  } finally {
    if (prevCapEnv === undefined) delete process.env.CODEX_SWARM_MAX_CONCURRENT;
    else process.env.CODEX_SWARM_MAX_CONCURRENT = prevCapEnv;
    if (prevTierEnv === undefined) delete process.env.CODEX_SWARM_TIER;
    else process.env.CODEX_SWARM_TIER = prevTierEnv;
  }
});

// Run independent swarms concurrently, but keep each scenario's environment,
// fs hooks and detached runner cleanup local to its own Node thread.
if (isMainThread) {
  describe("isolated swarm scenarios", { concurrency: 4 }, () => {
    for (const title of scenarios.keys()) {
      test(title, () => new Promise((resolve, reject) => {
        const thread = new Worker(new URL(import.meta.url), { workerData: title });
        thread.once("error", reject);
        thread.once("exit", code => code === 0 ? resolve() : reject(new Error(`Scenario exited with code ${code}`)));
      }));
    }
  });
} else {
  await scenarios.get(workerData)();
}
