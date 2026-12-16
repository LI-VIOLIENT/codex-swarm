import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  listSwarmArtifacts,
  publishNamedArtifact,
  readFilePageUtf8,
  resolveArtifact,
  sha256Buffer,
} from "../server/artifacts.mjs";
import { captureGitSnapshot, prepareManagedWorktree } from "../server/git-state.mjs";
import { createPipeline, tickPipeline } from "../server/pipeline.mjs";
import {
  appendBoardPost,
  createSwarm,
  getDashboardState,
  getDataDir,
  isExpectedWorkerProcess,
  killWorkers,
  listAvailableModels,
  normalizeModelSelection,
  parseWorkerEvents,
  readBoard,
  resolveSwarm,
  selectBoardPostsForWorker,
  spawnSingleWorker,
  waitForWorkers,
  workerDir,
  writeJsonAtomic,
} from "../server/swarm-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// 1. Prebuilt dashboard HTML & embedded ESM syntax check
const html = fs.readFileSync(path.join(ROOT, "ui/dist/dashboard.html"), "utf8");
assert.equal((html.match(/<!doctype html>/gi) || []).length, 1, "HTML must contain exactly 1 doctype");
assert.ok(!html.includes("<!--__APP_SCRIPT__-->"), "HTML must not contain unresolved placeholder");
const bodyOnly = html.slice(html.indexOf("<body>"), html.indexOf("<script"));
assert.ok(!/<form\b/i.test(bodyOnly), "HTML body must not contain <form> under strict CSP");
const m = html.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
assert.ok(m && m[1], "HTML must contain embedded module script");
new vm.SourceTextModule(m[1], { identifier: "dashboard.mjs" });
console.log("PASS 1: dashboard.html integrity & ESM syntax");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-test-"));
try {
  const dir = getDataDir(path.join(tmpRoot, "data"));

  // 2. Multi-chat context isolation
  const swA = createSwarm(dir, { title: "Chat A", cwd: tmpRoot, contextId: "chat-A" });
  const swB = createSwarm(dir, { title: "Chat B", cwd: tmpRoot, contextId: "chat-B" });
  assert.equal(resolveSwarm(dir, null, null, { contextId: "chat-A" }).swarmId, swA.swarmId);
  assert.equal(resolveSwarm(dir, null, null, { contextId: "chat-B" }).swarmId, swB.swarmId);
  assert.throws(() => resolveSwarm(dir, null, null, { contextId: "chat-unknown" }), /No Codex swarm bound/);
  console.log("PASS 2: multi-chat context isolation");

  // 3. Recipient filtering & oldest-first zero-skip delivery
  for (let i = 1; i <= 10; i++) {
    appendBoardPost(dir, swA.swarmId, { from: "coordinator", to: "all", kind: "decision", body: `Decision ${i}` });
  }
  appendBoardPost(dir, swA.swarmId, { from: "coordinator", to: "other", kind: "message", body: "Private" });
  const allA = readBoard(dir, swA.swarmId, { limit: 0 });
  const d1 = selectBoardPostsForWorker(allA, "target", { sinceSeq: 0, maxPosts: 5 });
  assert.equal(d1.selected.length, 5);
  assert.ok(!d1.selected.some((p) => p.to === "other"));
  const d2 = selectBoardPostsForWorker(allA, "target", { sinceSeq: d1.lastDeliveredSeq, maxPosts: 20 });
  assert.equal(d2.selected[0].seq, d1.lastDeliveredSeq + 1);
  console.log("PASS 3: recipient-filtered, zero-skip board delivery");

  // 4. UTF-8-safe byte pagination round-trip with CJK + Emoji
  const bigUnicode = ("中文多智能体编排测试🚀✅🔥\n" + "A".repeat(47) + "\n").repeat(300);
  const expectedSha = sha256Buffer(Buffer.from(bigUnicode, "utf8"));
  const art = publishNamedArtifact(dir, swA.swarmId, {
    artifactId: "unicode-spec-v1",
    title: "Unicode Spec",
    kind: "spec",
    content: bigUnicode,
  });
  assert.equal(art.sha256, expectedSha);
  const resolved = resolveArtifact(dir, swA.swarmId, "unicode-spec-v1");
  let rebuilt = "";
  let offset = 0;
  while (true) {
    const page = readFilePageUtf8(resolved.readablePath, { offsetBytes: offset, maxBytes: 4099 });
    rebuilt += page.content;
    offset = page.nextOffsetBytes;
    if (page.eof) break;
  }
  assert.equal(rebuilt, bigUnicode);
  console.log("PASS 4: UTF-8/CJK/Emoji lossless byte pagination");

  // 5. Strict PID identity check refuses unrelated running PID
  const decoy = spawn("sleep", ["5"]);
  try {
    assert.equal(isExpectedWorkerProcess(decoy.pid, { kind: "codex", lastMessageFile: "/no/such.md" }), false);
    writeJsonAtomic(path.join(workerDir(dir, swA.swarmId, "decoy-w"), "meta.json"), {
      swarmId: swA.swarmId, name: "decoy-w", status: "running",
      runnerPid: decoy.pid, codexPid: null, turnCount: 1, cwd: tmpRoot, specFile: "/no/such.spec.json"
    });
    assert.throws(() => killWorkers(dir, { swarmId: swA.swarmId, name: "decoy-w" }), /Refused to signal unverified PID/);
  } finally {
    decoy.kill("SIGKILL");
  }
  console.log("PASS 5: fail-closed PID verification");

  // 6. Managed Git worktree & porcelain-v2 snapshot
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "a.txt"), "v1\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  const wt = prepareManagedWorktree({ dataDir: dir, swarmId: swB.swarmId, name: "author-1", baseCwd: repoDir });
  fs.writeFileSync(path.join(wt.actualCwd, "a.txt"), "v2\n");
  const snap = captureGitSnapshot(wt.actualCwd, { provider: "managed", baseCommit: wt.baseCommit });
  assert.equal(snap.dirty, true);
  assert.equal(snap.counts.unstaged, 1);
  console.log("PASS 6: managed Git worktree & diff snapshot");

  // 7. End-to-end DAG pipeline with mock Codex CLI + lossless handoff + blocked propagation
  const fakeCodex = path.join(tmpRoot, "fake-codex.mjs");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const outFile = args.includes("-o") ? args[args.indexOf("-o") + 1] : null;
