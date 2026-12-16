import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
import {
  getMaxConcurrentConfig,
  MAX_CONCURRENT_LIMIT,
  normalizeMaxConcurrent,
  setMaxConcurrent,
  setQuotaTier,
} from "../server/quota-tiers.mjs";
import { createPipeline } from "../server/pipeline.mjs";
import { createSwarm, getDashboardState, getMaxConcurrent, PLUGIN_ROOT } from "../server/swarm-core.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-cap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function callMcp(dir, name, args, extraEnv = {}, expectError = false) {
  const env = { ...process.env, CODEX_SWARM_DATA_DIR: dir, ...extraEnv };
  if (!("CODEX_SWARM_MAX_CONCURRENT" in extraEnv)) delete env.CODEX_SWARM_MAX_CONCURRENT;
  if (!("CODEX_SWARM_TIER" in extraEnv)) delete env.CODEX_SWARM_TIER;
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n";
  const { result } = JSON.parse(
    execFileSync(process.execPath, [path.join(PLUGIN_ROOT, "server/mcp-server.mjs"), "--data-dir", dir], {
      input, env, timeout: 15000,
    })
  );
  assert.equal(Boolean(result.isError), expectError, result.content?.[0]?.text);
  return { text: result.content?.[0]?.text || "", data: result.structuredContent };
}

test("custom maxConcurrent persists, validates 1..64, resets to tier default, and respects env override", (t) => {
  const dir = makeTempDir(t);
  const prevCap = process.env.CODEX_SWARM_MAX_CONCURRENT;
  const prevTier = process.env.CODEX_SWARM_TIER;
  delete process.env.CODEX_SWARM_MAX_CONCURRENT;
  delete process.env.CODEX_SWARM_TIER;
  try {
    assert.equal(MAX_CONCURRENT_LIMIT, 64);
    assert.equal(normalizeMaxConcurrent("16"), 16);
    assert.equal(normalizeMaxConcurrent("auto"), null);
    assert.equal(normalizeMaxConcurrent(null), null);
    assert.throws(() => normalizeMaxConcurrent(0), /Invalid maxConcurrent/);
    assert.throws(() => normalizeMaxConcurrent(65), /Invalid maxConcurrent/);
    assert.throws(() => normalizeMaxConcurrent(3.5), /Invalid maxConcurrent/);
    assert.throws(() => normalizeMaxConcurrent("abc"), /Invalid maxConcurrent/);

    setQuotaTier(dir, "plus");
    assert.equal(getMaxConcurrent(dir), 4);
    assert.equal(getMaxConcurrentConfig(dir).source, "tier");

    const custom = setMaxConcurrent(dir, 10);
    assert.deepEqual(
      [custom.maxConcurrent, custom.source, custom.tierDefault, custom.customMaxConcurrent],
      [10, "settings", 4, 10]
    );
    assert.equal(getMaxConcurrent(dir), 10);

    // Higher custom cap above legacy 24 works up to 64.
    const high = setMaxConcurrent(dir, 40);
    assert.equal(high.maxConcurrent, 40);
    assert.equal(getMaxConcurrent(dir), 40);

    // Env overrides settings, while edits still persist to settings.json for later.
    process.env.CODEX_SWARM_MAX_CONCURRENT = "32";
    assert.equal(getMaxConcurrentConfig(dir).source, "env");
    assert.equal(getMaxConcurrent(dir), 32);
    const savedUnderEnv = setMaxConcurrent(dir, 14);
    assert.equal(savedUnderEnv.maxConcurrent, 32);
    assert.equal(savedUnderEnv.savedMaxConcurrent, 14);
    delete process.env.CODEX_SWARM_MAX_CONCURRENT;
    assert.equal(getMaxConcurrent(dir), 14);

    // Reset restores active tier default.
    const reset = setMaxConcurrent(dir, null);
    assert.deepEqual([reset.maxConcurrent, reset.source, reset.customMaxConcurrent], [4, "tier", null]);
    assert.equal(getMaxConcurrent(dir), 4);

    // Switching quota tier clears stale custom cap and applies the chosen tier default (Plan A).
    setMaxConcurrent(dir, 64);
    assert.equal(getMaxConcurrent(dir), 64);
    setQuotaTier(dir, "pro100");
    assert.deepEqual([getMaxConcurrent(dir), getMaxConcurrentConfig(dir).source], [12, "tier"]);

    // Pipeline inside an explicit unlimited swarm follows custom global cap (64), while tighter swarm tier (plus) still caps at 4.
    setMaxConcurrent(dir, 64);
    const cwd = path.join(dir, "pipe-ws");
    fs.mkdirSync(cwd, { recursive: true });
    const swUnlim = createSwarm(dir, { cwd, title: "Unlim", quotaTier: "unlimited" });
    const pUnlim = createPipeline(dir, {
      swarmId: swUnlim.swarmId, name: "p-unlim",
      nodes: [{ id: "a", brief: "check", sandbox: "read-only" }],
    });
    assert.equal(pUnlim.maxParallel, 64);
    const swPlus = createSwarm(dir, { cwd, title: "Plus", quotaTier: "plus" });
    const pPlus = createPipeline(dir, {
      swarmId: swPlus.swarmId, name: "p-plus",
      nodes: [{ id: "a", brief: "check", sandbox: "read-only" }],
    });
    assert.equal(pPlus.maxParallel, 4);
  } finally {
    if (prevCap === undefined) delete process.env.CODEX_SWARM_MAX_CONCURRENT;
    else process.env.CODEX_SWARM_MAX_CONCURRENT = prevCap;
    if (prevTier === undefined) delete process.env.CODEX_SWARM_TIER;
    else process.env.CODEX_SWARM_TIER = prevTier;
  }
});

