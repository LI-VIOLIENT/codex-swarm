import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../ui/dist/dashboard.html', import.meta.url), 'utf8');
const bundle = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1];
// Replace only the SDK transport constructor. Exercise the shipped event handlers,
// timers and DOM updates without depending on esbuild's generated identifiers.
const script = bundle.replace(/new [\w$]+\(\{name:"Codex Swarm",version:"[^"]+"\},\{\}\)/, 'host');
assert.notEqual(script, bundle);
assert.match(html, /<select id="swarm-select"/);
const flush = () => new Promise(resolve => setImmediate(resolve));

function snapshot(id, status = 'waiting') {
  return {
    swarms: ['A', 'B'].map(swarmId => ({ swarmId, title: swarmId, workerCount: 1 })),
    availableModels: { models: [{ slug: 'custom' }] },
    currentSwarm: { meta: { swarmId: id }, workers: [{ name: 'same', status, threadId: 't', turnCount: 1 }] },
  };
}

async function dashboard(ctx = {}, initial = snapshot('A')) {
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', innerHTML: '', classList: { add() {}, remove() {} },
      addEventListener(event, handler) { this[event] = handler; },
    });
    return elements.get(id);
  }
  const select = el('swarm-select');
  select.options = [];
  select.insertBefore = (option, before) => {
    option.remove();
    select.options.splice(before ? select.options.indexOf(before) : select.options.length, 0, option);
  };
  const document = {
    addEventListener() {}, getElementById: el, querySelectorAll: () => [],
    createElement() { return { remove() { select.options = select.options.filter(o => o !== this); } }; },
  };
  const calls = [];
  const host = {
    connect() {}, getHostContext: () => ctx,
    state: args => args.swarmId ? snapshot(args.swarmId) : initial,
    async callServerTool({ name, arguments: args }) {
      calls.push({ tool: name, ...args });
      if (name === 'app_get_state') return { structuredContent: await host.state(args) };
      if (name === 'app_read_worker') return { structuredContent: {
        swarm: { swarmId: args.swarmId }, worker: { name: args.name }, turn: args.turn, last: `report ${args.swarmId}`,
      } };
      return { structuredContent: {} };
    },
  };
  let poll;
  const context = vm.createContext({ document, host, URL, TextEncoder, TextDecoder, AbortController,
    setTimeout(fn, ms) { if (ms === 2500 || ms === 8000) poll = fn; }, clearTimeout() {},
  });
  const module = new vm.SourceTextModule(script, { context });
  await module.link(() => assert.fail('unexpected external import'));
  await module.evaluate();
  await flush();
  assert.ok(poll, 'dashboard connected and scheduled polling');
  return {
    el, host, select, calls, input: el('composer-input'), model: el('composer-model'),
    last: name => calls.findLast(c => c.tool === name),
    async poll() { poll(); await flush(); },
    async choose(id) { select.value = id; el('app-shell').change({ target: select }); await flush(); },
    async click(id, dataset = {}) {
      el('app-shell').click({ target: { closest: () => ({ id, dataset }) } });
      await flush();
    },
  };
}

test('draft and model stay with their swarm, worker and board', async () => {
  const ui = await dashboard();
  ui.input.value = 'draft for A';
  ui.model.value = 'custom';
  ui.model.change({ target: ui.model });
  await ui.choose('B');
  assert.equal(ui.input.value, '');
  assert.equal(ui.model.value, '');
  ui.el('composer-btn').click();
  assert.equal(ui.last('app_send_worker'), undefined);
  ui.input.value = 'only B';
  ui.el('composer-btn').click();
  await flush();
  assert.deepEqual(ui.last('app_send_worker'), { tool: 'app_send_worker', name: 'same', swarmId: 'B', message: 'only B' });
  await ui.choose('A');
  assert.equal(ui.input.value, 'draft for A');
  assert.equal(ui.model.value, 'custom');
  await ui.click('', { viewMode: 'board' });
  assert.equal(ui.input.value, '');
  ui.input.value = 'board A';
  ui.el('composer-btn').click();
  await flush();
  assert.equal(ui.last('app_post_board').swarmId, 'A');
  await ui.click('', { openWorker: 'same' });
  assert.equal(ui.input.value, 'draft for A');
});

test('auto follows context or global selection, dropdown pins, follow restores context', async () => {
  const ui = await dashboard();
  const option = ui.select.options[0];
  await ui.poll();
  assert.deepEqual(ui.last('app_get_state'), { tool: 'app_get_state' });
  ui.host.onhostcontextchanged({ conversationId: 'chat' });
  await flush();
  await ui.poll();
  assert.deepEqual(ui.last('app_get_state'), { tool: 'app_get_state', contextId: 'chat' });
  assert.equal(ui.select.options[0], option);
  await ui.choose('B');
  assert.match(ui.el('topbar-slot').innerHTML, /已固定[\s\S]*回到当前对话/);
  ui.host.onhostcontextchanged({ threadId: 'next' });
  await ui.poll();
  assert.deepEqual(ui.last('app_get_state'), { tool: 'app_get_state', swarmId: 'B' });
  ui.host.state = () => ({ ...snapshot('A'), currentSwarm: null, selectionSource: 'context_unbound' });
  await ui.click('btn-follow');
  assert.deepEqual(ui.last('app_get_state'), { tool: 'app_get_state', contextId: 'next' });
  assert.match(ui.el('content-slot').innerHTML, /当前对话尚未创建蜂群/);
  assert.equal(ui.select.value, '');
});