const prompt = fs.readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: "01a27099-0000-0000-0000-000000000001" }));
if (prompt.includes("FAIL_NODE")) process.exit(1);
let reply = "UPSTREAM_LOSSLESS_PAYLOAD_42";
if (prompt.includes("DOWNSTREAM_NODE")) {
  const match = prompt.match(/Full file \\(lossless\\): (.+)/);
  if (!match || !fs.readFileSync(match[1].trim(), "utf8").includes("UPSTREAM_LOSSLESS_PAYLOAD_42")) {
    process.exit(2);
  }
  reply = "DOWNSTREAM_OK";
}
if (outFile) fs.writeFileSync(outFile, reply + "\\n", "utf8");
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", phase: "final_answer", text: reply } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`,
    { mode: 0o755 }
  );
  process.env.CODEX_BIN = fakeCodex;

  const pipe = createPipeline(dir, {
    swarmId: swB.swarmId,
    name: "smoke-dag",
    nodes: [
      { id: "s1", brief: "Produce payload" },
      { id: "s2", brief: "DOWNSTREAM_NODE", dependsOn: ["s1"], inheritReports: true },
      { id: "f1", brief: "FAIL_NODE" },
      { id: "b1", brief: "Blocked", dependsOn: ["f1"] },
    ],
  });
  let cur = pipe;
  const deadline = Date.now() + 15000;
  while (cur.status === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    cur = tickPipeline(dir, swB.swarmId, pipe.pipelineId);
  }
  const byId = Object.fromEntries(cur.nodes.map((n) => [n.id, n.state]));
  assert.equal(byId.s1, "succeeded");
  assert.equal(byId.s2, "succeeded");
  assert.equal(byId.f1, "failed");
  assert.equal(byId.b1, "blocked");
  assert.ok(listSwarmArtifacts(dir, swB.swarmId).some((a) => a.artifactId === "report-s1-t1"));
  console.log("PASS 7: E2E DAG pipeline + lossless handoff + blocked propagation");

  // 8. Dashboard state explicit swarmId resolution
  const ds = getDashboardState(dir, { swarmId: swA.swarmId });
  assert.equal(ds.selectedSwarmId, swA.swarmId);
  assert.ok(Array.isArray(ds.fleet));
  console.log("PASS 8: dashboard state & fleet structure");

  // 9. Automatic retry on upstream quota limit / 502 transient errors (fresh_exec + mid-turn auto-resume + non-retryable fail-fast)
  const retryLogDir = path.join(tmpRoot, "retry-logs");
  fs.mkdirSync(retryLogDir, { recursive: true });
  const retryCodex = path.join(tmpRoot, "retry-codex.mjs");
  fs.writeFileSync(
    retryCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const logDir = ${JSON.stringify(retryLogDir)};
const args = process.argv.slice(2);
const outFile = args.includes("-o") ? args[args.indexOf("-o") + 1] : null;
const prompt = fs.readFileSync(0, "utf8");
const isResume = args[0] === "exec" && args[1] === "resume";
const tag = prompt.includes("EARLY_RATE_LIMIT")
  ? "early"
  : prompt.includes("MID_TRANSIENT") || (isResume && args.includes("01a27099-0000-0000-0000-000000000777"))
    ? "mid"
    : prompt.includes("HARD_QUOTA")
      ? "hardquota"
      : "nonretry";
const tagFile = path.join(logDir, tag + ".jsonl");
fs.appendFileSync(tagFile, JSON.stringify({ tag, isResume, args }) + "\\n", "utf8");
const countForTag = fs.readFileSync(tagFile, "utf8").trim().split("\\n").filter(Boolean).length;

if (tag === "early") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "01a27099-0000-0000-0000-000000000666" }));
  if (countForTag === 1) {
    console.log(JSON.stringify({ type: "error", message: "HTTP 429 Too Many Requests: rate limit exceeded" }));
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "429 rate limit exceeded" } }));
    process.exit(1);
  }
  if (outFile) fs.writeFileSync(outFile, "EARLY_RETRY_RECOVERED\\n", "utf8");
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", phase: "final_answer", text: "EARLY_RETRY_RECOVERED" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4 } }));
  process.exit(0);
}

