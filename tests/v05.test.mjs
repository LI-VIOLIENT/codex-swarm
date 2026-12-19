import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AppServerClient, classifyTurnError, listLocalModels, normalizeModelSelection, toSandboxPolicy } from "../server/app-server.mjs";
import { BoardStore, parseMentions } from "../server/board.mjs";
import { APP_MIME_TYPE, APP_URI, TOOLS, buildDashboardState, executeTool } from "../server/mcp-server.mjs";
import { QUOTA_TIERS, getMaxConcurrent, getQuotaTierConfig, listQuotaTiers, normalizeQuotaTier, setQuotaTier } from "../server/quota-tiers.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { captureGitSnapshot, createWorktree, integrateWorktrees, mergeCheck, removeWorktree } from "../server/worktree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MOCK_BIN = path.join(ROOT, "tests", "mock-app-server.mjs");
const MCP_SERVER = path.join(ROOT, "server", "mcp-server.mjs");

function mkTemp(t, prefix = "codex-swarm-v05-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try { return await fn(); }
  finally { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
}

async function until(check, label, timeoutMs = 8_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const val = check();
    if (val) return val;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const write = (root, rel, content, opts) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, opts);
};
const memberOf = (rt, sid, name) => rt.board.resolveSwarm(sid).members[name];
const postsOf = (rt, sid) => rt.board.resolveSwarm(sid).posts;
const waitIdle = (rt, sid, names, minTurns = 1) => until(
  () => names.every((n) => { const m = memberOf(rt, sid, n); return m?.state === "waiting" && m.turns >= minTurns; }),
  `workers [${names.join(",")}] idle (turns >= ${minTurns})`
);

function initRepo(dir, files = { "README.md": "init\n", "src/app.js": "export const v = 1;\n" }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);
  return dir;
}

function makeRuntime(t, dataDir, opts = {}) {
  const rt = new SwarmRuntime(dataDir, { codexBin: MOCK_BIN, ...opts });
  t.after(() => rt.close());
  return rt;
}

class McpStdioClient {
  constructor(dataDir, framing = "ndjson") {
    this.framing = framing;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.proc = spawn(process.execPath, [MCP_SERVER, "--data-dir", dataDir], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CODEX_BIN: MOCK_BIN },
    });
    this.proc.stdout.on("data", (chunk) => { this.buf = Buffer.concat([this.buf, chunk]); this._drain(); });
    this.proc.on("exit", () => { for (const p of this.pending.values()) p.reject(new Error("MCP exited")); this.pending.clear(); });
  }

  _drain() {
    while (this.buf.length > 0) {
      let raw;
      if (this.framing === "content-length") {
        const idx = this.buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const len = Number.parseInt(this.buf.subarray(0, idx).toString("utf8").match(/Content-Length:\s*(\d+)/i)?.[1] || "", 10);
        assert.ok(Number.isInteger(len), "Missing Content-Length header");
        if (this.buf.length < idx + 4 + len) return;
        raw = this.buf.subarray(idx + 4, idx + 4 + len).toString("utf8");
        this.buf = this.buf.subarray(idx + 4 + len);
      } else {
        const nl = this.buf.indexOf("\n");
        if (nl === -1) return;
        raw = this.buf.subarray(0, nl).toString("utf8").trim();
        this.buf = this.buf.subarray(nl + 1);
      }
      if (!raw) continue;
      const msg = JSON.parse(raw);
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); p.resolve(msg); }
    }
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const frame = this.framing === "content-length" ? `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}` : `${body}\n`;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.proc.stdin.write(frame); });
  }

  async close() {
    if (this.proc.exitCode !== null) return;
    const exited = new Promise((resolve) => this.proc.once("exit", resolve));
    this.proc.stdin.end();
    const timer = setTimeout(() => this.proc.kill("SIGTERM"), 2_000);
    timer.unref?.();
    await exited;
    clearTimeout(timer);
  }
}

// 1. Dashboard build & contract integrity
describe("1. Dashboard build and contract integrity", () => {
  test("dashboard.html meets Antigravity MCP App CSP, size, valid ESM, and ext-apps requirements", (t) => {
    const html = read(ROOT, "ui/dist/dashboard.html");
    const appSrc = read(ROOT, "ui/src/app.js");
    const bytes = Buffer.byteLength(html, "utf8");

    assert.equal((html.match(/<!doctype html>/gi) || []).length, 1);
    assert.ok(bytes > 10_000 && bytes < 10 * 1024 * 1024, `Unexpected bundle size: ${bytes}`);
    assert.ok(!html.includes("<!--__APP_SCRIPT__-->"), "Unresolved placeholder");
    assert.ok(!/<form\b/i.test(html), "Forbidden <form> tag");
    assert.ok(!/\b(?:localStorage|sessionStorage)\b/.test(html), "Browser storage forbidden");
    assert.ok(!/<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(html), "External CDN forbidden");

    const scriptMatch = html.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
    assert.ok(scriptMatch?.[1], 'Missing inline <script type="module">');
    const tmpMjs = path.join(mkTemp(t, "dash-esm-"), "bundle.mjs");
    fs.writeFileSync(tmpMjs, scriptMatch[1]);
    execFileSync(process.execPath, ["--check", tmpMjs], { stdio: "pipe" });

    for (const sym of [
      "ui/initialize", "ui/notifications/tool-input", "ui/notifications/tool-result",
      "ui/notifications/host-context-changed", "app_get_state", "app_read_worker",
      "app_post_message", "app_worker_action", "app_set_tier",
    ]) assert.ok(scriptMatch[1].includes(sym), `Bundle missing: ${sym}`);
    for (const sym of ["@modelcontextprotocol/ext-apps", "App", "applyDocumentTheme", "applyHostStyleVariables", "applyHostFonts"]) {
      assert.ok(appSrc.includes(sym), `ui/src/app.js missing: ${sym}`);
    }
  });
});

