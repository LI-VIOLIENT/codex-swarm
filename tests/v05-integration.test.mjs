import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { listPipelines } from '../server/pipeline.mjs';
import { createSwarm, isPidAlive, PLUGIN_ROOT, readBoard, reconcileWorker, waitForWorkers, workerDir, writeJsonAtomic } from '../server/swarm-core.mjs';

const writer = { brief: 'write', sandbox: 'workspace-write' };
const json = file => JSON.parse(fs.readFileSync(file));
async function until(check) {
  const deadline = Date.now() + 12000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${check}`);
    await delay(25);
  }
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-seams-'));
  const cwd = path.join(dir, 'checkout');
  fs.mkdirSync(cwd);
  const { swarmId } = createSwarm(dir, { cwd, title: 'First', contextId: 'chat' });
  const file = (name, suffix = 'meta.json') => path.join(workerDir(dir, swarmId, name), suffix);
  const bin = path.join(dir, 'mock.mjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const dir = process.env.CODEX_SWARM_DATA_DIR;
const out = process.argv[process.argv.indexOf('-o') + 1];
const name = path.basename(path.dirname(out));
const slow = ['early', 'late', 'holder'].includes(name) && out.endsWith('turn-1.last.md');
if (slow) process.on('SIGTERM', () => {});
fs.readFileSync(0);
if (name === 'partial' && !fs.existsSync(out + '.retry')) {
  fs.writeFileSync(out + '.retry', '');
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: '502' } }));
  process.exit(1);
}
if (!slow || name !== 'early') console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-' + name }));
fs.writeFileSync(path.join(dir, name + '.started'), '');
const releaseFile = name === 'holder' ? 'release-holder' : 'release';
const deadline = Date.now() + 10000;
while (slow && !fs.existsSync(path.join(dir, releaseFile)) && Date.now() < deadline) await delay(20);
fs.writeFileSync(out, 'done');
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } }));
`, { mode: 0o755 });
  // ps is unavailable in restricted macOS sessions. Record actual fixture argv
  // at startup, leaving PID matching, signal delivery and process exit intact.
  const preload = path.join(dir, 'argv.cjs');
  fs.writeFileSync(preload, `
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const file = pid => path.join(process.env.CODEX_SWARM_DATA_DIR, 'argv-' + pid);
if (['worker-runner.mjs', 'mock.mjs'].includes(path.basename(process.argv[1]))) {
  fs.writeFileSync(file(process.pid), process.argv.join(' '));
} else {
  const spawnSync = cp.spawnSync;
  cp.spawnSync = (cmd, args, opts) => cmd === 'ps' && fs.existsSync(file(args[1]))
    ? { status: 0, stdout: fs.readFileSync(file(args[1]), 'utf8') } : spawnSync(cmd, args, opts);
  require('node:module').syncBuiltinESMExports();
}`);
  const env = { ...process.env, CODEX_BIN: bin, CODEX_HOME: dir, CODEX_SWARM_DATA_DIR: dir,
    CODEX_SWARM_MAX_CONCURRENT: '4', CODEX_SWARM_MAX_RETRIES: '1', CODEX_SWARM_RETRY_BASE_MS: '0',
    NODE_OPTIONS: `--require="${preload}"`, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const release = () => {
    fs.writeFileSync(path.join(dir, 'release'), '');
    fs.writeFileSync(path.join(dir, 'release-holder'), '');
  };
  t.after(async () => {
    release();
    await until(() => !fs.readdirSync(dir).some(f => f.startsWith('argv-') && isPidAlive(Number(f.slice(5)))));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  function call(name, args, error = false) {
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n';
    const { result } = JSON.parse(execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'server/mcp-server.mjs'), '--data-dir', dir],
      { input, env, timeout: 15000 }));
    const text = result.content[0].text;
    assert.equal(result.isError, error, text);
    return { text, data: result.structuredContent };
  }
  return { dir, cwd, swarmId, call, file, release, git: (...args) => execFileSync('git', args, { cwd, env }) };
}

