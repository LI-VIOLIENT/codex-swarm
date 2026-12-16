import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getPipeline, listPipelines } from "../server/pipeline.mjs";
import { createSwarm, isPidAlive, listGlobalRunningWorkers, PLUGIN_ROOT, workerDir } from "../server/swarm-core.mjs";

const mock = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const dir = process.env.CODEX_SWARM_DATA_DIR;
const out = process.argv[process.argv.indexOf('-o') + 1];
const name = path.basename(path.dirname(out));
fs.readFileSync(0);
fs.writeFileSync(path.join(dir, 'runner-' + process.ppid), '');
const trace = event => fs.appendFileSync(path.join(dir, 'trace'), event + ' ' + name + '\\n');
trace('start');
console.log(JSON.stringify({type:'thread.started', thread_id:'thread-' + name}));
const deadline = Date.now() + 10000;
while (fs.existsSync(path.join(dir, name + '.hold')) && Date.now() < deadline) await delay(10);
const text = 'worker-summary-' + 'x'.repeat(400);
fs.writeFileSync(out, text);
trace('end');
console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text}}));
console.log(JSON.stringify({type:'turn.completed'}));
`;

async function until(check) {
  const deadline = Date.now() + 10000;
  do {
    const value = check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${check}`);
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-mcp-'));
  const cwd = path.join(dir, 'checkout');
  fs.mkdirSync(cwd);
  const bin = path.join(dir, 'mock.mjs');
  fs.writeFileSync(bin, mock, { mode: 0o755 });
  const env = { ...process.env, CODEX_BIN: bin, CODEX_SWARM_DATA_DIR: dir, CODEX_HOME: dir,
    CODEX_SWARM_MAX_CONCURRENT: '4', CODEX_SWARM_TIER: 'plus', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const { swarmId } = createSwarm(dir, { title: 'Bound', cwd, contextId: 'chat' });
  const release = name => fs.rmSync(path.join(dir, name + '.hold'), { force: true });
  t.after(async () => {
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.hold')) fs.unlinkSync(path.join(dir, f));
    await until(() => !listGlobalRunningWorkers(dir).length && !fs.readdirSync(dir).some(f =>
      f.startsWith('runner-') && isPidAlive(Number(f.slice(7)))));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  function rpc(method, params) {
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n';
    const output = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'server/mcp-server.mjs'), '--data-dir', dir],
      { input, env, timeout: 15000 });
    return JSON.parse(output).result;
  }
  function call(name, args, error = false) {
    const result = rpc('tools/call', { name, arguments: args });
    const text = result.content[0].text;
    assert.equal(result.isError, error, text);
    return { text, data: result.structuredContent };
  }
  return { dir, cwd, swarmId, call, rpc, release,
    hold: name => fs.writeFileSync(path.join(dir, name + '.hold'), ''),
    trace: () => fs.existsSync(path.join(dir, 'trace')) ? fs.readFileSync(path.join(dir, 'trace'), 'utf8').trim().split('\n') : [],
    git: (...args) => execFileSync('git', args, { cwd, env }),
    meta: name => JSON.parse(fs.readFileSync(path.join(workerDir(dir, swarmId, name), 'meta.json'))),
    finish: id => until(() => {
      const pipe = getPipeline(dir, swarmId, id);
      if (pipe.status === 'running') return false;
      assert.equal(pipe.status, 'completed', JSON.stringify(pipe.nodes.map(n => n.error)));
      return pipe.nodes;
    }),
  };
}

const writer = { brief: 'Implement', sandbox: 'workspace-write' };

test('MCP schema size, action arguments and explicit app write targets', t => {
  const { call, rpc } = fixture(t);
  const schemas = Object.fromEntries(rpc('tools/list').tools.map(tool => [tool.name, tool.inputSchema]));
  assert.ok(Buffer.byteLength(JSON.stringify(schemas.swarm_pipeline)) < 4500);
  for (const name of ['app_send_worker', 'app_kill_worker', 'app_post_board']) {
    assert.ok(schemas[name].required.includes('swarmId'));
    for (const swarmId of [undefined, '  ']) assert.match(call(name, { swarmId, all: true, body: 'note' }, true).text, /swarmId is required/);
  }
  for (const name of ['swarm_dashboard', 'app_get_state', 'swarm_board', 'swarm_kill', 'swarm_status', 'swarm_read']) {
    assert.equal(schemas[name].properties.contextId.type, 'string');
  }
  for (const name of ['swarm_kill', 'app_kill_worker']) assert.equal(schemas[name].properties.pause.type, 'boolean');
  for (const action of ['status', 'cancel', 'retry']) assert.match(call('swarm_pipeline', { action }, true).text, /pipelineId is required/);
  for (const fields of [{}, { nodes: [], fanOut: {} }]) {
    assert.match(call('swarm_pipeline', { action: 'create', ...fields }, true).text, /exactly one of nodes or fanOut/);
  }
  assert.match(call('swarm_spawn', { ...writer, name: 'bad', allowSharedCheckout: 'false' }, true).text, /boolean/);
});