test("MCP swarm_set_concurrency and CLI set_concurrency update status and dashboard state", (t) => {
  const dir = makeTempDir(t);
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  createSwarm(dir, { cwd, title: "Cap Demo" });

  const setRes = callMcp(dir, "swarm_set_concurrency", { maxConcurrent: 9 });
  assert.match(setRes.text, /custom cap 9/);
  assert.equal(setRes.data.maxConcurrent, 9);
  assert.equal(setRes.data.maxConcurrentConfig.source, "settings");

  const status = callMcp(dir, "swarm_status", { listAll: true });
  assert.match(status.text, /custom cap 9/);
  assert.match(status.text, /0\/9/);

  const dash = getDashboardState(dir, {});
  assert.equal(dash.maxConcurrent, 9);
  assert.equal(dash.maxConcurrentConfig.source, "settings");
  assert.equal(dash.maxConcurrentConfig.limit, 64);

  const env = { ...process.env, CODEX_SWARM_DATA_DIR: dir };
  delete env.CODEX_SWARM_MAX_CONCURRENT;
  delete env.CODEX_SWARM_TIER;
  const cliSet = execFileSync(
    process.execPath,
    [path.join(PLUGIN_ROOT, "server/mcp-server.mjs"), "--data-dir", dir, "--cli", "set_concurrency", "18"],
    { env, encoding: "utf8" }
  );
  assert.match(cliSet, /custom cap 18/);
  assert.equal(getMaxConcurrent(dir), 18);

  const cliReset = execFileSync(
    process.execPath,
    [path.join(PLUGIN_ROOT, "server/mcp-server.mjs"), "--data-dir", dir, "--cli", "set_concurrency", "auto"],
    { env, encoding: "utf8" }
  );
  assert.match(cliReset, /tier default 24/);
  assert.equal(getMaxConcurrent(dir), 24);
});