async function dashboard(initial, { hostContext = {}, getState = () => initial } = {}) {
  const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/dist/dashboard.html'), 'utf8');
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1]
    .replace(/new [\w$]+\(\{name:"Codex Swarm",version:"[^"]+"\},\{\}\)/, 'host');
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, { id, classList: { add() {}, remove() {} }, addEventListener() {} });
    return elements.get(id);
  };
  const select = el('swarm-select');
  select.options = [];
  select.insertBefore = option => { option.remove(); select.options.push(option); };
  const document = { getElementById: el, addEventListener() {}, querySelectorAll: () => [],
    createElement() { return { remove() { select.options = select.options.filter(o => o !== this); } }; } };
  let poll, request;
  const toolCalls = [];
  const host = { connect() {}, getHostContext: () => hostContext, getHostCapabilities: () => ({ serverTools: {} }),
    state: getState,
    async callServerTool({ name, arguments: args }) {
      toolCalls.push({ name, args: { ...args } });
      if (name !== 'app_get_state') return { structuredContent: {} };
      request = { ...args };
      return { structuredContent: host.state(request) };
    } };
  const context = vm.createContext({ host, document, URL, TextEncoder, TextDecoder, AbortController,
    setTimeout(fn, ms) { if ([2500, 8000].includes(ms)) poll = fn; }, clearTimeout() {} });
  const module = new vm.SourceTextModule(script, { context });
  await module.link(() => assert.fail('external import'));
  await module.evaluate();
  await delay(0);
  if (initial) host.ontoolresult({ structuredContent: initial });
  return { el, select, host, toolCalls, async refresh(state) { host.state = state; poll(); await delay(0); return request; } };
}

test('MCP dashboard VM follows context rebinding and distinguishes unbound and missing selections', async t => {
  const { dir, cwd, swarmId, call } = fixture(t);
  for (const name of ['swarm_dashboard', 'app_get_state']) {
    const bound = call(name, { contextId: 'chat' }).data;
    assert.deepEqual([bound.selectionSource, bound.selectedSwarmId], ['context', swarmId]);
    const unbound = call(name, { contextId: 'unknown' });
    assert.equal(unbound.data.selectionSource, 'context_unbound');
    assert.match(unbound.text, /No swarm bound to context unknown\./);
    assert.equal(unbound.data.selectedSwarm, null);
    const missing = call(name, { swarmId: 'absent' });
    assert.equal(missing.data.selectionError, 'SWARM_NOT_FOUND');
    assert.match(missing.text, /Swarm absent not found\./);
  }
  const ui = await dashboard(call('swarm_dashboard', { contextId: 'chat' }).data);
  const next = createSwarm(dir, { cwd, title: 'Next', contextId: 'chat' });
  assert.deepEqual(await ui.refresh(args => call('app_get_state', args).data), { contextId: 'chat' });
  assert.equal(ui.select.value, next.swarmId);
  assert.equal(call('app_get_state', { contextId: 'chat' }).data.selectedSwarmId, next.swarmId);
  const empty = await dashboard(call('swarm_dashboard', { contextId: 'unknown' }).data);
  assert.match(empty.el('content-slot').innerHTML, /当前对话尚未创建蜂群/);
});

for (const name of ['early', 'late']) {
  test(`slow ${name} pause holds the checkout, wakes a serialized writer and retries on the correct thread`, async t => {
    const { dir, swarmId, call, file, release } = fixture(t);
    const pipe = () => listPipelines(dir, swarmId)[0];
    const started = id => fs.existsSync(path.join(dir, id + '.started'));
    call('swarm_pipeline', { action: 'create', swarmId, maxParallel: 2,
      nodes: [{ ...writer, id: name }, { ...writer, id: 'next' }] });
    await until(() => started(name) && (name === 'early' || json(file(name)).threadId));
    assert.equal(pipe().nodes[1].queuedReason, 'Serialized non-Git directory writer');
    assert.deepEqual(call('swarm_kill', { swarmId, name, pause: true }).data.cancelling, [name]);
    assert.equal(json(file(name)).status, 'cancelling');
    assert.equal(started('next'), false);
    release();
    await until(() => started('next'));
    assert.equal(json(file(name)).status, 'paused');
    assert.equal(json(file(name, 'turn-1.result.json')).outcome, 'paused');
    await until(() => pipe().status === 'failed');
    assert.match(call('swarm_spawn', { swarmId, name, brief: 'replace' }, true).text, /paused/);
    call('swarm_pipeline', { action: 'retry', swarmId, pipelineId: pipe().pipelineId });
    await until(() => pipe().status === 'completed');
    const spec = json(file(name, 'turn-2.spec.json'));
    assert.equal(spec.action, name === 'early' ? 'exec' : 'resume');
    assert.equal(spec.threadId, name === 'early' ? null : 'thread-late');
    assert.equal(spec.cancelFile, file(name, 'turn-2.cancel'));
  });
}

