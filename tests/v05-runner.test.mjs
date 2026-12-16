import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildWorkerContract } from '../server/prompt-presets.mjs';
import { listQuotaTiers } from '../server/quota-tiers.mjs';
import { createSwarm, getDataDir, workerDir, WORKER_RUNNER_PATH } from '../server/swarm-core.mjs';
import { classifyRetryableFailure } from '../server/worker-runner.mjs';

test('all tiers default to medium', () => {
  const tiers = listQuotaTiers();
  assert.deepEqual(tiers.map(t => t.id), ['plus', 'pro100', 'pro200', 'pro500', 'unlimited']);
  for (const tier of tiers) assert.equal(tier.defaultReasoningEffort, 'medium', tier.id);
});

test('explicit high and xhigh swarm defaults override tier effort', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v05-effort-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = getDataDir(path.join(cwd, 'data'));
  for (const effort of ['high', 'xhigh']) {
    const swarm = createSwarm(dir, { title: effort, cwd, quotaTier: 'pro200', defaultReasoningEffort: effort });
    assert.equal(swarm.defaultReasoningEffort, effort);
  }
});

test('non-interactive contract applies to normal and gated workers', () => {
  for (const options of [{}, { preset: 'audit', verdictRequired: true }]) {
    const contract = buildWorkerContract(options);
    for (const phrase of ['non-interactive codex exec', 'never', 'python3 -i', 'for line in sys.stdin',
      'stty', 'interactive pagers', 'one-shot commands', 'skip redundant startup rituals']) {
      assert.ok(contract.includes(phrase), phrase);
    }
  }
});

test('hard quota overrides transient indicators', () => {
  for (const message of ["You've hit your usage limit", 'You’ve hit your usage limit.', '429 usage cap reached',
    'insufficient_quota', 'rate_limit_exceeded, try again at 2099-01-01T12:00:00Z']) {
    assert.deepEqual(classifyRetryableFailure(message), { retryable: false, reason: 'hard_quota' }, message);
  }
});

test('transient errors retain distinct retry reasons and permanent errors stop', () => {
  for (const [reason, examples] of Object.entries({
    rate_limit: ['429', 'Too many requests', 'rate_limit_exceeded', 'rate limit, try again in 2s'],
    routing_unavailable: ['workspace routing discovery failed', 'routing-service failure', 'route unavailable', 'route failed'],
    upstream_transient: ["Couldn't compact the conversation", 'Error running remote compact task: EOF',
      'Error running remote compact task: transient failure', '502', '503', '504', 'stream disconnected before completion',
      'ECONNRESET', 'unexpected eof'],
  })) {
    for (const message of examples) assert.deepEqual(classifyRetryableFailure(message), { retryable: true, reason }, message);
  }
  for (const message of ['Invalid CLI argument', 'Error running remote compact task: permission denied', 'thread not found']) {
    assert.equal(classifyRetryableFailure(message).retryable, false);
  }
  assert.deepEqual(classifyRetryableFailure('thread not found', { usedAutoResume: true }),
    { retryable: true, reason: 'resume_fallback' });
});

const warning = 'WARN Under-development features enabled: chronicle. Features may be incomplete.';
const threadId = '01a27099-0000-0000-0000-000000000777';
function runTurn(t, body, retries = 3) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v05-runner-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dataDir = getDataDir(path.join(cwd, 'data'));
  const { swarmId } = createSwarm(dataDir, { title: 'Runner test', cwd });
  const name = 'runner';
  const dir = workerDir(dataDir, swarmId, name);
  fs.mkdirSync(dir, { recursive: true });
  const prefix = path.join(dir, 'turn-2');
  const spec = {
    dataDir, swarmId, name, cwd, turn: 2, action: 'exec', dispatchId: 'dispatch', reservationId: 'reservation',
    promptPath: `${prefix}.prompt.md`, codexBin: path.join(cwd, 'mock.mjs'), cancelFlag: `${prefix}.cancel.flag`,
    eventsFile: `${prefix}.events.jsonl`, stderrFile: `${prefix}.stderr.log`, lastMessageFile: `${prefix}.last.md`,
  };
  const metaPath = path.join(dir, 'meta.json');
  const startedAt = new Date().toISOString();
  fs.writeFileSync(metaPath, JSON.stringify({ name, swarmId, status: 'starting', turnCount: 2,
    reservationId: spec.reservationId, startedAt, worktreePath: cwd }));
  fs.writeFileSync(`${prefix}.spec.json`, JSON.stringify(spec));
  fs.writeFileSync(spec.promptPath, 'test');
  fs.writeFileSync(spec.codexBin, `#!/usr/bin/env node
import fs from 'node:fs';
fs.readFileSync(0);
const args = process.argv.slice(2);
fs.appendFileSync('calls', args[1] === 'resume' ? 'R' : 'E');
const first = fs.readFileSync('calls', 'utf8').length === 1;
const emit = event => console.log(JSON.stringify(event));
const warning = ${JSON.stringify(warning)};
const flag = ${JSON.stringify(spec.cancelFlag)};
emit({ type: 'thread.started', thread_id: ${JSON.stringify(threadId)} });
${body}
`, { mode: 0o755 });
  const child = spawnSync(process.execPath, [WORKER_RUNNER_PATH, `${prefix}.spec.json`], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, CODEX_SWARM_MAX_RETRIES: String(retries), CODEX_SWARM_RETRY_BASE_MS: '0' },
  });
  assert.ifError(child.error);
  const meta = JSON.parse(fs.readFileSync(metaPath));
  assert.equal(child.status, meta.status === 'failed' ? 1 : 0, child.stderr);
  const receipt = JSON.parse(fs.readFileSync(`${prefix}.result.json`));
  assert.equal(receipt.schemaVersion, 2);
  assert.equal(receipt.turn, 2);
  assert.equal(receipt.startedAt, startedAt);
  assert.equal(receipt.finishedAt, meta.finishedAt);
  assert.equal(receipt.dispatchId, spec.dispatchId);
  assert.equal(receipt.reservationId, spec.reservationId);
  assert.equal(receipt.threadId, threadId);
  assert.equal(receipt.verifyStatus, null);
  assert.equal(receipt.verifyExitCode, null);
  assert.equal(receipt.usageComplete, meta.usageComplete);
  assert.equal(receipt.retryCount, receipt.attempts.length - 1);
  for (const [i, attempt] of receipt.attempts.entries()) {
    assert.equal(attempt.attempt, i + 1);
    assert.ok(Date.parse(attempt.startedAt) >= Date.parse(startedAt));
    assert.ok(Date.parse(attempt.finishedAt) >= Date.parse(attempt.startedAt));
    assert.ok(Date.parse(receipt.finishedAt) >= Date.parse(attempt.finishedAt));
  }
  return { meta, receipt, calls: fs.readFileSync(path.join(cwd, 'calls'), 'utf8'), cwd };
}

