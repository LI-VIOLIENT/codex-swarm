import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeEventsText,
  backfillHistoricalTelemetry,
  compactHistoricalLogs,
  compressEventsFile,
  summarizeTelemetry,
  telemetryDir,
} from "../server/telemetry.mjs";
import {
  createSwarm,
  parseWorkerEvents,
  PLUGIN_ROOT,
  readWorkerOutput,
  spawnWorkers,
  waitForWorkers,
  workerDir,
} from "../server/swarm-core.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-tel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function callMcp(dir, name, args, extraEnv = {}, expectError = false) {
  const env = { ...process.env, CODEX_SWARM_DATA_DIR: dir, ...extraEnv };
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n";
  const { result } = JSON.parse(
    execFileSync(process.execPath, [path.join(PLUGIN_ROOT, "server/mcp-server.mjs"), "--data-dir", dir], {
      input, env, timeout: 15000,
    })
  );
  assert.equal(Boolean(result.isError), expectError, result.content?.[0]?.text);
  return { text: result.content?.[0]?.text || "", data: result.structuredContent };
}

test("analyzeEventsText detects startup rituals, interactive hangs, and benign chronicle warnings", () => {
  const lines = [
    JSON.stringify({ type: "item.completed", item: { id: "e0", type: "error", message: "Under-development features enabled: chronicle." } }),
    JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution", command: "cat ~/.codex/RTK.md" } }),
    JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "cat ~/.codex/RTK.md", exit_code: 0 } }),
    JSON.stringify({ type: "item.started", item: { id: "m1", type: "mcp_tool_call", server: "claude-mem", tool: "search" } }),
    JSON.stringify({ type: "item.completed", item: { id: "m1", type: "mcp_tool_call", server: "claude-mem", tool: "search" } }),
    JSON.stringify({ type: "item.started", item: { id: "c2", type: "command_execution", command: "python3 -B -i -c 'import sys'" } }),
  ].join("\n");
  const stats = analyzeEventsText(lines);
  assert.equal(stats.benignWarningCount, 1);
  assert.equal(stats.warningCount, 0);
  assert.equal(stats.startupRitualCount, 2);
  assert.equal(stats.commandCount, 2);
  assert.equal(stats.unclosedCommandCount, 1);
  assert.equal(stats.interactiveHangSuspected, true);
});