function seedTurn(f) {
  const meta = { name: 'worker', swarmId: f.swarmId, cwd: f.cwd, status: 'running', startedAt: new Date().toISOString(),
    turnCount: 2, reservationId: 'r2', dispatchId: 'd2', runnerPid: process.pid, usage: null,
    cumulativeUsage: { input_tokens: 10, output_tokens: 3 } };
  writeJsonAtomic(f.file(meta.name), meta);
  return meta;
}

test('v2 pause recovery replaces current usage once and an earlier waiter sees the pause after resume', async t => {
  const f = fixture(t);
  const meta = seedTurn(f);
  const waiter = waitForWorkers(f.dir, { swarmId: f.swarmId, mode: 'any', settleMs: 0, timeoutSec: 2 });
  const fields = { threadId: 'restored', usage: { input_tokens: 12, output_tokens: 4 }, usageComplete: false,
    exitCode: -1, exitSignal: 'SIGTERM', errorKind: null };
  writeJsonAtomic(f.file(meta.name, 'turn-2.result.json'), { schemaVersion: 2, turn: 2, outcome: 'paused',
    reservationId: meta.reservationId, dispatchId: meta.dispatchId, finishedAt: new Date().toISOString(), ...fields });
  writeJsonAtomic(f.file(meta.name), { ...meta, runnerPid: null, usage: { input_tokens: 5 }, errorKind: 'stale' });
  for (let i = 0; i < 2; i++) {
    const recovered = reconcileWorker(f.dir, f.swarmId, meta.name);
    assert.equal(recovered.status, 'paused');
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(recovered[key], value);
    assert.deepEqual(recovered.cumulativeUsage, meta.cumulativeUsage);
    const state = f.call('app_get_state', { swarmId: f.swarmId }).data;
    assert.deepEqual(state.cumulativeUsage, { input_tokens: 22, output_tokens: 7 });
    assert.equal(state.usageStatus, 'partial');
  }
  writeJsonAtomic(f.file(meta.name), { ...meta, turnCount: 3, reservationId: 'r3', dispatchId: 'd3' });
  const { newlyCompleted } = await waiter;
  assert.equal(newlyCompleted[0].status, 'paused');
  assert.equal(newlyCompleted[0].threadId, fields.threadId);
});

test('turn two pending usage does not render historical reports as measured zero', async t => {
  const f = fixture(t);
  seedTurn(f);
  const state = f.call('swarm_dashboard', { swarmId: f.swarmId }).data;
  assert.deepEqual([state.currentReportedWorkers, state.cumulativeReportedWorkers], [0, 1]);
  const ui = await dashboard(state);
  const kpi = ui.el('kpi-slot').innerHTML;
  assert.match(kpi, /— \/ — 待上报/);
  assert.doesNotMatch(kpi, /0 \/ 0/);
  assert.match(kpi, /累计 Token[^>]*>10 \/ 3/);
});

test('MCP and pipeline preserve automatic worktree provenance through metadata, board and roster', async t => {
  const { git, call, file, dir, swarmId } = fixture(t);
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base', '--allow-empty');
  call('swarm_spawn', { ...writer, swarmId, name: 'direct', n: 2, wait: true });
  call('swarm_pipeline', { action: 'create', swarmId, fanOut: { ...writer, prefix: 'pipe', n: 2 } });
  await until(() => listPipelines(dir, swarmId)[0].status === 'completed');
  call('swarm_spawn', { ...writer, swarmId, name: 'manual', worktree: true, wait: true });
  const names = ['direct-1', 'direct-2', 'pipe-1', 'pipe-2'];
  const workers = names.map(name => json(file(name)));
  assert.ok(workers.every(w => w.autoWorktree && w.workspace.provider === 'managed'));
  assert.equal(new Set(workers.map(w => w.workspace.actualCwd)).size, 4);
  assert.equal(json(file('manual')).autoWorktree, false);
  assert.deepEqual(readBoard(dir, swarmId).filter(p => p.body.includes('Automatically isolated')).map(p => p.to).sort(), names);
  const ui = await dashboard(call('swarm_dashboard', { swarmId }).data);
  assert.equal(ui.el('roster-slot').innerHTML.match(/>auto-worktree</g)?.length, 4);
  assert.equal(ui.el('roster-slot').innerHTML.match(/>worktree</g)?.length, 1);
});