test('dashboard rolls back failed and missing dropdown targets', async () => {
  const ui = await dashboard();
  for (const failure of [() => { throw Error('offline'); }, () => ({ ...snapshot('A'), selectionError: 'SWARM_NOT_FOUND' })]) {
    ui.host.state = failure;
    await ui.choose('B');
    assert.equal(ui.select.value, 'A');
    assert.match(ui.el('detail-slot').innerHTML, /report A/);
    assert.match(ui.el('topbar-slot').innerHTML, /同步失败/);
  }
});

test('Token pending, partial and cumulative values and truncation counts', async () => {
  const data = snapshot('A', 'running');
  const ui = await dashboard({}, data);
  const kpi = ui.el('kpi-slot');
  assert.match(kpi.innerHTML, /— \/ — 待上报/);
  assert.doesNotMatch(kpi.innerHTML, /0 \/ 0/);
  data.totalSwarms = 10;
  Object.assign(data.currentSwarm, { totalBoardPosts: 142, board: [{}], cumulativeUsage: { input_tokens: 55, output_tokens: 12 } });
  data.currentSwarm.workers.push({ name: 'other', usage: { input_tokens: 23, output_tokens: 4 } });
  await ui.poll();
  assert.match(kpi.innerHTML, /23 \/ 4 \(1\/2\)/);
  assert.match(kpi.innerHTML, /55 \/ 12/);
  assert.match(ui.el('topbar-slot').innerHTML, /蜂群 2\/10/);
  assert.match(ui.el('roster-slot').innerHTML, /消息板 1\/142/);
  data.currentSwarm.usageStatus = 'pending';
  await ui.poll();
  assert.match(kpi.innerHTML, /待上报/);
});

test('paused worker can resume unless explicitly blocked', async () => {
  const data = snapshot('A', 'running');
  const ui = await dashboard({}, data);
  assert.match(ui.el('detail-slot').innerHTML, /btn-pause-selected/);
  data.currentSwarm.workers[0].status = 'paused';
  await ui.click('btn-pause-selected');
  assert.equal(ui.last('app_kill_worker').pause, true);
  assert.equal(ui.last('app_kill_worker').swarmId, 'A');
  assert.match(ui.el('detail-slot').innerHTML, /已暂停/);
  assert.equal(ui.input.disabled, false);
  data.currentSwarm.workers[0].canResume = false;
  await ui.poll();
  assert.equal(ui.input.disabled, true);
});

test('fleet respects explicit dashboard focus, later user selection and late polls', async () => {
  const ui = await dashboard();
  const fleet = () => ui.click('', { topView: 'fleet' });
  const start = swarmId => ui.host.ontoolinput({ arguments: { swarmId } });
  const finish = id => ui.host.ontoolresult({ structuredContent: snapshot(id) });
  await fleet();
  start('B'); finish('B');
  await flush();
  assert.equal(ui.select.hidden, false);
  assert.equal(ui.select.value, 'B');
  start('A'); await fleet(); finish('A');
  assert.equal(ui.select.hidden, true);
  await ui.click('', { topView: 'swarm' });
  let resolve;
  ui.host.state = () => new Promise(done => { resolve = done; });
  await ui.poll();
  ui.host.state = args => snapshot(args.swarmId);
  await ui.choose('A');
  resolve(snapshot('B'));
  await flush();
  assert.equal(ui.select.value, 'A');
});

test('dashboard ignores out-of-order tool results and blocks actions during a pending pin', async () => {
  const ui = await dashboard();
  ui.host.ontoolinput({ arguments: { contextId: 'first' } });
  ui.host.ontoolinput({ arguments: { contextId: 'second' } });
  ui.host.ontoolresult({ structuredContent: { ...snapshot('B'), contextId: 'second' } });
  ui.host.ontoolresult({ structuredContent: { ...snapshot('A'), contextId: 'first' } });
  await flush();
  assert.equal(ui.select.value, 'B');
  ui.input.value = 'keep on B';
  let resolve;
  ui.host.state = () => new Promise(done => { resolve = done; });
  await ui.choose('A');
  ui.el('composer-btn').click();
  await ui.click('btn-pause-selected');
  assert.equal(ui.last('app_send_worker'), undefined);
  assert.equal(ui.last('app_kill_worker'), undefined);
  resolve(snapshot('A'));
  await flush();
  assert.equal(ui.select.value, 'A');
  assert.equal(ui.input.value, '');
});