if (tag === "mid") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "01a27099-0000-0000-0000-000000000777" }));
  if (countForTag === 1) {
    console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "echo hi", exit_code: 0, status: "completed" } }));
    console.log(JSON.stringify({ type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: ChatGPT: Post \\"https://chatgpt.com/backend-api/codex/responses\\": EOF (502: you can retry your request))" }));
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "unexpected status 502 Bad Gateway" } }));
    process.exit(1);
  }
  if (!isResume) process.exit(3);
  if (outFile) fs.writeFileSync(outFile, "MID_RESUME_RECOVERED\\n", "utf8");
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m2", type: "agent_message", phase: "final_answer", text: "MID_RESUME_RECOVERED" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 6 } }));
  process.exit(0);
}

if (tag === "hardquota") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "01a27099-0000-0000-0000-000000000888" }));
  console.log(JSON.stringify({ type: "error", message: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro)" }));
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "You’ve hit your usage limit." } }));
  process.exit(1);
}

console.log(JSON.stringify({ type: "error", message: "Invalid CLI argument: unknown flag" }));
process.exit(2);
`,
    { mode: 0o755 }
  );

  process.env.CODEX_BIN = retryCodex;
  process.env.CODEX_SWARM_RETRY_BASE_MS = "50";

  spawnSingleWorker(dir, { swarmId: swA.swarmId, name: "retry-early", brief: "EARLY_RATE_LIMIT" });
  spawnSingleWorker(dir, { swarmId: swA.swarmId, name: "retry-mid", brief: "MID_TRANSIENT" });
  spawnSingleWorker(dir, { swarmId: swA.swarmId, name: "hard-quota", brief: "HARD_QUOTA" });
  spawnSingleWorker(dir, { swarmId: swA.swarmId, name: "no-retry", brief: "NON_RETRYABLE" });

  const waited = await waitForWorkers(dir, {
    swarmId: swA.swarmId,
    names: ["retry-early", "retry-mid", "hard-quota", "no-retry"],
    timeoutSec: 15,
  });
  assert.equal(waited.timedOut, false);
  const wMap = Object.fromEntries(waited.workers.map((w) => [w.name, w]));

  assert.equal(wMap["retry-early"].status, "waiting");
  assert.equal(wMap["retry-early"].retryCount, 1);
  assert.equal(wMap["retry-early"].error, null);
  assert.ok(wMap["retry-early"].lastSummary.includes("EARLY_RETRY_RECOVERED"));

  assert.equal(wMap["retry-mid"].status, "waiting");
  assert.equal(wMap["retry-mid"].retryCount, 1);
  assert.equal(wMap["retry-mid"].error, null);
  assert.ok(wMap["retry-mid"].lastSummary.includes("MID_RESUME_RECOVERED"));
  const parsedMid = parseWorkerEvents(wMap["retry-mid"].eventsFile);
  assert.ok(parsedMid.timeline.some((e) => e.label.includes("Auto-retry 1/3 (upstream_transient)")));

  assert.equal(wMap["hard-quota"].status, "failed");
  assert.equal(wMap["hard-quota"].retryCount, 0);

  assert.equal(wMap["no-retry"].status, "failed");
  assert.equal(wMap["no-retry"].retryCount, 0);

  const readCalls = (tag) =>
    fs
      .readFileSync(path.join(retryLogDir, `${tag}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  const earlyCalls = readCalls("early");
  const midCalls = readCalls("mid");
  const hardQuotaCalls = readCalls("hardquota");
  const nonRetryCalls = readCalls("nonretry");
  assert.equal(earlyCalls.length, 2);
  assert.equal(earlyCalls[1].isResume, false, "early transient rate-limit failure before progress should retry via fresh exec");
  assert.equal(midCalls.length, 2);
  assert.equal(midCalls[1].isResume, true, "mid-turn transient 502 failure after progress should retry via exec resume");
  assert.equal(hardQuotaCalls.length, 1, "hard usage-limit failure must fail fast without short retries");
  assert.equal(nonRetryCalls.length, 1, "non-retryable failure must not retry");
  console.log("PASS 9: automatic 429/502 retry + hard-quota fail-fast (fresh_exec + mid-turn resume + fail-fast)");

  // 10. Routing group model catalog discovery & alias normalization (auto/gpt-6.3-astra)
  const fakeCodexHome = path.join(tmpRoot, "codex-home");
  fs.mkdirSync(fakeCodexHome, { recursive: true });
  const fakeCatalog = path.join(fakeCodexHome, "magpie-desktop-models.json");
  fs.writeFileSync(
    fakeCatalog,
    JSON.stringify({
      models: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list" },
        { slug: "group/cheap-first", display_name: "便宜优先 · routing group", visibility: "list" },
        { slug: "auto/gpt-6.3-astra", display_name: "GPT-6.3 Astra · routing group", visibility: "list" },
        { slug: "codex/gpt-6.3-astra", display_name: "Hidden", visibility: "hide" },
      ],
    })
  );
  fs.writeFileSync(
    path.join(fakeCodexHome, "config.toml"),
    `model = "gpt-6.3-astra"\nmodel_catalog_json = "${fakeCatalog}"\n`
  );
  const avail = listAvailableModels({ codexHome: fakeCodexHome });
  assert.equal(avail.models[0].slug, "auto/gpt-6.3-astra", "auto/gpt-6.3-astra routing group should be surfaced first");
  assert.equal(avail.models.some((m) => m.slug === "codex/gpt-6.3-astra"), false, "hidden models must be excluded");
  assert.equal(normalizeModelSelection("auto/gpt-6.3-astra", { codexHome: fakeCodexHome }), "auto/gpt-6.3-astra");
  assert.equal(normalizeModelSelection("group/astra6.3", { codexHome: fakeCodexHome }), "auto/gpt-6.3-astra");
  assert.equal(normalizeModelSelection("group/gpt-6.3-astra", { codexHome: fakeCodexHome }), "auto/gpt-6.3-astra");
  assert.equal(normalizeModelSelection("custom/my-model", { codexHome: fakeCodexHome }), "custom/my-model");

  // Exact custom slug in catalog takes precedence over alias table
  const customCatalog = path.join(fakeCodexHome, "custom-models.json");
  fs.writeFileSync(
    customCatalog,
    JSON.stringify({
      models: [
        { slug: "group/astra6.3", display_name: "Custom Astra 6.3 Group", visibility: "list" },
        { slug: "auto/gpt-6.3-astra", display_name: "GPT-6.3 Astra · routing group", visibility: "list" },
      ],
    })
  );
  fs.writeFileSync(
    path.join(fakeCodexHome, "config.toml"),
    `model = "gpt-6.3-astra"\nmodel_catalog_json = "${customCatalog}"\n`
  );
  assert.equal(normalizeModelSelection("group/astra6.3", { codexHome: fakeCodexHome }), "group/astra6.3");

  // End-to-end spawn passes normalized -m auto/gpt-6.3-astra to Codex CLI
  const prevCodexHome = process.env.CODEX_HOME;
  fs.writeFileSync(
    path.join(fakeCodexHome, "config.toml"),
    `model = "gpt-6.3-astra"\nmodel_catalog_json = "${fakeCatalog}"\n`
  );
  process.env.CODEX_HOME = fakeCodexHome;
  const modelArgFile = path.join(tmpRoot, "captured-model-args.json");
  const modelEchoCodex = path.join(tmpRoot, "model-echo-codex.mjs");
  fs.writeFileSync(
    modelEchoCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const outFile = args.includes("-o") ? args[args.indexOf("-o") + 1] : null;
fs.writeFileSync(${JSON.stringify(modelArgFile)}, JSON.stringify(args));
console.log(JSON.stringify({ type: "thread.started", thread_id: "01a27099-0000-0000-0000-000000000888" }));
if (outFile) fs.writeFileSync(outFile, "MODEL_OK\\n", "utf8");
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", phase: "final_answer", text: "MODEL_OK" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } }));
`,
    { mode: 0o755 }
  );
  process.env.CODEX_BIN = modelEchoCodex;
  try {
    const { worker: mw } = spawnSingleWorker(dir, {
      swarmId: swA.swarmId,
      name: "astra-group-w",
      brief: "Test routing group model",
      model: "group/astra6.3",
    });
    assert.equal(mw.model, "auto/gpt-6.3-astra");
    const mwWait = await waitForWorkers(dir, { swarmId: swA.swarmId, names: ["astra-group-w"], timeoutSec: 10 });
    assert.equal(mwWait.workers[0].status, "waiting");
    const capturedArgs = JSON.parse(fs.readFileSync(modelArgFile, "utf8"));
    const mIdx = capturedArgs.indexOf("-m");
    assert.ok(mIdx !== -1 && capturedArgs[mIdx + 1] === "auto/gpt-6.3-astra");
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  }
  console.log("PASS 10: routing-group model discovery, alias normalization & E2E -m passthrough");

  console.log("=== ALL 10 SMOKE TESTS PASSED ===");
} finally {
  delete process.env.CODEX_SWARM_RETRY_BASE_MS;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