test('one missing usage report in a successful retry stays partial in the receipt and dashboard', async t => {
  const { call, swarmId, file } = fixture(t);
  call('swarm_spawn', { swarmId, name: 'partial', brief: 'retry', wait: true });
  const receipt = json(file('partial', 'turn-1.result.json'));
  assert.deepEqual([receipt.outcome, receipt.attempts.length, receipt.usageComplete], ['succeeded', 2, false]);
  const state = call('app_get_state', { swarmId }).data;
  assert.equal(state.usageStatus, 'partial');
  const ui = await dashboard(state);
  assert.match(ui.el('kpi-slot').innerHTML, /10 \/ 3 部分上报/);
});

test('known host conversation rejects unscoped global dashboard results and empty identifiers stay strict', async t => {
  const { dir, cwd, swarmId, call } = fixture(t);
  const foreign = createSwarm(dir, { cwd, title: 'Foreign', contextId: 'other-chat' });
  // Empty string identifiers must never silently fall back to global active/latest.
  for (const name of ['swarm_dashboard', 'app_get_state']) {
    const emptySwarm = call(name, { swarmId: '' }).data;
    assert.equal(emptySwarm.selectionError, 'SWARM_NOT_FOUND');
    assert.equal(emptySwarm.selectedSwarm, null);
    const emptyCtx = call(name, { contextId: '' }).data;
    assert.equal(emptyCtx.selectionSource, 'context_unbound');
    assert.equal(emptyCtx.selectedSwarm, null);
  }
  const boundA = call('app_get_state', { contextId: 'chat' }).data;
  const globalB = call('swarm_dashboard', {}).data;
  assert.equal(globalB.selectionSource, 'global_active');
  assert.equal(globalB.selectedSwarmId, foreign.swarmId);

  let holdRefresh;
  const ui = await dashboard(boundA, {
    hostContext: { conversationId: 'chat' },
    getState: args => call('app_get_state', args).data,
  });
  assert.equal(ui.select.value, swarmId);
  // Delay the context refresh to verify foreign B cannot be acted on while re-confirming.
  ui.host.callServerTool = async ({ name, arguments: args }) => {
    ui.toolCalls.push({ name, args: { ...args } });
    if (name === 'app_get_state') {
      await new Promise(resolve => { holdRefresh = resolve; });
      return { structuredContent: call('app_get_state', args).data };
    }
    return { structuredContent: {} };
  };
  ui.host.ontoolresult({ structuredContent: globalB });
  await delay(0);
  // Unscoped global B must NOT be confirmed or labeled as current conversation.
  assert.doesNotMatch(ui.el('topbar-slot').innerHTML, /当前会话/);
  assert.ok(ui.toolCalls.some(c => c.name === 'app_get_state' && c.args.contextId === 'chat'));
  assert.equal(ui.toolCalls.some(c => c.args.swarmId === foreign.swarmId), false);
  holdRefresh();
  await delay(0);
  assert.equal(ui.select.value, swarmId);
  assert.match(ui.el('topbar-slot').innerHTML, /当前会话/);

  // Case A: result envelope carries conversationId while structuredContent is unscoped global B.
  let holdEnvelope;
  const envUi = await dashboard(boundA, {
    hostContext: { conversationId: 'chat' },
    getState: args => call('app_get_state', args).data,
  });
  envUi.host.callServerTool = async ({ name, arguments: args }) => {
    envUi.toolCalls.push({ name, args: { ...args } });
    if (name === 'app_get_state') {
      await new Promise(resolve => { holdEnvelope = resolve; });
      return { structuredContent: call('app_get_state', args).data };
    }
    return { structuredContent: {} };
  };
  envUi.host.ontoolresult({ conversationId: 'chat', structuredContent: globalB });
  await delay(0);
  assert.doesNotMatch(envUi.el('topbar-slot').innerHTML, /当前会话/);
  assert.equal(envUi.select.value, '');
  assert.equal(envUi.toolCalls.some(c => c.name === 'app_kill_worker' && c.args.swarmId === foreign.swarmId), false);
  holdEnvelope();
  await delay(0);
  assert.equal(envUi.select.value, swarmId);
  assert.match(envUi.el('topbar-slot').innerHTML, /当前会话/);

  // Case B: unscoped global B delivered during connect() before getHostContext() reveals conversationId.
  const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/dist/dashboard.html'), 'utf8');
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1]
    .replace(/new [\w$]+\(\{name:"Codex Swarm",version:"[^"]+"\},\{\}\)/, 'host');
  const elems = new Map();
  const getEl = id => {
    if (!elems.has(id)) elems.set(id, { id, classList: { add() {}, remove() {} }, addEventListener() {} });
    return elems.get(id);
  };
  const sel = getEl('swarm-select');
  sel.options = [];
  sel.insertBefore = opt => { opt.remove(); sel.options.push(opt); };
  const doc = { getElementById: getEl, addEventListener() {}, querySelectorAll: () => [],
    createElement() { return { remove() { sel.options = sel.options.filter(o => o !== this); } }; } };
  const initCalls = [];
  let releaseInit;
  const initHost = {
    async connect() {
      initHost.ontoolresult({ structuredContent: globalB });
    },
    getHostContext: () => ({ conversationId: 'chat' }),
    getHostCapabilities: () => ({ serverTools: {} }),
    async callServerTool({ name, arguments: args }) {
      initCalls.push({ name, args: { ...args } });
      if (name === 'app_get_state') {
        await new Promise(r => { releaseInit = r; });
        return { structuredContent: call('app_get_state', args).data };
      }
      return { structuredContent: {} };
    },
  };
  const initCtx = vm.createContext({ host: initHost, document: doc, URL, TextEncoder, TextDecoder, AbortController,
    setTimeout() {}, clearTimeout() {} });
  const initMod = new vm.SourceTextModule(script, { context: initCtx });
  await initMod.link(() => assert.fail('external import'));
  await initMod.evaluate();
  await delay(0);
  assert.ok(initCalls.some(c => c.name === 'app_get_state' && c.args.contextId === 'chat'));
  assert.equal(sel.value, '');
  releaseInit();
  await delay(0);
  assert.equal(sel.value, swarmId);

  // Unbound host conversation also rejects unscoped global B.
  const unboundUi = await dashboard(null, {
    hostContext: { conversationId: 'unbound-chat' },
    getState: args => call('app_get_state', args).data,
  });
  unboundUi.host.ontoolresult({ structuredContent: globalB });
  await delay(10);
  assert.equal(unboundUi.select.value, '');
  assert.match(unboundUi.el('topbar-slot').innerHTML, /未绑定/);
});

test('paused Git pipeline writer queues on WRITER_CHECKOUT_BUSY and auto-resumes original thread when freed', async t => {
  const { dir, cwd, swarmId, call, file, git } = fixture(t);
  git('init', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'init\n');
  git('add', 'a.txt');
  git('commit', '-m', 'init');

  // Create a pipeline with a Git writer 'late' (paused after thread.started).
  call('swarm_pipeline', {
    swarmId, action: 'create', name: 'git-resume-contention',
    nodes: [{ id: 'late', ...writer }],
  });
  const pipelineId = listPipelines(dir, swarmId)[0].pipelineId;
  await until(() => fs.existsSync(path.join(dir, 'late.started')));
  call('swarm_kill', { swarmId, name: 'late', pause: true });
  fs.writeFileSync(path.join(dir, 'release'), '');
  await until(() => json(file('late')).status === 'paused');
  const origThread = json(file('late')).threadId;
  assert.equal(origThread, 'thread-late');

  // Occupy the same Git checkout from another swarm while retrying A's pipeline.
  const other = createSwarm(dir, { cwd, title: 'Other', contextId: 'other' });
  call('swarm_spawn', { swarmId: other.swarmId, name: 'holder', ...writer });
  await until(() => fs.existsSync(path.join(dir, 'holder.started')));

  // Retry the paused Git writer while holder owns the checkout: must queue, NOT DISPATCH_FAILED.
  call('swarm_pipeline', {
    swarmId, action: 'retry', pipelineId, nodeIds: ['late'],
  });
  const nodeQueued = listPipelines(dir, swarmId)[0].nodes.find(n => n.id === 'late');
  assert.equal(nodeQueued.state, 'ready');
  assert.equal(nodeQueued.errorCode, null);
  assert.ok(nodeQueued.queueReason);

  // Release holder: completion wake must automatically resume 'late' on its original thread without polling ticks.
  fs.writeFileSync(path.join(dir, 'release-holder'), '');
  await until(() => listPipelines(dir, swarmId)[0].status === 'completed');
  const finalMeta = json(file('late'));
  assert.equal(finalMeta.status, 'waiting');
  assert.equal(finalMeta.turnCount, 2);
  assert.equal(finalMeta.threadId, origThread);
});
