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
  readBoard,
  resolveSwarm,
  selectBoardPostsForWorker,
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

  console.log("=== ALL 8 SMOKE TESTS PASSED ===");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