// 2. quota-tiers + AppServerClient
describe("2. quota-tiers and AppServerClient", () => {
  test("quota tiers normalize, persist in settings.json, and obey env overrides", async (t) => {
    const dataDir = mkTemp(t, "quota-");
    assert.deepEqual([listQuotaTiers().length, QUOTA_TIERS.plus.maxConcurrent], [5, 4]);
    for (const [raw, expected] of [["$20", "plus"], ["pro-100", "pro100"], ["200", "pro200"], ["max", "unlimited"]]) {
      assert.equal(normalizeQuotaTier(raw), expected);
    }
    assert.throws(() => normalizeQuotaTier("enterprise"), /Invalid quotaTier/);

    await withEnv({ CODEX_SWARM_TIER: undefined, CODEX_SWARM_MAX_CONCURRENT: undefined }, () => {
      assert.deepEqual([getQuotaTierConfig(dataDir).id, getQuotaTierConfig(dataDir).source], ["unlimited", "default"]);
      const saved = setQuotaTier(dataDir, "pro100");
      assert.deepEqual([saved.id, saved.source, getMaxConcurrent(dataDir)], ["pro100", "settings", 12]);
    });
    await withEnv({ CODEX_SWARM_TIER: "plus", CODEX_SWARM_MAX_CONCURRENT: "99" }, () => {
      assert.deepEqual([getQuotaTierConfig(dataDir).id, getQuotaTierConfig(dataDir).source], ["plus", "env"]);
      assert.equal(setQuotaTier(dataDir, "pro200").savedTier, "pro200");
      assert.equal(getMaxConcurrent(dataDir), 24);
    });
  });

  test("classifyTurnError separates retryable quota/transient errors from fail-fast permanent errors", () => {
    for (const [err, retryable, kind] of [
      [{ codexErrorInfo: "rateLimitExceeded", message: "limit" }, true, "quota"],
      [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }, true, "quota"],
      [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }, true, "transient"],
      [{ codexErrorInfo: "serverOverloaded" }, true, "transient"],
      ["socket hang up", true, "transient"],
      [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 404 } }, message: "missing" }, false, "permanent"],
      [{ codexErrorInfo: "contextWindowExceeded" }, false, "permanent"],
    ]) {
      const cls = classifyTurnError(err);
      assert.deepEqual([cls.retryable, cls.kind], [retryable, kind]);
    }
    assert.deepEqual(
      [toSandboxPolicy("read-only").type, toSandboxPolicy("workspace-write", "/tmp").type, toSandboxPolicy("danger-full-access").type],
      ["readOnly", "workspaceWrite", "dangerFullAccess"]
    );
  });

  test("AppServerClient: --disable apps fallback, concurrent out-of-order dynamic tools, listModels anchoring", async (t) => {
    const codexHome = mkTemp(t, "codex-home-");
    write(codexHome, "config.toml", 'model = "gpt-6.3-astra"\n');
    write(codexHome, "magpie-desktop-models.json", JSON.stringify({
      models: [
        { slug: "auto/gpt-6.3-astra", display_name: "Astra 6.3 Routing Group", supported_reasoning_levels: ["low", "high"] },
        { slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", supported_reasoning_levels: ["low", "medium"] },
        { slug: "secret-hidden", display_name: "Hidden", visibility: "hide" },
      ],
    }));
    const local = listLocalModels({ codexHome });
    assert.deepEqual([local.defaultModel, local.models.some((m) => m.slug === "secret-hidden")], ["gpt-6.3-astra", false]);
    assert.equal(normalizeModelSelection("group/astra-6.3", { codexHome }), "auto/gpt-6.3-astra");

    const order = [];
    const client = new AppServerClient({
      codexBin: MOCK_BIN, codexHome,
      onToolCall: async (params) => {
        order.push(`start:${params.tool}`);
        if (params.tool === "slow_tool") await delay(80);
        order.push(`end:${params.tool}`);
        return { success: true, text: `done:${params.tool}` };
      },
    });
    t.after(() => client.close());

    await withEnv({ MOCK_REJECT_DISABLE_APPS: "1", MOCK_FAIL_RATE_LIMITS: "1" }, async () => {
      await client.ensureReady();
      assert.deepEqual([client.ready, client.disableApps], [true, false]);

      const tools = ["slow_tool", "fast_tool"].map((name) => ({ type: "function", name, description: name, inputSchema: { type: "object" } }));
      const [tA, tB] = await Promise.all([
        client.startThread({ cwd: codexHome, dynamicTools: tools }),
        client.startThread({ cwd: codexHome, dynamicTools: tools }),
      ]);
      const done = new Map();
      client.on("turn/completed", (p) => done.set(p.threadId, p.turn));
      await Promise.all([
        client.startTurn({ threadId: tA.threadId, text: "[[DELAY:10]] [[TOOL:slow_tool:{}]]" }),
        client.startTurn({ threadId: tB.threadId, text: "[[DELAY:10]] [[TOOL:fast_tool:{}]]" }),
      ]);
      await until(() => done.has(tA.threadId) && done.has(tB.threadId), "concurrent turns");
      assert.ok(order.indexOf("end:fast_tool") < order.indexOf("end:slow_tool"), `Expected out-of-order completion: ${order}`);

      const listed = await client.listModels({ codexHome });
      assert.deepEqual(
        [listed.defaultModel, listed.models.find((m) => m.slug === "gpt-6.3-astra")?.isDefault, listed.models.find((m) => m.slug === "gpt-6.2-sol")?.isDefault, listed.rateLimits],
        ["gpt-6.3-astra", true, false, null]
      );
      assert.match(listed.quotaNote || "", /rateLimits unavailable/);
    });
  });
});