test('context selection, compact status, board limits and truncated swarm list', t => {
  const { dir, cwd, swarmId, call } = fixture(t);
  createSwarm(dir, { title: 'Other', cwd, contextId: 'other' });
  const contextId = 'chat';
  for (const name of ['swarm_dashboard', 'app_get_state']) {
    assert.equal(call(name, { contextId, swarmLimit: 2 }).data.currentSwarm.meta.swarmId, swarmId);
  }
  call('swarm_spawn', { contextId, name: 'one', brief: 'Review', wait: true });
  assert.match(call('swarm_read', { contextId, name: 'one' }).text, /worker-summary/);
  const status = call('swarm_status', { contextId, compact: true }).text;
  assert.match(status, /@one \[waiting\]/);
  assert.doesNotMatch(status, /worker-summary|↳/);
  assert.ok(status.length < 500);
  assert.equal(call('swarm_kill', { contextId, all: true, pause: true }).data.swarm.swarmId, swarmId);
  const board = call('swarm_board', { contextId, post: { body: 'body'.repeat(4000) }, metadataOnly: true }).text;
  assert.match(board, /Board for Bound/);
  assert.doesNotMatch(board, /body|worker-summary/);
  assert.ok(board.length < 1000);
  assert.equal(call('swarm_board', { contextId, maxChars: 100 }).text.length, 100);
  for (let i = 0; i < 24; i++) createSwarm(dir, { title: String(i), cwd });
  assert.match(call('swarm_status', { listAll: true }).text, /showing 25 of 26/);
});

test('pipeline serializes canonical non-Git writers and wakes without polling ticks', async t => {
  const f = fixture(t);
  const alias = path.join(f.dir, 'alias');
  fs.symlinkSync(f.cwd, alias);
  f.hold('first');
  f.call('swarm_pipeline', { action: 'create', maxParallel: 2, nodes: [
    { ...writer, id: 'first' }, { ...writer, id: 'second', cwd: alias, sandbox: 'danger-full-access' },
  ] });
  const [pipe] = listPipelines(f.dir, f.swarmId);
  assert.deepEqual(pipe.nodes.map(n => n.state), ['running', 'ready']);
  assert.equal(pipe.nodes[1].queuedReason, 'Serialized non-Git directory writer');
  assert.equal(pipe.nodes[0].reasoningEffort, 'medium');
  await until(() => f.trace().includes('start first'));
  assert.deepEqual(listGlobalRunningWorkers(f.dir).map(w => w.name), ['first']);
  f.release('first');
  await f.finish(pipe.pipelineId);
  assert.deepEqual(f.trace(), ['start first', 'end first', 'start second', 'end second']);
});

test('spawn serializes a batch in a repository without HEAD', async t => {
  const f = fixture(t);
  f.git('init', '-q');
  f.hold('batch-1');
  const { data } = f.call('swarm_spawn', { ...writer, name: 'batch', tasks: ['a', 'b'] });
  assert.deepEqual([data.maxParallel, data.started, data.queued], [1, 1, 1]);
  f.release('batch-1');
  await f.finish(data.pipelineId);
  assert.deepEqual(f.trace(), ['start batch-1', 'end batch-1', 'start batch-2', 'end batch-2']);
});

test('pipeline and direct spawn isolate concurrent Git writers in managed worktrees', async t => {
  const f = fixture(t);
  f.git('init', '-q');
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base', '--allow-empty');
  f.call('swarm_pipeline', { action: 'create', fanOut: { ...writer, prefix: 'author', n: 2 } });
  const [pipe] = listPipelines(f.dir, f.swarmId);
  const nodes = await f.finish(pipe.pipelineId);
  assert.ok(nodes.every(n => n.worktree && n.worktreeStrategy === 'managed'));
  f.call('swarm_spawn', { ...writer, name: 'direct', n: 2, wait: true });
  for (const prefix of ['author', 'direct']) {
    const pair = [1, 2].map(i => f.meta(`${prefix}-${i}`));
    assert.ok(pair.every(w => w.status === 'waiting' && w.workspace.provider === 'managed'));
    assert.notEqual(pair[0].workspace.actualCwd, pair[1].workspace.actualCwd);
  }
});

test('a writer in another swarm queues only matching directories', async t => {
  const f = fixture(t);
  const other = path.join(f.dir, 'other');
  fs.mkdirSync(other);
  f.hold('owner');
  f.call('swarm_spawn', { ...writer, name: 'owner' });
  await until(() => f.trace().includes('start owner'));
  const { swarmId } = createSwarm(f.dir, { title: 'Other', cwd: f.cwd });
  f.call('swarm_pipeline', { action: 'create', swarmId, nodes: [
    { ...writer, id: 'queued' }, { ...writer, id: 'free', cwd: other },
  ] });
  const [pipe] = listPipelines(f.dir, swarmId);
  assert.equal(pipe.nodes[0].queuedReason, 'Serialized non-Git directory writer');
  await until(() => f.trace().includes('end free'));
  assert.ok(!f.trace().includes('start queued'));
  f.release('owner');
  await until(() => getPipeline(f.dir, swarmId, pipe.pipelineId).status === 'completed');
  assert.ok(f.trace().indexOf('end owner') < f.trace().indexOf('start queued'));
});