test('terminal hard quota stops immediately despite earlier reconnect and chronicle warning', t => {
  const { meta, receipt, calls } = runTurn(t, `
    emit({ type: 'error', message: 'Reconnecting 502' });
    emit({ type: 'turn.failed', error: { message: 'You’ve hit your usage limit.' } });
    emit({ type: 'error', message: warning });
    console.error(warning);
    process.exitCode = 1;`);
  assert.equal(calls, 'E');
  assert.equal(meta.error, 'You’ve hit your usage limit.');
  assert.equal(receipt.outcome, 'failed');
  assert.equal(receipt.errorKind, 'hard_quota');
  assert.equal(receipt.attempts[0].errorKind, 'hard_quota');
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.exitSignal, null);
  assert.equal(receipt.usage, null);
});

test('stderr summary ignores chronicle warning and classifies even with zero retry budget', t => {
  const { meta, receipt } = runTurn(t, `console.error(warning); console.error('workspace routing discovery failed');
    console.error(warning); process.exitCode = 1;`, 0);
  assert.equal(meta.lastSummary, 'workspace routing discovery failed');
  assert.equal(receipt.errorKind, 'routing_unavailable');
  assert.equal(receipt.attempts[0].error, meta.lastSummary);
});

for (const progress of [false, true]) {
  test(`v2 receipt records ${progress ? 'resume' : 'fresh exec'} recovery and usage`, t => {
    const { receipt, calls } = runTurn(t, `
      if (first) {
        if (${progress}) emit({ type: 'item.completed', item: { type: 'command_execution' } });
        emit({ type: 'turn.failed', error: { message: '${progress ? '502' : '429'}' } });
        process.exitCode = 1;
      } else {
        emit({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'done' } });
        emit({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 2 } });
      }`);
    assert.equal(calls, progress ? 'ER' : 'EE');
    assert.equal(receipt.outcome, 'succeeded');
    assert.ok(receipt.reportArtifactId);
    assert.match(receipt.reportSha256, /^[a-f0-9]{64}$/);
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.errorKind, null);
    assert.deepEqual(receipt.usage, { input_tokens: 7, output_tokens: 2 });
    assert.equal(receipt.usageComplete, false, "first attempt did not report usage");
    assert.deepEqual(receipt.attempts.map(a => [a.strategy, a.exitCode, a.errorKind, a.error]), [
      ['fresh_exec', 1, progress ? 'upstream_transient' : 'rate_limit', progress ? '502' : '429'],
      [progress ? 'resume' : 'fresh_exec', 0, null, null],
    ]);
  });
}

test('legacy SIGTERM without a flag commits killed', t => {
  const { meta, receipt } = runTurn(t, `setTimeout(() => process.kill(process.ppid, 'SIGTERM'), 100);
    setTimeout(() => {}, 3000);`);
  assert.equal(receipt.outcome, 'killed');
  assert.equal(receipt.exitSignal, 'SIGTERM');
  assert.equal(meta.error, 'Worker cancelled.');
});

for (const flag of ['pause', '{"mode":"pause"}', 'cancel', '']) {
  test(`cancel flag ${JSON.stringify(flag)} preserves turn and thread`, t => {
    const { meta, receipt, cwd } = runTurn(t, `fs.writeFileSync(flag, ${JSON.stringify(flag)}); setTimeout(() => {}, 3000);`);
    const paused = flag.includes('pause');
    assert.equal(receipt.outcome, paused ? 'paused' : 'killed');
    assert.equal(meta.status, receipt.outcome);
    assert.equal(meta.error, paused ? 'Worker paused.' : 'Worker cancelled.');
    assert.equal(meta.threadId, threadId);
    assert.equal(meta.turnCount, 2);
    assert.equal(meta.worktreePath, cwd);
    assert.equal(receipt.exitSignal, 'SIGTERM');
    assert.equal(receipt.reportArtifactId, null);
    assert.equal(receipt.reportSha256, null);
  });
}