test("raising custom concurrency cap immediately wakes queued workers", async (t) => {
  const dir = makeTempDir(t);
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const bin = path.join(dir, "mock.mjs");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const dir = process.env.CODEX_SWARM_DATA_DIR;
const out = process.argv[process.argv.indexOf("-o") + 1];
const name = path.basename(path.dirname(out));
fs.readFileSync(0);
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-" + name }));
fs.writeFileSync(path.join(dir, name + ".started"), "");
const deadline = Date.now() + 10000;
while (!fs.existsSync(path.join(dir, "release")) && Date.now() < deadline) await delay(20);
fs.writeFileSync(out, "ok");
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } }));
`, { mode: 0o755 });
  t.after(() => { if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, "release"), ""); });

  const { swarmId } = createSwarm(dir, { cwd, title: "Wake Demo" });
  callMcp(dir, "swarm_set_concurrency", { maxConcurrent: 1 });
  const env = { CODEX_BIN: bin, CODEX_HOME: dir };
  callMcp(dir, "swarm_spawn", {
    swarmId,
    name: "w",
    brief: "read only",
    sandbox: "read-only",
    tasks: ["one", "two"],
    queueIfBusy: true,
    maxParallel: 2,
  }, env);

  const deadline1 = Date.now() + 8000;
  while (!fs.existsSync(path.join(dir, "w-1.started")) && Date.now() < deadline1) await delay(25);
  assert.ok(fs.existsSync(path.join(dir, "w-1.started")), "w-1 should start under cap=1");
  await delay(150);
  assert.equal(fs.existsSync(path.join(dir, "w-2.started")), false, "w-2 must remain queued while cap=1");

  // Raise cap to 2 while w-1 is still holding its slot: w-2 must wake and start immediately.
  callMcp(dir, "swarm_set_concurrency", { maxConcurrent: 2 }, env);
  const deadline2 = Date.now() + 8000;
  while (!fs.existsSync(path.join(dir, "w-2.started")) && Date.now() < deadline2) await delay(25);
  assert.ok(fs.existsSync(path.join(dir, "w-2.started")), "w-2 must launch immediately after raising cap to 2");

  fs.writeFileSync(path.join(dir, "release"), "");
  await delay(300);
});

test("dashboard inline concurrency controls update cap, support reset, and keep focus during polls", async () => {
  const html = fs.readFileSync(path.join(PLUGIN_ROOT, "ui/dist/dashboard.html"), "utf8");
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1]
    .replace(/new [\w$]+\(\{name:"Codex Swarm",version:"[^"]+"\},\{\}\)/, "host");

  const listeners = {};
  const elements = new Map();
  const makeEl = (id) => ({
    id,
    value: "",
    innerHTML: "",
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  });
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const select = el("swarm-select");
  select.options = [];
  select.insertBefore = (opt) => { opt.remove(); select.options.push(opt); };

  const doc = {
    activeElement: null,
    getElementById: el,
    addEventListener() {},
    querySelectorAll: () => [],
    createElement() { return { remove() { select.options = select.options.filter((o) => o !== this); } }; },
  };

  let curCap = 24;
  let curSource = "tier";
  const makeSnapshot = () => ({
    maxConcurrent: curCap,
    maxConcurrentConfig: {
      maxConcurrent: curCap,
      source: curSource,
      tierDefault: 24,
      customMaxConcurrent: curSource === "settings" ? curCap : null,
      limit: 64,
    },
    globalRunningCount: 1,
    quotaTier: { id: "unlimited", maxConcurrent: 24, source: "default" },
    quotaTiers: [{ id: "unlimited", shortLabel: "Unlimited · 24路", maxConcurrent: 24 }],
    fleet: [],
    fleetStats: { occupied: 1 },
    swarms: [{ swarmId: "S1", title: "S1", workerCount: 0, runningCount: 0 }],
    currentSwarm: { meta: { swarmId: "S1", title: "S1", cwd: "/tmp" }, workers: [], board: [], artifacts: [], pipelines: [] },
    selectedSwarmId: "S1",
  });

  const calls = [];
  let pollFn = null;
  const host = {
    connect() {},
    getHostContext: () => ({}),
    getHostCapabilities: () => ({ serverTools: {} }),
    async callServerTool({ name, arguments: args }) {
      calls.push({ name, args: { ...args } });
      if (name === "swarm_set_concurrency") {
        if (args.reset) {
          curCap = 24;
          curSource = "tier";
        } else {
          curCap = args.maxConcurrent;
          curSource = "settings";
        }
        return { structuredContent: { maxConcurrent: curCap, maxConcurrentConfig: makeSnapshot().maxConcurrentConfig } };
      }
      return { structuredContent: makeSnapshot() };
    },
  };

  const context = vm.createContext({
    host,
    document: doc,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    setTimeout(fn, ms) { if ([2500, 8000].includes(ms)) pollFn = fn; },
    clearTimeout() {},
  });
  const mod = new vm.SourceTextModule(script, { context });
  await mod.link(() => assert.fail("external import"));
  await mod.evaluate();
  await delay(0);
  host.ontoolresult({ structuredContent: makeSnapshot() });
  await delay(0);

  // Initial state: tier default 24, no reset button.
  assert.match(el("topbar-slot").innerHTML, /id="cap-input"[^>]*value="24"/);
  assert.doesNotMatch(el("topbar-slot").innerHTML, /id="btn-cap-reset"/);

  // Simulate user editing #cap-input while background poll fires -> topbar must NOT be replaced!
  const beforePollHtml = el("topbar-slot").innerHTML;
  doc.activeElement = { id: "cap-input" };
  for (const fn of listeners.focusin || []) fn({ target: { id: "cap-input", value: "24" } });
  for (const fn of listeners.input || []) fn({ target: { id: "cap-input", value: "10" } });
  if (pollFn) pollFn();
  await delay(0);
  assert.equal(el("topbar-slot").innerHTML, beforePollHtml);

  // Commit change to 10 -> invokes swarm_set_concurrency({ maxConcurrent: 10 }), syncs tier label, and renders reset button.
  doc.activeElement = null;
  for (const fn of listeners.change || []) fn({ target: { id: "cap-input", value: "10" } });
  await delay(0);
  assert.ok(calls.some((c) => c.name === "swarm_set_concurrency" && c.args.maxConcurrent === 10));
  assert.match(el("topbar-slot").innerHTML, /id="cap-input"[^>]*value="10"/);
  assert.match(el("topbar-slot").innerHTML, /Unlimited · 自定义10路/);
  assert.match(el("topbar-slot").innerHTML, /id="btn-cap-reset"/);

  // Click reset -> invokes swarm_set_concurrency({ reset: true }) and restores 24 without reset button.
  const fakeResetBtn = { id: "btn-cap-reset", disabled: false, dataset: {}, closest: () => fakeResetBtn };
  for (const fn of listeners.click || []) fn({ target: fakeResetBtn });
  await delay(0);
  assert.ok(calls.some((c) => c.name === "swarm_set_concurrency" && c.args.reset === true));
  assert.match(el("topbar-slot").innerHTML, /id="cap-input"[^>]*value="24"/);
  assert.doesNotMatch(el("topbar-slot").innerHTML, /id="btn-cap-reset"/);
});