test("turn execution records structured telemetry ledger and transparent gzip events remain readable", async (t) => {
  const dir = makeTempDir(t);
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const bin = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs";
const out = process.argv[process.argv.indexOf("-o") + 1];
fs.readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: "01a27e00-0000-0000-0000-000000000001" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "e1", type: "error", message: "Under-development features enabled: chronicle." } }));
console.log(JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution", command: "cat ~/.codex/RTK.md" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "cat ~/.codex/RTK.md", exit_code: 0, aggregated_output: "x".repeat(4000) } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "a1", type: "agent_message", phase: "final_answer", text: "你好世界 telemetry ok" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 50 } }));
fs.writeFileSync(out, "你好世界 telemetry ok\\n", "utf8");
`, { mode: 0o755 });

  const prevBin = process.env.CODEX_BIN;
  const prevMin = process.env.CODEX_SWARM_COMPRESS_MIN_BYTES;
  process.env.CODEX_BIN = bin;
  process.env.CODEX_SWARM_COMPRESS_MIN_BYTES = "512";
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevBin;
    if (prevMin === undefined) delete process.env.CODEX_SWARM_COMPRESS_MIN_BYTES;
    else process.env.CODEX_SWARM_COMPRESS_MIN_BYTES = prevMin;
  });

  const { swarmId } = createSwarm(dir, { cwd, title: "Telemetry Test", contextId: "ctx-tel" });
  spawnWorkers(dir, { swarmId, name: "alpha", brief: "Analyze logs safely", sandbox: "read-only" });
  const waited = await waitForWorkers(dir, { swarmId, names: ["alpha"], timeoutSec: 15 });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.workers[0].status, "waiting");

  // Wait briefly for post-wake telemetry flush in runner finally block.
  const tDir = telemetryDir(dir);
  const deadline = Date.now() + 5000;
  let ledgerFiles = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(tDir)) {
      ledgerFiles = fs.readdirSync(tDir).filter((f) => f.startsWith("turns-") && f.endsWith(".jsonl"));
      if (ledgerFiles.length > 0) break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(ledgerFiles.length, 1);
  const records = fs.readFileSync(path.join(tDir, ledgerFiles[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.swarmId, swarmId);
  assert.equal(rec.contextId, "ctx-tel");
  assert.equal(rec.workerName, "alpha");
  assert.equal(rec.outcome, "succeeded");
  assert.equal(rec.startupRitualCount, 1);
  assert.equal(rec.benignWarningCount, 1);
  assert.equal(rec.cacheHitRate, 0.9);
  assert.equal(rec.eventsCompressed, true);
  assert.ok(rec.promptBytes > 0 && rec.briefBytes > 0);
  assert.ok(rec.eventsDiskBytes < rec.eventsBytes);

  // Raw events.jsonl was replaced by .events.jsonl.gz, yet parseWorkerEvents and readWorkerOutput stay transparent.
  const rawPath = path.join(workerDir(dir, swarmId, "alpha"), "turn-1.events.jsonl");
  assert.equal(fs.existsSync(rawPath), false);
  assert.equal(fs.existsSync(`${rawPath}.gz`), true);

  const parsed = parseWorkerEvents(rawPath);
  assert.equal(parsed.totalCommandCount, 1);
  assert.equal(parsed.latestFinalAnswer, "你好世界 telemetry ok");

  const tailRead = readWorkerOutput(dir, { swarmId, name: "alpha", turn: 1, stream: "events" });
  assert.match(tailRead.content, /你好世界 telemetry ok/);
  assert.ok(tailRead.filePath.endsWith(".events.jsonl.gz"));

  const page1 = readWorkerOutput(dir, { swarmId, name: "alpha", turn: 1, stream: "events", offsetBytes: 0, maxBytes: 120 });
  assert.equal(page1.offsetBytes, 0);
  assert.equal(page1.eof, false);
  assert.ok(page1.sha256 && page1.totalBytes > 120);
  let reconstructed = page1.content;
  let offset = page1.nextOffsetBytes;
  while (offset < page1.totalBytes) {
    const next = readWorkerOutput(dir, { swarmId, name: "alpha", turn: 1, stream: "events", offsetBytes: offset, maxBytes: 512 });
    reconstructed += next.content;
    offset = next.nextOffsetBytes;
  }
  assert.match(reconstructed, /你好世界 telemetry ok/);
});

test("MCP ops telemetry redacts sensitive inputs, tracks dashboard binding, and supports summary/compact/backfill", (t) => {
  const dir = makeTempDir(t);
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const { swarmId } = createSwarm(dir, { cwd, title: "Ops Test", contextId: "ctx-ops" });

  // Seed a synthetic pre-v0.5 historical turn with large uncompressed events.jsonl
  const wDir = workerDir(dir, swarmId, "legacy");
  fs.mkdirSync(wDir, { recursive: true });
  fs.writeFileSync(path.join(wDir, "meta.json"), JSON.stringify({
    name: "legacy", status: "waiting", turnCount: 1, sandbox: "read-only",
    reasoningEffort: "medium", startedAt: "2026-12-16T01:00:00.000Z", finishedAt: "2026-12-16T01:05:00.000Z",
    usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20 },
  }));
  fs.writeFileSync(path.join(wDir, "turn-1.spec.json"), JSON.stringify({
    swarmId, name: "legacy", turn: 1, sandbox: "read-only", reasoningEffort: "medium",
  }));
  const bigEvents = `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20 } })}\n${" ".repeat(1000)}\n`;
  fs.writeFileSync(path.join(wDir, "turn-1.events.jsonl"), bigEvents);

  // Trigger tracked MCP ops with sensitive text that must NOT leak into ops-*.jsonl
  callMcp(dir, "swarm_board", { swarmId, post: { body: "TOP_SECRET_TOKEN_XYZ_999", to: "all" } });
  callMcp(dir, "swarm_dashboard", { contextId: "ctx-ops" });
  callMcp(dir, "swarm_dashboard", { contextId: "unbound-chat" });

  const opsFiles = fs.readdirSync(telemetryDir(dir)).filter((f) => f.startsWith("ops-"));
  assert.equal(opsFiles.length, 1);
  const opsRaw = fs.readFileSync(path.join(telemetryDir(dir), opsFiles[0]), "utf8");
  assert.equal(opsRaw.includes("TOP_SECRET_TOKEN_XYZ_999"), false, "ops telemetry must never store message bodies");

  // Backfill is idempotent
  const bf1 = callMcp(dir, "swarm_telemetry", { action: "backfill" });
  assert.equal(bf1.data.indexed, 1);
  const bf2 = callMcp(dir, "swarm_telemetry", { action: "backfill" });
  assert.equal(bf2.data.indexed, 0);
  assert.equal(bf2.data.skippedExisting, 1);

  // Dry-run compact previews without deleting; real compact compresses to .gz
  const dry = callMcp(dir, "swarm_telemetry", { action: "compact", minBytes: 500, dryRun: true });
  assert.equal(dry.data.compressed, 1);
  assert.equal(fs.existsSync(path.join(wDir, "turn-1.events.jsonl")), true);

  const real = callMcp(dir, "swarm_telemetry", { action: "compact", minBytes: 500, dryRun: false });
  assert.equal(real.data.compressed, 1);
  assert.equal(fs.existsSync(path.join(wDir, "turn-1.events.jsonl")), false);
  assert.equal(fs.existsSync(path.join(wDir, "turn-1.events.jsonl.gz")), true);

  // Summary aggregates turns, dashboard selectionSources, and compressed disk footprint
  const summaryRes = callMcp(dir, "swarm_telemetry", { action: "summary", days: 0 });
  assert.equal(summaryRes.data.counts.turns, 1);
  assert.equal(summaryRes.data.ops.dashboardSelectionSources.context, 1);
  assert.equal(summaryRes.data.ops.dashboardSelectionSources.context_unbound, 1);
  assert.equal(summaryRes.data.disk.gzEventsFiles, 1);
  assert.match(summaryRes.text, /Codex Swarm Telemetry Summary/);

  // Direct standalone helper test
  const direct = summarizeTelemetry(dir, { days: 0 });
  assert.equal(direct.tokens.inputTokens, 500);
  assert.equal(compressEventsFile(path.join(wDir, "missing.events.jsonl")).compressed, false);
  assert.equal(backfillHistoricalTelemetry(dir).indexed, 0);
  assert.equal(compactHistoricalLogs(dir, { minBytes: 500 }).compressed, 0);
});
