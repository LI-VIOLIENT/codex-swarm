import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

export const TELEMETRY_SCHEMA_VERSION = 2;
export const DEFAULT_COMPRESS_MIN_BYTES = 256 * 1024;
const STARTUP_RITUAL_RE = /\bRTK\.md\b|mem-search|claude-mem/i;
const INTERACTIVE_CMD_RE = /\bpython3?\b[^\n]*\s-i\b|for\s+\w+\s+in\s+sys\.stdin\b|\bstty\s+-echo\b/i;
const BENIGN_WARNING_RE = /under-development features enabled:/i;

let cachedBuildInfo = null;

export function getBuildInfo() {
  if (cachedBuildInfo) return cachedBuildInfo;
  let pluginVersion = "unknown";
  let gitHead = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
    if (pkg?.version) pluginVersion = String(pkg.version);
  } catch {
    // ignore
  }
  try {
    gitHead = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: PLUGIN_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim() || null;
  } catch {
    // ignore
  }
  cachedBuildInfo = Object.freeze({ pluginVersion, gitHead });
  return cachedBuildInfo;
}

export function telemetryDir(dataDir) {
  return path.join(dataDir, "telemetry");
}

function utcDateStamp(isoOrDate = new Date()) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function appendJsonlBestEffort(filePath, record) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function resolveEventsFile(eventsFile) {
  if (!eventsFile) return null;
  if (fs.existsSync(eventsFile)) {
    return { path: eventsFile, compressed: eventsFile.endsWith(".gz") };
  }
  const gz = eventsFile.endsWith(".gz") ? eventsFile : `${eventsFile}.gz`;
  if (fs.existsSync(gz)) return { path: gz, compressed: true };
  return null;
}

export function readEventsBuffer(eventsFile) {
  const found = resolveEventsFile(eventsFile);
  if (!found) return null;
  const raw = fs.readFileSync(found.path);
  const buffer = found.compressed ? zlib.gunzipSync(raw) : raw;
  return { buffer, path: found.path, compressed: found.compressed, diskBytes: raw.length };
}

export function readBufferPageUtf8(buffer, { offsetBytes = 0, maxBytes = 16384 } = {}) {
  const totalBytes = buffer.length;
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  let start = Math.max(0, Math.min(Number(offsetBytes) || 0, totalBytes));
  // Advance past UTF-8 continuation bytes so slices never split a multibyte char.
  while (start < totalBytes && (buffer[start] & 0xc0) === 0x80) start++;
  let end = Math.min(totalBytes, start + Math.max(1, Number(maxBytes) || 16384));
  if (end < totalBytes) {
    while (end > start && (buffer[end] & 0xc0) === 0x80) end--;
  }
  return {
    content: buffer.subarray(start, end).toString("utf8"),
    offsetBytes: start,
    nextOffsetBytes: end,
    totalBytes,
    eof: end >= totalBytes,
    sha256,
  };
}

export function getCompressMinBytes() {
  const raw = process.env.CODEX_SWARM_COMPRESS_MIN_BYTES;
  if (raw === undefined) return DEFAULT_COMPRESS_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_COMPRESS_MIN_BYTES;
  return parsed;
}