// 3. BoardStore
describe("3. BoardStore channels, persistence, mentions, visibility, cursors, plan.json, and [done]", () => {
  test("persists channels/#seq JSONL, enforces mention & visibility rules, reloads working->stopped, parses plan.json", (t) => {
    const dataDir = mkTemp(t, "board-");
    const store = new BoardStore(dataDir);
    const sid = store.createOrRenameSwarm({ title: "Core Board Test", cwd: dataDir }).swarmId;
    const sw = () => store.resolveSwarm(sid);
    const post = (agent, text, extra = {}) => store.appendPost(sid, { agent, text, ...extra });

    assert.throws(() => parseMentions("hello @#MAIN"), /Cannot mention @#main/);
    assert.deepEqual(parseMentions("@alpha @#backend @all"), { all: true, members: ["alpha"], channels: ["backend"] });
    assert.equal(post("coordinator", "Kickoff").seq, 1);
    assert.equal(store.createChannel(sid, { channel: "backend", topic: "API", fromSeq: 1, creator: "coordinator" }).fromSeq, 1);

    store.addMemberRecord(sid, { name: "alice", group: "eng", state: "working", retrying: true, nextRetryAt: "2026-12-18T00:00:00Z", channels: ["backend"] });
    store.addMemberRecord(sid, { name: "bob", group: "eng", state: "waiting", channels: ["main"] });
    store.addMemberRecord(sid, { name: "ghost", state: "killed", killed: true });

    assert.throws(() => store.addMemberRecord(sid, { name: "ghost" }), /already exists/);
    assert.throws(() => store.unsubscribeChannel(sid, { channel: "main", name: "alice" }), /Cannot unsubscribe from #main/);
    assert.throws(() => store.archiveChannel(sid, { channel: "main" }), /Cannot archive #main/);

    const headBefore = sw().head;
    assert.throws(() => post("alice", "bad @#main ping"), /Cannot mention @#main/);
    assert.equal(sw().head, headBefore);

    const priv = post("alice", "@#backend internal note", { channel: "backend" });
    assert.deepEqual(["alice", "coordinator", "bob"].map((u) => store.isPostVisibleTo(sid, u, priv)), [true, true, false]);
    assert.deepEqual(["bob", "coordinator"].map((u) => store.doesPostWakeMember(sid, u, priv, { mentionsOnly: true })), [false, true]);

    store.subscribeChannel(sid, { channel: "backend", name: "bob" });
    assert.equal(store.doesPostWakeMember(sid, "bob", priv, { mentionsOnly: true }), true);
    store.unsubscribeChannel(sid, { channel: "backend", name: "bob" });

    const grpPost = post("coordinator", "@eng sync up");
    assert.equal(store.doesPostWakeMember(sid, "bob", grpPost, { mentionsOnly: true }), true);
    assert.equal(store.doesPostWakeMember(sid, "ghost", grpPost, { mentionsOnly: false }), false);

    store.archiveChannel(sid, { channel: "backend" });
    assert.throws(() => post("alice", "nope", { channel: "backend" }), /archived/);
    assert.throws(() => store.subscribeChannel(sid, { channel: "backend", name: "bob" }), /archived/);
    assert.equal(store.readPosts(sid, { viewer: "coordinator", channel: "backend" }).messages.length, 1);
    assert.equal(store.doesPostWakeMember(sid, "alice", post("coordinator", "@#backend wake?"), { mentionsOnly: true }), false);

    // Filtered seqs read preserves read_seq; unfiltered read advances cursor
    store.readPosts(sid, { viewer: "bob", seqs: [grpPost.seq] });
    assert.equal(sw().members.bob.read_seq, 0);
    const readRes = store.readPosts(sid, { viewer: "bob", since: 0 });
    const table = store.getStatusTable(sid);
    assert.equal(table.killedCount, 1);
    assert.ok(!table.members.some((m) => m.name === "ghost"));
    assert.equal(table.members.find((m) => m.name === "bob").read_seq, readRes.messages.at(-1).seq);
    assert.equal("threadId" in table.members[0], false);

    // plan.json parsing
    assert.equal(store.loadPlan(sid), null);
    write(sw().dir, "plan.json", JSON.stringify({
      goal: { title: "Ship v0.5", line: "Zero-DAG swarm" },
      tasks: { t1: "Build runtime" },
      threads: [{ id: "rt", title: "Runtime", tasks: ["t1"] }],
    }));
    const plan = store.loadPlan(sid);
    assert.deepEqual([plan.goal.title, plan.threads[0].tasks[0]], ["Ship v0.5", "t1"]);

    // [done] detection & reopen
    post("alice", "[done] worker done");
    post("coordinator", "[done] @alice check");
    assert.equal(sw().meta.doneAt, null);
    post("coordinator", "[done] All shipped");
    assert.ok(sw().meta.doneAt);
    post("monitor", "stall note", { kind: "stall" });
    assert.ok(sw().meta.doneAt);
    post("coordinator", "Follow-up task");
    assert.equal(sw().meta.doneAt, null);

    // Reload: normalizeOnLoad:false preserves working; default reload normalizes working -> stopped
    assert.equal(new BoardStore(dataDir, { normalizeOnLoad: false }).resolveSwarm(sid).members.alice.state, "working");
    const rs = new BoardStore(dataDir).resolveSwarm(sid);
    assert.equal(rs.head, sw().head);
    assert.deepEqual([rs.members.alice.state, rs.members.alice.retrying, rs.members.alice.nextRetryAt], ["stopped", false, null]);
    assert.equal(rs.members.ghost.state, "killed");
  });
});

// 4. SwarmRuntime lifecycle
describe("4. SwarmRuntime lifecycle: add, fork, deferred delete, model swap, interrupt, orphans", () => {
  test("add (single/n/tasks + default sandbox), fork warm history, child-before-parent delete", async (t) => {
    const tmp = mkTemp(t, "rt-life-");
    const repoDir = initRepo(path.join(tmp, "repo"));
    const stateFile = path.join(tmp, "mock-state.json");

    await withEnv({ MOCK_STATE_FILE: stateFile }, async () => {
      const rt = makeRuntime(t, path.join(tmp, "data"));
      const sid = rt.setTitle({ title: "Lifecycle Test", cwd: repoDir }).swarmId;
      const add = (args) => rt.addWorkers(sid, "coordinator", args);
      const kill = (name) => rt.killWorkers(sid, "coordinator", { name });
      const m = (name) => memberOf(rt, sid, name);

      assert.equal(add({ name: "parent", brief: "[[DELAY:10]] [[REPLY:parent-context-alpha]]" }).members[0].sandbox, "read-only");
      const copies = add({ name: "copy", n: 2, brief: "[[DELAY:10]] [[REPLY:ok]]" });
      assert.deepEqual([copies.members.map((x) => x.name), copies.members[0].group], [["copy-1", "copy-2"], "copy"]);

      const sharded = add({ name: "wt", tasks: ["slice-a", "slice-b"], workspace: "share", brief: "[[DELAY:10]] [[REPLY:done]]" });
      assert.deepEqual([sharded.members.map((x) => x.name), sharded.members[0].sandbox, sharded.members[0].workspace.mode], [["wt-1", "wt-2"], "workspace-write", "worktree"]);

      await waitIdle(rt, sid, ["parent", "copy-1", "copy-2", "wt-1", "wt-2"]);
      assert.throws(() => add({ name: "badfork", fork: "coordinator", brief: "nope" }), /Cannot fork coordinator/);

      assert.equal(add({ name: "child", fork: "parent", brief: "[[DELAY:10]] [[ECHO_HISTORY]]" }).members[0].forkParent, "parent");
      await waitIdle(rt, sid, ["child"]);
      const childPost = postsOf(rt, sid).find((p) => p.agent === "child");
      assert.ok(childPost.text.includes("parent-context-alpha") && childPost.text.includes("tools=post_message,read_board,swarm"));

      // Kill parent before child -> deferred thread/delete until child dies
      await kill("parent");
      assert.deepEqual([m("parent").killed, m("parent").threadPendingDelete, Boolean(m("parent").threadId)], [true, true, true]);
      await kill("child");
      assert.deepEqual([m("child").threadId, m("parent").threadId, m("parent").threadPendingDelete], [null, null, false]);
      await kill("all");
      assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).threads.length, 0);
    });
  });

  test("model hot-swap (refuse working, resume waiting/stopped), interrupt, and orphaned helpers on kill", async (t) => {
    const tmp = mkTemp(t, "rt-swap-");
    const rt = makeRuntime(t, path.join(tmp, "data"));
    const sid = rt.setTitle({ title: "Swap & Interrupt", cwd: tmp }).swarmId;
    const m = (name) => memberOf(rt, sid, name);

    rt.addWorkers(sid, "coordinator", { name: "slow", brief: "[[DELAY:5000]] [[REPLY:never]]" });
    await until(() => m("slow").state === "working", "slow working");
    assert.throws(() => rt.switchModel(sid, "coordinator", { name: "slow", model: "gpt-6.2-sol" }), /while it is working/);

    assert.deepEqual((await rt.interruptWorker(sid, "coordinator", { name: "slow" })).interrupted, ["slow"]);
    await waitIdle(rt, sid, ["slow"]);

    rt.switchModel(sid, "coordinator", { name: "slow", model: "gpt-6.2-sol", effort: "high" });
    rt.postMessage(sid, { agent: "coordinator", text: "@slow [[DELAY:10]] check model" });
    await waitIdle(rt, sid, ["slow"], 2);
    assert.equal(m("slow").resolvedModel, "gpt-6.2-sol");

    // Hot-swap on stopped/failed worker auto-resumes it on new model
    rt.addWorkers(sid, "coordinator", { name: "flaky", brief: "[[DELAY:10]] [[FAIL:404:0]]" });
    await until(() => m("flaky").lastError !== null && m("flaky").state === "waiting", "flaky failed");
    rt.board.updateMember(sid, "flaky", { state: "stopped" });
    rt.switchModel(sid, "coordinator", { name: "flaky", model: "gpt-6.2-sol", reason: "quota" });
    await waitIdle(rt, sid, ["flaky"], 2);
    assert.deepEqual([m("flaky").lastError, m("flaky").resolvedModel], [null, "gpt-6.2-sol"]);

    // Orphaned helper notice on kill
    rt.addWorkers(sid, "coordinator", {
      name: "lead",
      brief: '[[DELAY:10]] [[TOOL:swarm:{"action":"add","name":"helper","brief":"helper-ready"}]] [[TOOL:post_message:{"text":"@coordinator spawned helper"}]]',
    });
    await waitIdle(rt, sid, ["lead", "helper"]);
    const killLead = await rt.killWorkers(sid, "coordinator", { name: "lead" });
    assert.deepEqual([killLead.killed, killLead.orphanedHelpers, m("helper").killed], [["lead"], ["helper"], false]);
  });
});

// 5. Worker dynamicTools ACLs + auto-post fallback
describe("5. Worker dynamicTools ACLs and auto-post fallback", () => {
  test("enforces helper ownership, sandbox/cwd non-escalation, archive guard, coordinator-only denial, auto-post rules", async (t) => {
    const tmp = mkTemp(t, "acl-");
    const rt = makeRuntime(t, path.join(tmp, "data"));
    const sid = rt.setTitle({ title: "ACL Test", cwd: tmp }).swarmId;

    rt.addWorkers(sid, "coordinator", { name: "alpha", sandbox: "read-only", brief: "[[DELAY:10]] [[REPLY:plain summary]]" });
    rt.addWorkers(sid, "coordinator", { name: "beta", sandbox: "workspace-write", brief: "[[DELAY:10]] [[REPLY:@alpha direct mention]]" });
    rt.addWorkers(sid, "coordinator", {
      name: "explicit",
      brief: '[[DELAY:10]] [[TOOL:post_message:{"text":"@coordinator tool posted"}]] [[REPLY:ignored]]',
    });
    await waitIdle(rt, sid, ["alpha", "beta", "explicit"]);

    const allPosts = postsOf(rt, sid);
    assert.equal(allPosts.find((p) => p.agent === "alpha" && p.autoPosted).text, "@coordinator plain summary");
    assert.equal(allPosts.find((p) => p.agent === "beta" && p.autoPosted).text, "@alpha direct mention");
    assert.deepEqual([allPosts.filter((p) => p.agent === "explicit").length, allPosts.find((p) => p.agent === "explicit").autoPosted], [1, false]);

    const alphaTid = memberOf(rt, sid, "alpha").threadId;
    const betaTid = memberOf(rt, sid, "beta").threadId;
    const call = (threadId, tool, args) => rt._handleDynamicToolCall({ threadId, tool, arguments: args });

    const rb = await call(alphaTid, "read_board", { status: true });
    assert.deepEqual([rb.success, JSON.parse(rb.text).swarmId], [true, sid]);

    // Sandbox & cwd non-escalation
    for (const [tid, extra] of [
      [alphaTid, { name: "esc-ws", sandbox: "workspace-write" }],
      [betaTid, { name: "esc-dfa", sandbox: "danger-full-access" }],
      [betaTid, { name: "esc-cwd", cwd: "/tmp" }],
    ]) {
      const denied = await call(tid, "swarm", { action: "add", brief: "hi", ...extra });
      assert.equal(denied.success, false);
      assert.match(denied.text, /Permission denied/);
    }

    // Helper ownership + @<addedBy> auto-post prefix
    assert.equal((await call(alphaTid, "swarm", { action: "add", name: "sub", brief: "[[DELAY:10]] [[REPLY:helper done]]" })).success, true);
    await waitIdle(rt, sid, ["sub"]);
    assert.equal(postsOf(rt, sid).find((p) => p.agent === "sub" && p.autoPosted).text, "@alpha helper done");
    assert.equal((await call(alphaTid, "swarm", { action: "kill", name: "beta" })).success, false);
    assert.equal((await call(betaTid, "swarm", { action: "kill", name: "sub" })).success, false);
    assert.equal((await call(alphaTid, "swarm", { action: "kill", name: "sub" })).success, true);

    // Channel creator archive guard & coordinator-only denial
    assert.equal((await call(alphaTid, "swarm", { action: "channel", op: "create", channel: "area-a" })).success, true);
    assert.match((await call(betaTid, "swarm", { action: "channel", op: "archive", channel: "area-a" })).text, /Permission denied/);
    assert.equal((await call(alphaTid, "swarm", { action: "channel", op: "archive", channel: "area-a" })).success, true);
    for (const action of ["title", "merge_check", "integrate", "set_tier"]) {
      const denied = await call(alphaTid, "swarm", { action });
      assert.equal(denied.success, false);
      assert.match(denied.text, /Permission denied/);
    }
  });
});

// 6. Peer wakeup router
describe("6. Peer wakeup router: turn/steer, -32600 fallback, SlotPool FIFO, 429 retry vs 404 fail-fast", () => {
  test("mid-turn steer delivers into active turn, and -32600 falls back to queued turn", async (t) => {
    const tmp = mkTemp(t, "router-steer-");
    const rt = makeRuntime(t, path.join(tmp, "data"));
    const sid = rt.setTitle({ title: "Steer Test", cwd: tmp }).swarmId;

    rt.addWorkers(sid, "coordinator", { name: "worker-a", brief: "[[DELAY:220]] [[REPLY:base-reply]]" });
    await until(() => rt._ws(sid, "worker-a").active?.turnId, "worker-a active");
    assert.deepEqual(rt.postMessage(sid, { agent: "coordinator", text: "@worker-a extra-steering-note" }).steered, ["worker-a"]);
    await waitIdle(rt, sid, ["worker-a"]);
    assert.ok(postsOf(rt, sid).find((p) => p.agent === "worker-a").text.includes("extra-steering-note"));

    // Trigger -32600 expectedTurnId mismatch -> fallback enqueue -> follow-up turn 3
    assert.deepEqual(rt.postMessage(sid, { agent: "coordinator", text: "@worker-a [[DELAY:180]] [[REPLY:turn-2]]" }).woken, ["worker-a"]);
    await until(() => rt._ws(sid, "worker-a").active?.turnId, "worker-a turn 2 active");
    rt._ws(sid, "worker-a").active.turnId = "stale-turn-id-for-32600";
    rt.postMessage(sid, { agent: "coordinator", text: "@worker-a [[DELAY:10]] [[REPLY:queued-turn-3]]" });

    await waitIdle(rt, sid, ["worker-a"], 3);
    assert.ok(postsOf(rt, sid).some((p) => p.agent === "worker-a" && p.text.includes("queued-turn-3")));
  });

  test("SlotPool enforces global cap with FIFO draining, and retries 429 while failing fast on 404", async (t) => {
    const tmp = mkTemp(t, "router-pool-");
    await withEnv({ CODEX_SWARM_MAX_CONCURRENT: "1", CODEX_SWARM_RETRY_BASE_MS: "20" }, async () => {
      const rt = makeRuntime(t, path.join(tmp, "data"));
      const sid = rt.setTitle({ title: "Pool & Retry", cwd: tmp }).swarmId;
      const add = (name, brief) => rt.addWorkers(sid, "coordinator", { name, brief });

      const order = [];
      let peakActive = 0;
      rt.board.on("post", ({ post }) => { if (post.agent.startsWith("slot-")) order.push(post.agent); });
      const sampler = setInterval(() => { peakActive = Math.max(peakActive, rt.slots.stats().active); }, 10);
      t.after(() => clearInterval(sampler));

      add("slot-1", "[[DELAY:110]] [[REPLY:one]]");
      add("slot-2", "[[DELAY:80]] [[REPLY:two]]");
      add("slot-3", "[[DELAY:60]] [[REPLY:three]]");
      await until(() => rt.slots.stats().queued >= 1, "workers queued behind slot cap");
      await until(() => order.length === 3, "FIFO workers completed");
      clearInterval(sampler);
      assert.deepEqual([peakActive, order, rt.slots.stats()], [1, ["slot-1", "slot-2", "slot-3"], { active: 0, max: 1, queued: 0 }]);

      add("retry-429", "[[DELAY:10]] [[FAIL_ONCE:t429:429]] [[REPLY:recovered-ok]]");
      add("fail-404", "[[DELAY:10]] [[FAIL:404:0]]");
      await until(() => {
        const r = memberOf(rt, sid, "retry-429"), f = memberOf(rt, sid, "fail-404");
        return r.turns === 2 && r.state === "waiting" && f.lastError !== null && f.state === "waiting";
      }, "429 retry and 404 fail-fast settled");

      assert.equal(memberOf(rt, sid, "retry-429").lastError, null);
      assert.ok(rt.board.readTranscript(sid, "retry-429").some((e) => e.type === "retry"));
      assert.ok(postsOf(rt, sid).some((p) => p.agent === "retry-429" && p.text.includes("recovered-ok")));

      const f404 = memberOf(rt, sid, "fail-404");
      assert.deepEqual([f404.turns, f404.lastError.code, f404.lastError.retryable], [1, "httpConnectionFailed:404", false]);
      assert.ok(postsOf(rt, sid).some((p) => p.agent === "monitor" && p.text.includes("[error]") && p.text.includes("fail-404")));
    });
  });
});

// 7. Zero-token stall detector
describe("7. Zero-token stall detector: 5 cases, 2-step reping/escalate, anti-spam, [done] dormancy", () => {
  const makeFailingStub = () => Object.assign(new EventEmitter(), {
    ready: true, loadedThreads: new Set(["t-dead"]),
    startThread: async () => ({ threadId: "t-dead", model: "mock" }),
    resumeThread: async ({ threadId }) => ({ threadId, model: "mock" }),
    startTurn: async () => { throw new Error("not found (404)"); },
    steerTurn: async () => {}, interruptTurn: async () => {}, deleteThread: async () => {}, close: async () => {},
  });

  test("handles unaddressed, unread_coord, chain, 2-step reping->escalate, idle, anti-spam, and [done] dormancy", async (t) => {
    const seed = (fn, opts = {}) => {
      const dir = mkTemp(t, "stall-");
      const store = new BoardStore(dir);
      const sid = store.createOrRenameSwarm({ title: "Stall", cwd: dir }).swarmId;
      fn(store, sid);
      return { rt: makeRuntime(t, dir, opts), sid };
    };

    // Cases 1-3: unaddressed post, unread coordinator post, and chain deadlock
    for (const [caseId, pattern, setup] of [
      ["unaddressed", /posted to nobody/, (s, id) => {
        s.addMemberRecord(id, { name: "w1", state: "waiting" });
        s.appendPost(id, { agent: "w1", text: "finished without tagging anyone" });
      }],
      ["unread_coord", /unread post/, (s, id) => {
        s.addMemberRecord(id, { name: "w1", state: "waiting" });
        s.appendPost(id, { agent: "w1", text: "@coordinator ready for review" });
      }],
      ["chain", /chain deadlock/, (s, id) => {
        s.addMemberRecord(id, { name: "a", state: "waiting" });
        s.addMemberRecord(id, { name: "b", state: "waiting" });
        s.appendPost(id, { agent: "a", text: "@b waiting on schema" });
        const last = s.appendPost(id, { agent: "b", text: "@a waiting on types" });
        s.updateMember(id, "coordinator", { read_seq: last.seq });
      }],
    ]) {
      const { rt, sid } = seed(setup);
      const res = rt.checkStall(sid, { ignoreGrace: true });
      assert.equal(res.caseId, caseId);
      assert.match(res.post.text, pattern);
    }

    // Case 4: 2-step reping -> escalate when worker fails to respond
    const c4 = seed((s, id) => {
      s.addMemberRecord(id, { name: "w1", state: "waiting", threadId: "t-dead" });
      const ask = s.appendPost(id, { agent: "coordinator", text: "@w1 please respond" });
      s.updateMember(id, "coordinator", { read_seq: ask.seq });
    }, { appServer: makeFailingStub() });
    const step1 = c4.rt.checkStall(c4.sid, { ignoreGrace: true });
    assert.equal(step1.caseId, "reping");
    assert.match(step1.post.text, /@w1 \[stall\] #1 is for you/);
    await until(() => memberOf(c4.rt, c4.sid, "w1").lastError !== null && memberOf(c4.rt, c4.sid, "w1").state === "waiting" && !c4.rt.isWorkerQueued(c4.sid, "w1"), "w1 failed reping");
    c4.rt.readBoard(c4.sid, { since: 0 });
    const step2 = c4.rt.checkStall(c4.sid, { ignoreGrace: true });
    assert.equal(step2.caseId, "escalate");
    assert.match(step2.post.text, /@coordinator \[stall\].*w1 did not respond to #1 after re-ping/);

    // Case 5: idle + parked grace window + anti-spam suppression + [done] dormancy
    const c5 = seed((s, id) => {
      s.addMemberRecord(id, { name: "w1", state: "waiting" });
      const p = s.appendPost(id, { agent: "w1", text: "[done] finished slice" });
      s.updateMember(id, "coordinator", { read_seq: p.seq });
    });
    assert.equal(c5.rt.checkStall(c5.sid, { now: Date.now() }), null);
    const waitPromise = c5.rt.waitForBoard(c5.sid, { since: c5.rt.board.resolveSwarm(c5.sid).head, timeoutSec: 5 });
    assert.equal(c5.rt.checkStall(c5.sid, { now: Date.now() + 16_000 }).caseId, "idle");
    await waitPromise;

    for (const expected of [null, null, "idle", null, null, "idle", null, null, null, null, null]) {
      assert.equal(c5.rt.checkStall(c5.sid, { ignoreGrace: true })?.caseId ?? null, expected);
    }
    assert.equal(c5.rt.getStallState(c5.sid).dormant, true);

    c5.rt.postMessage(c5.sid, { agent: "coordinator", text: "reopen" });
    assert.equal(c5.rt.getStallState(c5.sid).dormant, false);
    c5.rt.postMessage(c5.sid, { agent: "coordinator", text: "[done] Swarm complete" });
    assert.equal(c5.rt.checkStall(c5.sid, { ignoreGrace: true }), null);
    assert.equal(c5.rt.getStallState(c5.sid).dormant, true);
  });
});

// 8. Git worktree lifecycle + mergeCheck + integrateWorktrees + removeWorktree
describe("8. Git worktrees: mergeCheck, integrateWorktrees (patch & merge), safety guards, kill cleanup", () => {
  test("mergeCheck detects clean, overlap, prefix collision, and core.ignorecase", (t) => {
    const tmp = mkTemp(t, "wt-check-");
    const repo = initRepo(path.join(tmp, "repo"));
    const mk = (name) => createWorktree({ dataDir: path.join(tmp, "data"), swarmId: "sw-1", name, baseCwd: repo });
    const [wsA, wsB] = [mk("a"), mk("b")];
    const members = [{ name: "a", state: "waiting", workspace: wsA }, { name: "b", state: "waiting", workspace: wsB }];

    write(wsA.worktreeRoot, "only-a.txt", "a\n");
    write(wsB.worktreeRoot, "only-b.txt", "b\n");
    assert.equal(mergeCheck(members).status, "clean");

    // Same-file overlap
    write(wsA.worktreeRoot, "shared.txt", "a\n");
    write(wsB.worktreeRoot, "shared.txt", "b\n");
    const overlap = mergeCheck(members);
    assert.deepEqual([overlap.status, overlap.overlaps[0].paths], ["overlap", ["shared.txt"]]);
    fs.rmSync(path.join(wsA.worktreeRoot, "shared.txt"));
    fs.rmSync(path.join(wsB.worktreeRoot, "shared.txt"));

    // File vs directory prefix collision
    write(wsA.worktreeRoot, "node", "file\n");
    write(wsB.worktreeRoot, "node/index.js", "nested\n");
    const prefix = mergeCheck(members);
    assert.ok(prefix.status === "overlap" && prefix.overlaps[0].paths.includes("node"));
    fs.rmSync(path.join(wsA.worktreeRoot, "node"));
    fs.rmSync(path.join(wsB.worktreeRoot, "node"), { recursive: true, force: true });

    // core.ignorecase collision
    git(repo, ["config", "core.ignorecase", "true"]);
    write(wsA.worktreeRoot, "CaseFile.txt", "upper\n");
    write(wsB.worktreeRoot, "casefile.txt", "lower\n");
    assert.equal(mergeCheck(members).status, "overlap");

    const snap = captureGitSnapshot(wsA);
    assert.deepEqual([snap.isGit, snap.dirty, snap.counts.untracked >= 2], [true, true, true]);
  });

  test("integrateWorktrees patch/merge + safety guards, and killWorkers worktree cleanup", async (t) => {
    const tmp = mkTemp(t, "wt-int-");
    const repo = initRepo(path.join(tmp, "repo"));
    const outsideFile = path.join(tmp, "secret.txt");
    fs.writeFileSync(outsideFile, "do not copy\n");
    const mk = (name) => createWorktree({ dataDir: path.join(tmp, "data"), swarmId: "sw-2", name, baseCwd: repo });
    const [wsA, wsB] = [mk("a"), mk("b")];
    const [mA, mB] = [{ name: "a", state: "waiting", workspace: wsA }, { name: "b", state: "waiting", workspace: wsB }];
    const integrate = (opts) => integrateWorktrees({ baseCwd: repo, ...opts });

    write(wsA.worktreeRoot, "src/app.js", "export const v = 2;\n");
    write(wsA.worktreeRoot, "new-script.sh", "#!/bin/sh\necho hi\n", { mode: 0o755 });
    write(wsB.worktreeRoot, "README.md", "updated by b\n");

    // Symlink escape blocked atomically
    fs.symlinkSync(outsideFile, path.join(wsB.worktreeRoot, "escape-link"));
    const symBlocked = integrate({ members: [mA, mB], strategy: "patch" });
    assert.equal(symBlocked.ok, false);
    assert.match(symBlocked.conflicts[0].reason, /symlink escapes/i);
    assert.equal(read(repo, "src/app.js"), "export const v = 1;\n");
    fs.rmSync(path.join(wsB.worktreeRoot, "escape-link"));

    // Base dirty file blocks atomically without applying worker A
    write(repo, "README.md", "local uncommitted edit\n");
    const dirtyBase = integrate({ members: [mA, mB], strategy: "patch" });
    assert.equal(dirtyBase.ok, false);
    assert.match(dirtyBase.conflicts[0].reason, /uncommitted edits/i);
    assert.equal(read(repo, "src/app.js"), "export const v = 1;\n");
    git(repo, ["checkout", "--", "README.md"]);

    // dryRun previews without modifying base repo; real patch applies tracked + untracked (preserving mode)
    const dry = integrate({ members: [mA, mB], dryRun: true, strategy: "patch" });
    assert.deepEqual([dry.ok, dry.trackedFiles, dry.untrackedFiles], [true, ["README.md", "src/app.js"], ["new-script.sh"]]);
    assert.equal(fs.existsSync(path.join(repo, "new-script.sh")), false);

    const applied = integrate({ members: [mA, mB], strategy: "patch" });
    assert.deepEqual([applied.ok, applied.untrackedCopied], [true, ["new-script.sh"]]);
    assert.deepEqual([read(repo, "src/app.js"), read(repo, "README.md")], ["export const v = 2;\n", "updated by b\n"]);
    assert.equal(fs.statSync(path.join(repo, "new-script.sh")).mode & 0o111, 0o111);

    // Strategy="merge" dirty guard + clean merge
    git(repo, ["checkout", "--", "."]);
    fs.rmSync(path.join(repo, "new-script.sh"));
    assert.throws(() => integrate({ members: [mA], strategy: "merge" }), /uncommitted or untracked/);
    git(wsA.worktreeRoot, ["add", "."]);
    git(wsA.worktreeRoot, ["commit", "-q", "-m", "worker a commit"]);
    assert.equal(integrate({ members: [mA], strategy: "merge" }).ok, true);
    assert.equal(read(repo, "src/app.js"), "export const v = 2;\n");

    // SwarmRuntime.killWorkers removes managed worktree and branch
    const rt = makeRuntime(t, path.join(tmp, "rt-data"));
    const sid = rt.setTitle({ title: "WT Kill", cwd: repo }).swarmId;
    const ws = rt.addWorkers(sid, "coordinator", { name: "editor", workspace: "worktree", brief: "[[DELAY:10]] [[REPLY:ok]]" }).members[0].workspace;
    assert.ok(fs.existsSync(ws.worktreeRoot) && git(repo, ["branch", "--list", ws.branch]).includes(ws.branch));
    await waitIdle(rt, sid, ["editor"]);
    await rt.killWorkers(sid, "coordinator", { name: "editor" });
    assert.deepEqual([fs.existsSync(ws.worktreeRoot), git(repo, ["branch", "--list", ws.branch]), removeWorktree({ mode: "inherit" }).removed], [false, "", false]);
  });
});

// 9. MCP stdio E2E
describe("9. MCP stdio E2E: NDJSON & Content-Length framing, resources, tools, swarm_wait, dashboard, --cli", () => {
  test("verifies both framings, capabilities, resources, 5+5 tools, fast swarm_wait, dashboard <1 MiB, and --cli", async (t) => {
    const tmp = mkTemp(t, "mcp-e2e-");
    const dataDir = path.join(tmp, "data");

    const modelTools = TOOLS.filter((tool) => !tool._meta?.ui?.visibility?.includes("app"));
    const appTools = TOOLS.filter((tool) => tool._meta?.ui?.visibility?.includes("app"));
    assert.deepEqual([modelTools.length, appTools.length], [8, 6]);
    const mcpCfg = JSON.parse(read(ROOT, "mcp_config.json"));
    assert.equal(mcpCfg.mcpServers?.swarm?.command, "node");
    const modelNames = modelTools.map((x) => x.name);
    for (const reserved of ["swarm", "post_message", "read_board", "swarm_wait"]) {
      assert.equal(modelNames.includes(reserved), false, `MCP tool name "${reserved}" must not collide with built-in native swarm tools`);
    }

    // Content-Length framing: initialize, resources/list, resources/read, -32002 unknown URI, tools/list
    const cl = new McpStdioClient(dataDir, "content-length");
    t.after(() => cl.close());
    const initCl = await cl.request("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1" } });
    assert.deepEqual([initCl.result.capabilities, initCl.result.serverInfo.version], [{ tools: {}, resources: {} }, "0.5.0"]);

    const resList = await cl.request("resources/list");
    const resRead = await cl.request("resources/read", { uri: APP_URI });
    assert.deepEqual([resList.result.resources[0].uri, resList.result.resources[0].mimeType, resRead.result.contents[0].mimeType], [APP_URI, APP_MIME_TYPE, APP_MIME_TYPE]);
    assert.match(resRead.result.contents[0].text, /^<!doctype html>/i);
    assert.equal((await cl.request("resources/read", { uri: "ui://codex-swarm/missing.html" })).error.code, -32002);
    assert.equal((await cl.request("tools/list")).result.tools.length, 14);
    await cl.close();

    // NDJSON framing: event-driven codex_swarm_wait + codex_swarm_dashboard < 1 MiB + app_* tools
    const nd = new McpStdioClient(dataDir, "ndjson");
    t.after(() => nd.close());
    const call = (name, args = {}) => nd.request("tools/call", { name, arguments: args });
    assert.equal((await nd.request("initialize", { protocolVersion: "2025-11-25" })).result.protocolVersion, "2025-11-25");
    assert.equal((await call("codex_swarm", { action: "title", title: "MCP E2E", cwd: tmp, newSwarm: true })).result.isError, false);
    assert.equal((await call("codex_worker_add", { name: "fast-w", brief: '[[DELAY:140]] [[TOOL:post_message:{"text":"@coordinator [done] woke promptly"}]]', sandbox: "read-only" })).result.isError, false);

    const t0 = performance.now();
    const waitRes = await call("codex_swarm_wait", { since: 1, mentions_only: true, timeoutSec: 30 });
    const elapsedMs = performance.now() - t0;
    assert.equal(waitRes.result.isError, false);
    assert.match(waitRes.result.content[0].text, /WOKE.*woke promptly/s);
    assert.ok(elapsedMs < 3_000, `codex_swarm_wait took ${elapsedMs.toFixed(0)}ms`);

    const dash = (await call("codex_swarm_dashboard")).result;
    assert.deepEqual([dash.isError, dash.structuredContent.schemaVersion], [false, 5]);
    assert.ok(Buffer.byteLength(JSON.stringify(dash.structuredContent), "utf8") < 1024 * 1024);
    assert.equal((await call("app_read_worker", { name: "fast-w" })).result.structuredContent.member.name, "fast-w");
    for (let i = 0; i < 30; i++) {
      const st = (await call("app_read_worker", { name: "fast-w" })).result.structuredContent.member.state;
      if (st === "waiting") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const effRes = (await call("app_worker_action", { action: "model", name: "fast-w", effort: "high" })).result;
    assert.equal(effRes.isError, false);
    assert.equal((await call("app_read_worker", { name: "fast-w" })).result.structuredContent.member.effort, "high");
    assert.equal((await call("app_set_tier", { tier: "pro100" })).result.structuredContent.quotaTier.id, "pro100");
    const delSwarm = (await call("codex_swarm", { action: "title", title: "Temp Delete", cwd: tmp, newSwarm: true })).result;
    assert.equal(delSwarm.isError, false);
    const delId = delSwarm.content[0].text.match(/\((sw-[a-f0-9]+)\)/)?.[1];
    assert.equal((await call("app_delete_swarm", { swarmId: delId })).result.structuredContent.deleted, delId);
    await nd.close();

    // --cli mode exits cleanly and persists state (both canonical names and short aliases)
    const cli = (...args) => execFileSync(process.execPath, [MCP_SERVER, "--data-dir", dataDir, "--cli", ...args], { encoding: "utf8", timeout: 5_000 });
    assert.match(cli("set_tier", "plus"), /Quota tier: plus \(cap 4\)/);
    const cliStatus = cli("codex_swarm", '{"action":"status","listAll":true}');
    assert.ok(cliStatus.includes("Tier: plus | Slots: 0/4") && cliStatus.includes("MCP E2E"));
    assert.ok(cli("swarm", '{"action":"status","listAll":true}').includes("MCP E2E"));

    const rt = makeRuntime(t, dataDir);
    assert.equal(buildDashboardState(rt).quotaTier.id, "plus");
    assert.match(await executeTool(rt, "codex_read_board", { status: true }), /@fast-w/);
  });
});