export function compressEventsFile(eventsFile, { minBytes = getCompressMinBytes() } = {}) {
  if (!eventsFile || minBytes === 0 || eventsFile.endsWith(".gz")) {
    return { compressed: false, reason: "disabled" };
  }
  let stat;
  try {
    stat = fs.statSync(eventsFile);
  } catch {
    return { compressed: false, reason: "missing" };
  }
  if (!stat.isFile() || stat.size < minBytes) {
    return { compressed: false, reason: "below_threshold", rawBytes: stat.size };
  }
  const gzPath = `${eventsFile}.gz`;
  const tmpPath = `${gzPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    const raw = fs.readFileSync(eventsFile);
    const gz = zlib.gzipSync(raw, { level: 6 });
    if (gz.length < 18 || gz[0] !== 0x1f || gz[1] !== 0x8b) {
      throw new Error("Invalid gzip output");
    }
    fs.writeFileSync(tmpPath, gz, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, gzPath);
    fs.unlinkSync(eventsFile);
    return {
      compressed: true,
      path: gzPath,
      rawBytes: raw.length,
      compressedBytes: gz.length,
      savedBytes: Math.max(0, raw.length - gz.length),
    };
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    return { compressed: false, reason: "error", error: err.message };
  }
}

export function analyzeEventsText(text) {
  let eventCount = 0;
  let commandCount = 0;
  let startupRitualCount = 0;
  let warningCount = 0;
  let benignWarningCount = 0;
  let reconnectCount = 0;
  let turnFailedEvents = 0;
  let turnCompletedEvents = 0;
  let usage = null;
  const activeCommands = new Map();
  let earlyStarts = 0;

  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }
    eventCount++;
    if (ev.type === "error") {
      const msg = String(ev.message || "");
      if (/reconnecting/i.test(msg)) reconnectCount++;
      else if (BENIGN_WARNING_RE.test(msg)) benignWarningCount++;
      else warningCount++;
    } else if (ev.type === "turn.failed") {
      turnFailedEvents++;
    } else if (ev.type === "turn.completed") {
      turnCompletedEvents++;
      if (ev.usage) usage = ev.usage;
    } else if (ev.type === "item.started" && ev.item) {
      const it = ev.item;
      if (it.type === "command_execution" || it.type === "mcp_tool_call") {
        earlyStarts++;
        const probe = it.type === "command_execution"
          ? String(it.command || "")
          : `${it.server || ""} ${it.tool || ""}`;
        if (earlyStarts <= 5 && STARTUP_RITUAL_RE.test(probe)) startupRitualCount++;
      }
      if (it.type === "command_execution") {
        commandCount++;
        activeCommands.set(it.id || `cmd-${commandCount}`, String(it.command || ""));
      }
    } else if (ev.type === "item.completed" && ev.item) {
      const it = ev.item;
      if (it.type === "command_execution") {
        if (it.id && activeCommands.has(it.id)) activeCommands.delete(it.id);
        else if (!it.id) commandCount++;
      } else if (it.type === "error") {
        const msg = String(it.message || "");
        if (BENIGN_WARNING_RE.test(msg)) benignWarningCount++;
        else warningCount++;
      }
    } else if (ev.type === "swarm.retry") {
      activeCommands.clear();
    }
  }

  const unclosedCommands = [...activeCommands.values()];
  const interactiveHangSuspected = unclosedCommands.some((cmd) => INTERACTIVE_CMD_RE.test(cmd));
  return {
    eventCount,
    commandCount,
    unclosedCommandCount: unclosedCommands.length,
    interactiveHangSuspected,
    startupRitualCount,
    warningCount,
    benignWarningCount,
    reconnectCount,
    turnFailedEvents,
    turnCompletedEvents,
    usage,
  };
}

function fileSizeSafe(p) {
  if (!p) return 0;
  try { return fs.statSync(p).size; } catch { return 0; }
}

function msBetween(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, b - a);
}

function computeCacheHitRate(usage) {
  const input = Number(usage?.input_tokens || 0);
  const cached = Number(usage?.cached_input_tokens || 0);
  if (input <= 0) return null;
  return Number((cached / input).toFixed(4));
}

export function recordRuntimeTurnTelemetry(dataDir, {
  swarmId, contextId = null, workerName, turn = 1, threadId = null,
  harness = "codex", backend = "app-server", pure = false, model = null, effort = "medium",
  sandbox = "read-only", worktree = false, autoWorktree = false, allowSharedCheckout = false,
  dispatchOrigin = "direct_add", outcome = "succeeded", errorKind = null, retryCount = 0,
  queuedAt = null, startedAt = null, firstProgressAt = null, finishedAt = null,
  promptBytes = 0, commandCount = 0, startupRitualCount = 0, interactiveHangSuspected = false,
  peerWakeStreak = 0, usage = null, usageComplete = false, transcriptFile = null, compress = true,
} = {}) {
  try {
    if (!dataDir || !swarmId || !workerName) return null;
    const build = getBuildInfo();
    const doneAt = finishedAt || new Date().toISOString();
    const normUsage = usage ? {
      input_tokens: Number(usage.input_tokens ?? usage.inputTokens ?? 0),
      cached_input_tokens: Number(usage.cached_input_tokens ?? usage.cachedInputTokens ?? 0),
      output_tokens: Number(usage.output_tokens ?? usage.outputTokens ?? 0),
      reasoning_output_tokens: Number(usage.reasoning_output_tokens ?? usage.reasoningOutputTokens ?? 0),
    } : null;
    let eventsBytes = fileSizeSafe(transcriptFile);
    let eventsDiskBytes = eventsBytes;
    let eventsCompressed = false;
    if (compress && transcriptFile && fs.existsSync(transcriptFile)) {
      const res = compressEventsFile(transcriptFile);
      if (res.compressed) {
        eventsCompressed = true;
        eventsBytes = res.rawBytes;
        eventsDiskBytes = res.compressedBytes;
      }
    }
    const entry = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      source: "ledger",
      ts: doneAt,
      pluginVersion: build.pluginVersion,
      gitHead: build.gitHead,
      swarmId,
      contextId,
      workerName,
      turn,
      threadId,
      harness: harness || "codex",
      backend,
      dispatchOrigin,
      mode: backend === "exec" ? "exec" : backend || "app-server",
      model,
      reasoningEffort: effort,
      sandbox,
      worktree: Boolean(worktree),
      autoWorktree: Boolean(autoWorktree),
      allowSharedCheckout: Boolean(allowSharedCheckout),
      pure: Boolean(pure),
      queuedAt,
      startedAt,
      firstProgressAt,
      finishedAt: doneAt,
      queueDelayMs: msBetween(queuedAt, startedAt),
      durationMs: msBetween(startedAt, doneAt),
      timeToFirstProgressMs: msBetween(startedAt, firstProgressAt),
      promptBytes: Number(promptBytes) || 0,
      eventsBytes,
      eventsDiskBytes,
      eventsCompressed,
      commandCount: Number(commandCount) || 0,
      startupRitualCount: Number(startupRitualCount) || 0,
      interactiveHangSuspected: Boolean(interactiveHangSuspected),
      peerWakeStreak: Number(peerWakeStreak) || 0,
      outcome,
      errorKind: outcome === "succeeded" ? null : errorKind,
      retryCount: Number(retryCount) || 0,
      usage: normUsage,
      usageComplete: Boolean(usageComplete && normUsage),
      cacheHitRate: computeCacheHitRate(normUsage),
    };
    const file = path.join(telemetryDir(dataDir), `turns-${utcDateStamp(doneAt)}.jsonl`);
    appendJsonlBestEffort(file, entry);
    return entry;
  } catch {
    return null;
  }
}

export function recordTurnTelemetry(dataDir, { spec, meta, receipt, runtime, compress = true } = {}) {
  try {
    if (!dataDir || !spec || !receipt) return null;
    const build = getBuildInfo();
    const tMeta = spec.telemetry || {};
    const evData = readEventsBuffer(spec.eventsFile);
    const evText = evData ? evData.buffer.toString("utf8") : "";
    const evStats = analyzeEventsText(evText);
    const rawEventsBytes = evData ? evData.buffer.length : 0;

    let compressed = Boolean(evData?.compressed);
    let compressedEventsBytes = evData?.diskBytes || 0;
    if (compress && !compressed && spec.eventsFile) {
      const res = compressEventsFile(spec.eventsFile);
      if (res.compressed) {
        compressed = true;
        compressedEventsBytes = res.compressedBytes;
      }
    }

    const startedAt = receipt.startedAt || runtime?.startedAt || meta?.startedAt || null;
    const finishedAt = receipt.finishedAt || meta?.finishedAt || new Date().toISOString();
    const firstProgressAt = runtime?.firstProgressAt || null;
    const usage = receipt.usage || evStats.usage || null;

    const entry = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      source: "ledger",
      ts: finishedAt,
      pluginVersion: build.pluginVersion,
      gitHead: build.gitHead,
      swarmId: spec.swarmId,
      contextId: tMeta.contextId ?? null,
      workerName: spec.name,
      turn: spec.turn,
      threadId: receipt.threadId || meta?.threadId || null,
      reservationId: receipt.reservationId || spec.reservationId || null,
      dispatchId: receipt.dispatchId || spec.dispatchId || null,
      pipelineId: spec.pipelineRef?.pipelineId || null,
      nodeId: spec.pipelineRef?.nodeId || null,
      dispatchOrigin: tMeta.dispatchOrigin || (spec.action === "resume" ? "resume" : spec.pipelineRef ? "pipeline" : "direct_spawn"),
      mode: spec.action || "exec",
      model: spec.model || null,
      reasoningEffort: spec.reasoningEffort || null,
      preset: spec.preset || "default",
      qualityProfile: spec.qualityProfile || "standard",
      sandbox: spec.sandbox || null,
      worktree: Boolean(spec.worktree || spec.workspace?.provider === "managed" || meta?.worktreePath),
      autoWorktree: Boolean(tMeta.autoWorktree || meta?.autoWorktree),
      allowSharedCheckout: Boolean(tMeta.allowSharedCheckout),
      pure: Boolean(spec.pure ?? tMeta.pure ?? meta?.pure),
      isolatedContext: Boolean(spec.isolatedContext),
      hasVerifyCmd: Array.isArray(spec.verifyCmd) && spec.verifyCmd.length > 0,
      verdictRequired: Boolean(spec.verdictRequired),
      queuedAt: tMeta.queuedAt || null,
      startedAt,
      firstProgressAt,
      finishedAt,
      queueDelayMs: msBetween(tMeta.queuedAt, startedAt),
      durationMs: msBetween(startedAt, finishedAt),
      timeToFirstProgressMs: msBetween(startedAt, firstProgressAt),
      maxSilenceSec: runtime?.maxSilenceSec ?? 0,
      stallCount: Array.isArray(runtime?.stallIntervals) ? runtime.stallIntervals.length : 0,
      promptBytes: tMeta.promptBytes ?? fileSizeSafe(spec.promptPath),
      briefBytes: tMeta.briefBytes ?? null,
      boardPostsInjected: tMeta.boardPostsInjected ?? null,
      boardPeerReportsInjected: tMeta.boardPeerReportsInjected ?? null,
      boardDeferredCount: tMeta.boardDeferredCount ?? null,
      attachmentCount: tMeta.attachmentCount ?? (Array.isArray(spec.attachments) ? spec.attachments.length : 0),
      attachmentBytes: tMeta.attachmentBytes ?? null,
      lastMdBytes: fileSizeSafe(spec.lastMessageFile),
      stderrBytes: fileSizeSafe(spec.stderrFile),
      eventsBytes: rawEventsBytes,
      eventsDiskBytes: compressedEventsBytes,
      eventsCompressed: compressed,
      commandCount: evStats.commandCount,
      unclosedCommandCount: evStats.unclosedCommandCount,
      interactiveHangSuspected: evStats.interactiveHangSuspected,
      startupRitualCount: evStats.startupRitualCount,
      warningCount: evStats.warningCount,
      benignWarningCount: evStats.benignWarningCount,
      reconnectCount: evStats.reconnectCount,
      outcome: receipt.outcome,
      exitCode: receipt.exitCode ?? null,
      exitSignal: receipt.exitSignal ?? null,
      errorKind: receipt.errorKind ?? null,
      retryCount: receipt.retryCount ?? 0,
      attempts: Array.isArray(receipt.attempts)
        ? receipt.attempts.map((a) => ({
            attempt: a.attempt,
            strategy: a.strategy || null,
            errorKind: a.errorKind || null,
            exitCode: a.exitCode ?? null,
            durationMs: msBetween(a.startedAt, a.finishedAt),
          }))
        : [],
      verifyStatus: receipt.verifyStatus ?? null,
      verifyExitCode: receipt.verifyExitCode ?? null,
      usage,
      usageComplete: Boolean(receipt.usageComplete),
      cacheHitRate: computeCacheHitRate(usage),
    };

    const file = path.join(telemetryDir(dataDir), `turns-${utcDateStamp(finishedAt)}.jsonl`);
    appendJsonlBestEffort(file, entry);
    return entry;
  } catch {
    return null;
  }
}

export function recordOpTelemetry(dataDir, {
  tool,
  durationMs,
  ok = true,
  errorCode = null,
  args = {},
  resultMeta = {},
  responseBytes = 0,
} = {}) {
  try {
    if (!dataDir || !tool) return false;
    const ts = new Date().toISOString();
    const build = getBuildInfo();
    const entry = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      ts,
      pluginVersion: build.pluginVersion,
      gitHead: build.gitHead,
      tool,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      ok: Boolean(ok),
      errorCode: ok ? null : (errorCode || "ERROR"),
      swarmId: resultMeta.swarmId ?? (typeof args.swarmId === "string" ? args.swarmId : null),
      contextId: resultMeta.contextId ?? (typeof args.contextId === "string" ? args.contextId : null),
      action: typeof args.action === "string" ? args.action : null,
      pause: args.pause === true ? true : undefined,
      compact: args.compact === true ? true : undefined,
      maxConcurrent: resultMeta.maxConcurrent ?? undefined,
      selectionSource: resultMeta.selectionSource ?? undefined,
      selectionError: resultMeta.selectionError ?? undefined,
      mergeCheckStatus: resultMeta.mergeCheckStatus ?? undefined,
      overlapCount: resultMeta.overlapCount ?? undefined,
      responseBytes: Number(responseBytes) || 0,
    };
    const file = path.join(telemetryDir(dataDir), `ops-${utcDateStamp(ts)}.jsonl`);
    return appendJsonlBestEffort(file, entry);
  } catch {
    return false;
  }
}

function readJsonSafeLocal(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

function readJsonlFile(filePath) {
  const out = [];
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { out.push(JSON.parse(trimmed)); } catch { /* ignore */ }
  }
  return out;
}

export function backfillHistoricalTelemetry(dataDir) {
  const swarmsRoot = path.join(dataDir, "swarms");
  if (!fs.existsSync(swarmsRoot)) return { indexed: 0, skippedExisting: 0, file: null };

  // Collect already-recorded keys from ledger + existing backfill to avoid duplicates.
  const seen = new Set();
  const tDir = telemetryDir(dataDir);
  if (fs.existsSync(tDir)) {
    for (const f of fs.readdirSync(tDir)) {
      if (!f.startsWith("turns-") || !f.endsWith(".jsonl")) continue;
      for (const rec of readJsonlFile(path.join(tDir, f))) {
        seen.add(`${rec.swarmId}::${rec.workerName}::${rec.turn}`);
      }
    }
  }

  const added = [];
  let skippedExisting = 0;
  for (const swarmId of fs.readdirSync(swarmsRoot).sort()) {
    const sDir = path.join(swarmsRoot, swarmId);
    const swarm = readJsonSafeLocal(path.join(sDir, "swarm.json"));
    const workersDir = path.join(sDir, "workers");
    if (!fs.existsSync(workersDir)) continue;
    for (const workerName of fs.readdirSync(workersDir).sort()) {
      const wDir = path.join(workersDir, workerName);
      const meta = readJsonSafeLocal(path.join(wDir, "meta.json"));
      if (!meta) continue;
      // Skip currently active turn; only backfill completed/historical turns.
      const activeTurn = ["starting", "running", "cancelling"].includes(meta.status) ? (meta.turnCount || 1) : null;
      const specFiles = fs.readdirSync(wDir).filter((f) => /^turn-\d+\.spec\.json$/.test(f)).sort();
      for (const sf of specFiles) {
        const turn = Number(/^turn-(\d+)\.spec\.json$/.exec(sf)[1]);
        if (turn === activeTurn) continue;
        const key = `${swarmId}::${workerName}::${turn}`;
        if (seen.has(key)) { skippedExisting++; continue; }

        const spec = readJsonSafeLocal(path.join(wDir, sf)) || {};
        const receipt = readJsonSafeLocal(path.join(wDir, `turn-${turn}.result.json`));
        const isLatest = turn === (meta.turnCount || 1);
        const evPath = path.join(wDir, `turn-${turn}.events.jsonl`);
        const evData = readEventsBuffer(evPath);
        const evStats = evData ? analyzeEventsText(evData.buffer.toString("utf8")) : analyzeEventsText("");
        const outcome = receipt?.outcome
          || (isLatest ? (meta.status === "waiting" ? "succeeded" : meta.status) : (evStats.turnCompletedEvents > 0 ? "succeeded" : "failed"));
        const startedAt = receipt?.startedAt || (isLatest ? meta.startedAt : null) || swarm?.createdAt || null;
        const finishedAt = receipt?.finishedAt || (isLatest ? meta.finishedAt : null) || startedAt || new Date().toISOString();
        const usage = receipt?.usage || (isLatest ? meta.usage : null) || evStats.usage || null;
        const tMeta = spec.telemetry || {};

        added.push({
          schemaVersion: TELEMETRY_SCHEMA_VERSION,
          source: "backfill",
          ts: finishedAt,
          pluginVersion: "pre-v0.5",
          gitHead: null,
          swarmId,
          contextId: swarm?.contextId ?? null,
          workerName,
          turn,
          threadId: receipt?.threadId || (isLatest ? meta.threadId : null) || null,
          pipelineId: spec.pipelineRef?.pipelineId || meta.pipelineRef?.pipelineId || null,
          nodeId: spec.pipelineRef?.nodeId || meta.pipelineRef?.nodeId || null,
          dispatchOrigin: tMeta.dispatchOrigin || (spec.action === "resume" ? "resume" : spec.pipelineRef ? "pipeline" : "direct_spawn"),
          mode: spec.action || meta.mode || "exec",
          model: spec.model || meta.model || null,
          reasoningEffort: spec.reasoningEffort || meta.reasoningEffort || null,
          preset: spec.preset || meta.preset || null,
          qualityProfile: spec.qualityProfile || meta.qualityProfile || null,
          sandbox: spec.sandbox || meta.sandbox || null,
          worktree: Boolean(spec.worktree || meta.worktree || meta.worktreePath),
          autoWorktree: Boolean(tMeta.autoWorktree || meta.autoWorktree),
          pure: Boolean(spec.pure ?? tMeta.pure ?? meta.pure),
          isolatedContext: Boolean(spec.isolatedContext ?? meta.isolatedContext),
          hasVerifyCmd: Array.isArray(spec.verifyCmd) && spec.verifyCmd.length > 0,
          verdictRequired: Boolean(spec.verdictRequired ?? meta.verdictRequired),
          startedAt,
          finishedAt,
          durationMs: msBetween(startedAt, finishedAt),
          timeToFirstProgressMs: null,
          queueDelayMs: null,
          maxSilenceSec: 0,
          stallCount: 0,
          promptBytes: fileSizeSafe(path.join(wDir, `turn-${turn}.prompt.md`)),
          lastMdBytes: fileSizeSafe(path.join(wDir, `turn-${turn}.last.md`)),
          stderrBytes: fileSizeSafe(path.join(wDir, `turn-${turn}.stderr.log`)),
          eventsBytes: evData ? evData.buffer.length : 0,
          eventsDiskBytes: evData ? evData.diskBytes : 0,
          eventsCompressed: Boolean(evData?.compressed),
          commandCount: evStats.commandCount,
          unclosedCommandCount: evStats.unclosedCommandCount,
          interactiveHangSuspected: evStats.interactiveHangSuspected,
          startupRitualCount: evStats.startupRitualCount,
          warningCount: evStats.warningCount,
          benignWarningCount: evStats.benignWarningCount,
          reconnectCount: evStats.reconnectCount,
          outcome,
          exitCode: receipt?.exitCode ?? (isLatest ? meta.exitCode : null),
          errorKind: receipt?.errorKind ?? null,
          retryCount: receipt?.retryCount ?? (isLatest ? (meta.retryCount || 0) : 0),
          attempts: receipt?.attempts || [],
          verifyStatus: receipt?.verifyStatus ?? (isLatest ? meta.verifyStatus : null),
          usage,
          usageComplete: Boolean(receipt?.usageComplete ?? usage),
          cacheHitRate: computeCacheHitRate(usage),
        });
        seen.add(key);
      }
    }
  }

  const outPath = path.join(tDir, "turns-backfill.jsonl");
  if (added.length) {
    fs.mkdirSync(tDir, { recursive: true });
    fs.appendFileSync(outPath, added.map((r) => JSON.stringify(r)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  }
  return { indexed: added.length, skippedExisting, file: outPath };
}

export function compactHistoricalLogs(dataDir, { minBytes = DEFAULT_COMPRESS_MIN_BYTES, dryRun = false } = {}) {
  const swarmsRoot = path.join(dataDir, "swarms");
  if (!fs.existsSync(swarmsRoot)) {
    return { dryRun, scanned: 0, compressed: 0, skippedActive: 0, savedBytes: 0, rawBytes: 0, compressedBytes: 0 };
  }
  let scanned = 0;
  let compressed = 0;
  let skippedActive = 0;
  let rawBytes = 0;
  let compressedBytes = 0;
  let savedBytes = 0;

  for (const swarmId of fs.readdirSync(swarmsRoot)) {
    const sDir = path.join(swarmsRoot, swarmId);
    const workersDir = path.join(sDir, "workers");
    if (fs.existsSync(workersDir)) {
      for (const workerName of fs.readdirSync(workersDir)) {
        const wDir = path.join(workersDir, workerName);
        const meta = readJsonSafeLocal(path.join(wDir, "meta.json"));
        const activeTurn = meta && ["starting", "running", "cancelling"].includes(meta.status)
          ? (meta.turnCount || 1)
          : null;
        for (const f of fs.readdirSync(wDir)) {
          const m = /^turn-(\d+)\.events\.jsonl$/.exec(f);
          if (!m) continue;
          const turn = Number(m[1]);
          scanned++;
          if (turn === activeTurn) { skippedActive++; continue; }
          const full = path.join(wDir, f);
          const size = fileSizeSafe(full);
          if (size < minBytes) continue;
          if (dryRun) {
            compressed++;
            rawBytes += size;
            const estGz = Math.round(size * 0.16);
            compressedBytes += estGz;
            savedBytes += Math.max(0, size - estGz);
          } else {
            const res = compressEventsFile(full, { minBytes });
            if (res.compressed) {
              compressed++;
              rawBytes += res.rawBytes;
              compressedBytes += res.compressedBytes;
              savedBytes += res.savedBytes;
            }
          }
        }
      }
    }
    // Also compact v0.6 Zero-DAG transcripts/*.jsonl (skipping currently working workers).
    const transcriptsDir = path.join(sDir, "transcripts");
    if (fs.existsSync(transcriptsDir)) {
      const members = readJsonSafeLocal(path.join(sDir, "members.json")) || {};
      for (const f of fs.readdirSync(transcriptsDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const wName = f.slice(0, -".jsonl".length);
        scanned++;
        const member = members[wName];
        if (member && !member.killed && (member.state === "working" || member.retrying)) {
          skippedActive++;
          continue;
        }
        const full = path.join(transcriptsDir, f);
        const size = fileSizeSafe(full);
        if (size < minBytes) continue;
        if (dryRun) {
          compressed++;
          rawBytes += size;
          const estGz = Math.round(size * 0.16);
          compressedBytes += estGz;
          savedBytes += Math.max(0, size - estGz);
        } else {
          const res = compressEventsFile(full, { minBytes });
          if (res.compressed) {
            compressed++;
            rawBytes += res.rawBytes;
            compressedBytes += res.compressedBytes;
            savedBytes += res.savedBytes;
          }
        }
      }
    }
  }
  return { dryRun, scanned, compressed, skippedActive, rawBytes, compressedBytes, savedBytes };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function countBy(items, fn) {
  const map = {};
  for (const item of items) {
    const k = fn(item);
    const key = k === null || k === undefined || k === "" ? "unset" : String(k);
    map[key] = (map[key] || 0) + 1;
  }
  return map;
}

function scanDiskFootprint(dataDir) {
  let totalBytes = 0;
  let rawEventsBytes = 0;
  let gzEventsBytes = 0;
  let rawEventsFiles = 0;
  let gzEventsFiles = 0;
  const stack = [dataDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "worktrees") continue;
        stack.push(full);
      } else if (ent.isFile()) {
        const sz = fileSizeSafe(full);
        totalBytes += sz;
        if (ent.name.endsWith(".events.jsonl") || (cur.endsWith(`${path.sep}transcripts`) && ent.name.endsWith(".jsonl"))) {
          rawEventsBytes += sz; rawEventsFiles++;
        } else if (ent.name.endsWith(".events.jsonl.gz") || (cur.endsWith(`${path.sep}transcripts`) && ent.name.endsWith(".jsonl.gz"))) {
          gzEventsBytes += sz; gzEventsFiles++;
        }
      }
    }
  }
  return { totalBytes, rawEventsBytes, gzEventsBytes, rawEventsFiles, gzEventsFiles };
}

export function summarizeTelemetry(dataDir, { days = 7, includeBackfill = true } = {}) {
  const tDir = telemetryDir(dataDir);
  const cutoffMs = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const turnsByKey = new Map();
  const ops = [];

  if (fs.existsSync(tDir)) {
    const files = fs.readdirSync(tDir).sort();
    for (const f of files) {
      if (f.startsWith("turns-") && f.endsWith(".jsonl")) {
        if (!includeBackfill && f === "turns-backfill.jsonl") continue;
        for (const rec of readJsonlFile(path.join(tDir, f))) {
          const tsMs = Date.parse(rec.ts || rec.finishedAt || rec.startedAt || "");
          if (cutoffMs && Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
          const key = `${rec.swarmId}::${rec.workerName}::${rec.turn}`;
          // Prefer real-time ledger records over backfill duplicates.
          if (!turnsByKey.has(key) || rec.source === "ledger") turnsByKey.set(key, rec);
        }
      } else if (f.startsWith("ops-") && f.endsWith(".jsonl")) {
        for (const rec of readJsonlFile(path.join(tDir, f))) {
          const tsMs = Date.parse(rec.ts || "");
          if (cutoffMs && Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
          ops.push(rec);
        }
      }
    }
  }

  const turns = [...turnsByKey.values()];
  const swarms = new Set(turns.map((t) => t.swarmId));
  const workers = new Set(turns.map((t) => `${t.swarmId}::${t.workerName}`));
  const durations = turns.map((t) => t.durationMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const firstProg = turns.map((t) => t.timeToFirstProgressMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const queueDelays = turns.map((t) => t.queueDelayMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);

  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let startupRitualTurns = 0;
  let interactiveHangTurns = 0;
  let stallTurns = 0;
  let benignWarningTurns = 0;
  let deferredBoardTurns = 0;
  let totalRetries = 0;
  let retriedTurns = 0;
  let retriedRecovered = 0;

  for (const t of turns) {
    if (t.usage) {
      inputTokens += Number(t.usage.input_tokens || 0);
      cachedTokens += Number(t.usage.cached_input_tokens || 0);
      outputTokens += Number(t.usage.output_tokens || 0);
      reasoningTokens += Number(t.usage.reasoning_output_tokens || 0);
    }
    if ((t.startupRitualCount || 0) > 0) startupRitualTurns++;
    if (t.interactiveHangSuspected) interactiveHangTurns++;
    if ((t.stallCount || 0) > 0 || (t.maxSilenceSec || 0) >= 300) stallTurns++;
    if ((t.benignWarningCount || 0) > 0) benignWarningTurns++;
    if ((t.boardDeferredCount || 0) > 0) deferredBoardTurns++;
    if ((t.retryCount || 0) > 0) {
      retriedTurns++;
      totalRetries += t.retryCount;
      if (t.outcome === "succeeded") retriedRecovered++;
    }
  }

  const outcomes = countBy(turns, (t) => t.outcome);
  const errorKinds = countBy(turns.filter((t) => t.errorKind), (t) => t.errorKind);
  const harnesses = countBy(turns, (t) => t.harness || "codex");
  const efforts = countBy(turns, (t) => t.reasoningEffort);
  const sandboxes = countBy(turns, (t) => t.sandbox);
  const origins = countBy(turns, (t) => t.dispatchOrigin);
  const worktreeCount = turns.filter((t) => t.worktree).length;
  const autoWorktreeCount = turns.filter((t) => t.autoWorktree).length;
  const pureCount = turns.filter((t) => t.pure).length;
  const isolatedCount = turns.filter((t) => t.isolatedContext).length;
  const verifyCount = turns.filter((t) => t.hasVerifyCmd).length;

  const opTools = countBy(ops, (o) => o.tool);
  const opErrors = ops.filter((o) => !o.ok).length;
  const dashboardOps = ops.filter((o) => o.tool === "swarm_dashboard" || o.tool === "app_get_state");
  const selectionSources = countBy(dashboardOps.filter((o) => o.selectionSource), (o) => o.selectionSource);
  const disk = scanDiskFootprint(dataDir);

  const anomalies = [];
  if (turns.length && startupRitualTurns / turns.length >= 0.25) {
    anomalies.push(`High startup ritual rate: ${startupRitualTurns}/${turns.length} turns ran RTK/mem-search/claude-mem probes.`);
  }
  if (interactiveHangTurns > 0) {
    anomalies.push(`Interactive command hangs suspected in ${interactiveHangTurns} turn(s) (python -i / sys.stdin).`);
  }
  if ((errorKinds.hard_quota || 0) > 0) {
    anomalies.push(`Hard quota errors observed in ${errorKinds.hard_quota} turn(s).`);
  }
  if (disk.rawEventsBytes > 100 * 1024 * 1024) {
    anomalies.push(`Uncompressed events.jsonl footprint is ${(disk.rawEventsBytes / (1024 * 1024)).toFixed(1)} MB (${disk.rawEventsFiles} files); run compact_logs.`);
  }
  if (dashboardOps.length >= 10 && (selectionSources.explicit_missing || 0) + (selectionSources.context_unbound || 0) > dashboardOps.length * 0.2) {
    anomalies.push(`Dashboard unbound/missing rate exceeds 20% (${JSON.stringify(selectionSources)}).`);
  }

  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    windowDays: days,
    counts: {
      turns: turns.length,
      ledgerTurns: turns.filter((t) => t.source === "ledger").length,
      backfillTurns: turns.filter((t) => t.source === "backfill").length,
      swarms: swarms.size,
      workers: workers.size,
      ops: ops.length,
      opErrors,
    },
    outcomes,
    errorKinds,
    retries: { totalRetries, retriedTurns, retriedRecovered },
    latencyMs: {
      totalWorkerSec: Math.round(durations.reduce((s, v) => s + v, 0) / 1000),
      durationP50: percentile(durations, 50),
      durationP90: percentile(durations, 90),
      durationP95: percentile(durations, 95),
      durationMax: durations.length ? durations[durations.length - 1] : null,
      coldStartP50: percentile(firstProg, 50),
      coldStartP90: percentile(firstProg, 90),
      queueDelayP50: percentile(queueDelays, 50),
      queueDelayP90: percentile(queueDelays, 90),
    },
    tokens: {
      inputTokens,
      cachedTokens,
      uncachedInputTokens: Math.max(0, inputTokens - cachedTokens),
      outputTokens,
      reasoningTokens,
      cacheHitRate: inputTokens > 0 ? Number((cachedTokens / inputTokens).toFixed(4)) : null,
    },
    hygiene: {
      startupRitualTurns,
      interactiveHangTurns,
      stallTurns,
      benignWarningTurns,
      deferredBoardTurns,
    },
    adoption: {
      harnesses,
      efforts,
      sandboxes,
      origins,
      worktreeTurns: worktreeCount,
      autoWorktreeTurns: autoWorktreeCount,
      pureTurns: pureCount,
      isolatedTurns: isolatedCount,
      verifyCmdTurns: verifyCount,
    },
    ops: {
      byTool: opTools,
      dashboardSelectionSources: selectionSources,
    },
    disk,
    anomalies,
  };
}

export function formatTelemetrySummary(s) {
  const mb = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
  const sec = (ms) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)}s`);
  const pct = (n, d) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "—");
  const lines = [
    `Codex Swarm Telemetry Summary (window=${s.windowDays > 0 ? `${s.windowDays}d` : "all"})`,
    `- Volume: ${s.counts.turns} turns (${s.counts.ledgerTurns} live ledger, ${s.counts.backfillTurns} backfill) across ${s.counts.swarms} swarms / ${s.counts.workers} workers | ${s.counts.ops} MCP ops (${s.counts.opErrors} errors)`,
    `- Outcomes: ${JSON.stringify(s.outcomes)} | ErrorKinds: ${JSON.stringify(s.errorKinds)} | Retries: ${s.retries.totalRetries} (${s.retries.retriedRecovered}/${s.retries.retriedTurns} turns recovered)`,
    `- Latency: compute=${(s.latencyMs.totalWorkerSec / 3600).toFixed(2)}h | p50=${sec(s.latencyMs.durationP50)} p90=${sec(s.latencyMs.durationP90)} p95=${sec(s.latencyMs.durationP95)} max=${sec(s.latencyMs.durationMax)} | coldStart p50=${sec(s.latencyMs.coldStartP50)} | queueDelay p50=${sec(s.latencyMs.queueDelayP50)}`,
    `- Tokens: in=${s.tokens.inputTokens.toLocaleString()} (cache=${s.tokens.cacheHitRate != null ? `${(s.tokens.cacheHitRate * 100).toFixed(2)}%` : "—"}, uncached=${s.tokens.uncachedInputTokens.toLocaleString()}) out=${s.tokens.outputTokens.toLocaleString()}`,
    `- Hygiene: startupRituals=${s.hygiene.startupRitualTurns} (${pct(s.hygiene.startupRitualTurns, s.counts.turns)}), interactiveHangs=${s.hygiene.interactiveHangTurns}, stalls=${s.hygiene.stallTurns}, deferredBoard=${s.hygiene.deferredBoardTurns}`,
    `- Adoption: harnesses=${JSON.stringify(s.adoption.harnesses || { codex: s.counts.turns })} | efforts=${JSON.stringify(s.adoption.efforts)} | sandboxes=${JSON.stringify(s.adoption.sandboxes)} | worktree=${s.adoption.worktreeTurns} (auto=${s.adoption.autoWorktreeTurns}) | pure=${s.adoption.pureTurns} | isolated=${s.adoption.isolatedTurns} | verifyCmd=${s.adoption.verifyCmdTurns}`,
    `- Ops: dashboardSelection=${JSON.stringify(s.ops.dashboardSelectionSources)} | tools=${JSON.stringify(s.ops.byTool)}`,
    `- Disk: total=${mb(s.disk.totalBytes)} | rawEvents=${mb(s.disk.rawEventsBytes)} (${s.disk.rawEventsFiles} files) | gzEvents=${mb(s.disk.gzEventsBytes)} (${s.disk.gzEventsFiles} files)`,
  ];
  if (s.anomalies.length) {
    lines.push("- Anomalies:");
    for (const a of s.anomalies) lines.push(`  ! ${a}`);
  } else {
    lines.push("- Anomalies: none");
  }
  return lines.join("\n");
}
