#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  listSwarmArtifacts,
  publishNamedArtifact,
  readFilePageUtf8,
  resolveArtifact,
} from "./artifacts.mjs";
import { QUALITY_PROFILES, WORKER_PRESETS } from "./prompt-presets.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  MAX_CONCURRENT_LIMIT,
  QUOTA_TIERS,
  setMaxConcurrent,
  setQuotaTier,
} from "./quota-tiers.mjs";
import {
  backfillHistoricalTelemetry,
  compactHistoricalLogs,
  formatTelemetrySummary,
  recordOpTelemetry,
  summarizeTelemetry,
} from "./telemetry.mjs";
import {
  cancelPipeline,
  createPipeline,
  getPipeline,
  isWriteSandbox,
  writerTarget,
  expandFanOutReduce,
  retryPipelineNodes,
  tickAllSwarmPipelines,
  tickPipeline,
  tickSwarmPipelines,
} from "./pipeline.mjs";
import {
  appendBoardPost,
  createSwarm,
  getActiveSwarmId,
  getDashboardState,
  getDataDir,
  getMaxConcurrent,
  getWorkerDetail,
  killWorkers,
  listGlobalRunningWorkers,
  listSwarms,
  PLUGIN_ROOT,
  readBoard,
  readWorkerOutput,
  resolveSwarm,
  sendToWorker,
  spawnWorkers,
  waitForWorkers,
} from "./swarm-core.mjs";

const SERVER_NAME = "codex-swarm";
const SERVER_VERSION = "0.4.0";
const APP_URI = "ui://codex-swarm/dashboard.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
  "2026-01-26",
]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function loadDashboardHtml() {
  const htmlPath =
    process.env.CODEX_SWARM_APP_HTML ||
    path.join(PLUGIN_ROOT, "ui", "dist", "dashboard.html");
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Dashboard HTML not found at ${htmlPath}. Run 'npm run build' in ui/.`);
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

function formatDuration(startIso, endIso) {
  if (!startIso) return "-";
  const s = Date.parse(startIso);
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return "-";
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function formatQuality(item) {
  const q = item.quality || item;
  const verify = item.verifyStatus || q.verifyStatus;
  const queue = item.queueReason || q.queueReason;
  return [
    verify && `verify=${verify}`,
    q.verifyRevisions && `revisions=${q.verifyRevisions}/${q.maxRevisions}`,
    q.maxReviewRounds && `review=${q.reviewRounds}/${q.maxReviewRounds}`,
    q.lastVerdict && `verdict=${q.lastVerdict}`,
    item.quality && q.status && `gate=${q.status}`,
    queue && `queued=${queue}`,
    q.errorCode,
  ].filter(Boolean).map(part => ` ${part}`).join("");
}

function formatWorkerRow(w) {
  const dur = formatDuration(w.startedAt, w.finishedAt);
  const tid = w.threadId ? w.threadId.slice(0, 8) : "-";
  const wt = w.worktree ? " worktree" : "";
  const pureTag = w.pure ? " pure" : "";
  const mdl = w.model ? ` model=${w.model}` : "";
  const usageStr = w.usage
    ? ` tok=${w.usage.input_tokens || 0}/${w.usage.output_tokens || 0}`
    : "";
  const retry = w.retrying || w.retryCount
    ? ` ${w.retrying ? "retrying" : "retries"}=${w.retryCount || 0}/${w.retryMax ?? "?"}${w.retryKind ? `(${w.retryKind})` : ""}${w.nextRetryAt ? ` next=${w.nextRetryAt}` : ""}`
    : "";
  const stall = w.stall && w.stall.level !== "ok" ? ` stall=${w.stall.level}(${w.stall.silenceSec}s)` : "";
  const config = [w.reasoningEffort, w.preset, w.qualityProfile].filter(Boolean).join("/");
  const detail = w.lastSummary || (!w.error && w.latestActivity);
  const summary = detail
    ? `\n    ↳ ${detail.replace(/\n/g, " ").slice(0, 220)}`
    : w.error
      ? `\n    ! ${w.error.slice(0, 220)}`
      : "";
  return `- @${w.name} [${w.status}] role=${w.role} mode=${w.mode} sandbox=${w.sandbox}${wt}${pureTag}${mdl}${config ? ` ${config}` : ""} turn=${w.turnCount} thread=${tid} elapsed=${dur}${retry}${stall}${formatQuality(w)}${usageStr}${summary}`;
}

function formatNodeRow(n) {
  const deps = n.dependsOn?.length ? ` deps=[${n.dependsOn.join(",")}]` : "";
  return `- ${n.id} (@${n.workerName}) [${n.state}]${deps}${n.turn ? ` turn=${n.turn}` : ""}${formatQuality(n)}${n.error ? ` ! ${n.error}` : ""}`;
}

function formatQuotaStatus({ quotaTier, globalRunningCount, maxConcurrent, maxConcurrentConfig }) {
  const capLabel = maxConcurrentConfig?.source === "settings"
    ? `custom cap ${maxConcurrent}`
    : maxConcurrentConfig?.source === "env"
      ? `env cap ${maxConcurrent}`
      : `cap ${maxConcurrent}`;
  return `Quota tier: ${quotaTier.id} (${capLabel}) | Global running Codex workers: ${globalRunningCount}/${maxConcurrent}`;
}

const EFFORT = { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "ultra"] };
const QUALITY_PROFILE = { type: "string", enum: Object.keys(QUALITY_PROFILES) };
const QUOTA_TIER = { type: "string", enum: Object.keys(QUOTA_TIERS) };
const PARALLELISM = { type: "integer", minimum: 1, maximum: MAX_CONCURRENT_LIMIT };
const NODE_ID = { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" };
const QUALITY_FIELDS = {
  preset: { type: "string", enum: Object.keys(WORKER_PRESETS) },
  qualityProfile: QUALITY_PROFILE,
  isolatedContext: { type: "boolean", description: "Exclude peer reports unless explicitly attached." },
  verdictRequired: { type: "boolean", description: "Require a PASS or REVISE verdict from an audit or judge worker." },
  verifyCmd: {
    type: "array", minItems: 1, maxItems: 64, items: { type: "string", maxLength: 8192 },
    description: "Trusted verification argv executed by the host in the worker checkout, outside the Codex sandbox.",
  },
  verifyTimeoutSec: { type: "integer", minimum: 1, maximum: 3600, description: "Verification timeout in seconds (default 300)." },
  maxRevisions: { type: "integer", minimum: 0, description: "Pipeline verification revisions (tier default or 1 with verifyCmd). Use queueIfBusy for automatic revisions in swarm_spawn." },
};
const WORKER_FIELDS = {
  ...QUALITY_FIELDS,
  allowSharedCheckout: { type: "boolean", default: false, description: "Allow concurrent writers in the same checkout without automatic isolation or serialization." },
  role: { type: "string", description: "Short role label (e.g. 'Code Reviewer', 'Backend Author')." },
  brief: { type: "string", description: "Clear assignment: what the worker owns, constraints, and what done looks like." },
  cwd: { type: "string", description: "Working directory override (absolute path)." },
  mode: {
    type: "string",
    enum: ["exec", "review"],
    description: "'exec' (default) runs codex exec; 'review' runs codex exec review.",
  },
  sandbox: {
    type: "string",
    enum: ["read-only", "workspace-write", "danger-full-access"],
    description: "Codex sandbox policy (default 'read-only'; use 'workspace-write' for code editors).",
  },
  worktree: {
    type: "boolean",
    description: "If true, runs the worker in an isolated Git worktree (defaults to plugin-managed worktree with tracked branch & path).",
  },
  worktreeStrategy: {
    type: "string",
    enum: ["managed", "codex"],
    description: "'managed' (default when worktree=true) creates a tracked Git worktree; 'codex' delegates to CLI --worktree.",
  },
  fromWorkers: {
    type: "array",
    description: "Zero-loss upstream worker reports to pin & attach (bare worker name or { swarmId?, name, turn?, allowFailed? }). Supports cross-swarm lossless handoff.",
    items: {},
  },
  attachArtifacts: {
    type: "array",
    description: "Named artifacts from the shared blackboard to pin & attach (artifactId string or { swarmId?, artifactId }).",
    items: {},
  },
  model: {
    type: "string",
    description:
      "Optional Codex model or routing group override (-m), e.g. 'auto/gpt-6.3-astra' (GPT-6.3 Astra · routing group), 'group/cheap-first', 'auto/gpt-6.2-sol', or 'gpt-6.3-astra'. Aliases like 'group/astra6.3' auto-resolve to 'auto/gpt-6.3-astra'.",
  },
  reasoningEffort: {
    ...EFFORT,
    description: "Optional Codex reasoning effort override (default medium).",
  },
  profile: { type: "string", description: "Optional Codex config profile (-p)." },
  pure: {
    type: "boolean",
    description:
      "Launch a clean zero-memory Codex session (--ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins). Ephemeral sessions cannot be resumed via swarm_send and skip routing-group config.",
  },
  addDirs: {
    type: "array",
    items: { type: "string" },
    description: "Additional writable directories (--add-dir).",
  },
  reviewTarget: {
    type: "object",
    description: "For mode='review': { uncommitted?: true, base?: string, commit?: string, title?: string }.",
    properties: {
      uncommitted: { type: "boolean" },
      base: { type: "string" },
      commit: { type: "string" },
      title: { type: "string" },
    },
  },
  skipGitRepoCheck: { type: "boolean", description: "Allow running outside a Git repo (auto-detected if omitted)." },
};
// Share validation rules without repeating the worker documentation three times.
const PIPELINE_WORKER = {
  type: "object",
  properties: Object.fromEntries(Object.entries(WORKER_FIELDS).map(([key, { description, ...schema }]) =>
    [key, key === "verifyCmd" ? WORKER_FIELDS.verifyCmd : schema])),
};
const NODE_SCHEMA = {
  type: "object", allOf: [{ $ref: "#/$defs/worker" }], required: ["id", "brief"],
  properties: {
    id: NODE_ID, name: { type: "string" }, sliceTarget: { type: "string" },
    dependsOn: { type: "array", items: NODE_ID }, inheritReports: { type: "boolean" },
    reviewOf: NODE_ID, maxReviewRounds: { type: "integer", minimum: 1 },
  },
};

const TOOLS = [
  {
    name: "swarm_create",
    description:
      "Create and activate a new Codex multi-agent swarm session with a shared message board and roster.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title for the Codex swarm." },
        defaultModel: { type: "string", minLength: 1 },
        defaultReasoningEffort: EFFORT,
        defaultQualityProfile: QUALITY_PROFILE,
        defaultPure: {
          type: "boolean",
          description: "Default workers in this swarm to clean zero-memory Codex sessions (--ephemeral --ignore-user-config --ignore-rules --disable hooks/memories/plugins).",
        },
        quotaTier: { ...QUOTA_TIER, description: "Set reasoning, quality and pipeline defaults for this swarm only. The global concurrency cap still applies." },
        goal: { type: "string", description: "Overall goal shared with all workers." },
        cwd: { type: "string", description: "Default working directory (absolute path) for workers." },
        contextId: { type: "string", description: "Optional conversation/session key to isolate this chat's active swarm from parallel chats." },
      },
      required: ["title", "cwd"],
    },
  },
  {
    name: "swarm_spawn",
    description:
      "Spawn one worker, n copies or a parallel tasks batch. Set queueIfBusy to schedule a durable pipeline with automatic verification revisions. Returns immediately unless wait=true.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm; auto-creates if none)." },
        title: { type: "string", description: "Optional title if auto-creating a swarm." },
        goal: { type: "string", description: "Optional goal if auto-creating a swarm." },
        name: {
          type: "string",
          description: "Lowercase roster name (e.g. 'researcher', 'fixer', 'reviewer'). Becomes <name>-1..k when tasks or n is set.",
        },
        contextId: { type: "string", description: "Optional conversation/session key for scoped swarm resolution." },
        ...WORKER_FIELDS,
        queueIfBusy: { type: "boolean", description: "Schedule as a durable pipeline. Available slots start now. Wait by pipelineId for queued workers and quality gates." },
        maxParallel: PARALLELISM,
        tasks: {
          type: "array",
          items: { type: "string" },
          minItems: 1, maxItems: MAX_CONCURRENT_LIMIT,
          description: `Optional per-worker slice targets for parallel sharded fan-out (<name>-1..<k>). Max ${MAX_CONCURRENT_LIMIT} targets.`,
        },
        n: {
          type: "integer",
          minimum: 1,
          maximum: MAX_CONCURRENT_LIMIT,
          description: `Optional number of homogeneous worker copies (<name>-1..<n>). Max ${MAX_CONCURRENT_LIMIT} copies.`,
        },
        wait: { type: "boolean", description: "If true, wait for spawned worker(s) to finish before returning (default false)." },
        timeoutSec: { type: "integer", minimum: 1, maximum: 145, description: "Max wait seconds when wait=true (default 90)." },
      },
      required: ["name", "brief"],
    },
  },
  {
    name: "swarm_send",
    description:
      "Send a follow-up prompt to a waiting Codex worker via 'codex exec resume <threadId>', preserving its full session context and injecting recent swarm board updates.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        contextId: { type: "string", description: "Optional conversation/session key for scoped swarm resolution." },
        name: { type: "string", description: "Roster name of the waiting worker." },
        message: { type: "string", description: "Follow-up instructions or feedback." },
        ...QUALITY_FIELDS,
        fromWorkers: {
          type: "array",
          description: "Optional lossless upstream worker reports to attach to this resumed turn.",
          items: {},
        },
        attachArtifacts: {
          type: "array",
          description: "Optional blackboard artifacts to attach to this resumed turn.",
          items: {},
        },
        model: {
          type: "string",
          description:
            "Optional model or routing group override for this resumed turn (e.g. 'auto/gpt-6.3-astra', 'group/cheap-first', 'gpt-6.3-astra').",
        },
        reasoningEffort: {
          ...EFFORT,
          description: "Optional reasoning effort override.",
        },
        wait: { type: "boolean", description: "Wait for this turn to complete before returning (default false)." },
        timeoutSec: { type: "integer", minimum: 1, maximum: 145, description: "Max wait seconds when wait=true." },
      },
      required: ["name", "message"],
    },
  },
  {
    name: "swarm_status",
    description:
      "Inspect the roster, worker states (running/waiting/failed/killed), Codex thread IDs, elapsed times, and summaries for a swarm, or list recent swarms.",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        compact: { type: "boolean" },
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        listAll: { type: "boolean", description: "If true, list recent Codex swarms instead of one roster." },
      },
    },
  },
  {
    name: "swarm_wait",
    description:
      "Block efficiently until specified (or all/any) running Codex workers finish their current turn, up to timeoutSec (max 145s), and return their summaries.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        pipelineId: { type: "string", description: "Optional DAG pipelineId to advance and wait on across stages until completion." },
        names: {
          type: "array",
          items: { type: "string" },
          description: "Specific worker names to wait for (omit for all workers in the swarm).",
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          description:
            "'all' (default) waits until every tracked worker/node finishes; 'any' waits until at least one currently running worker/node finishes (ignoring already-finished ones by default) for progressive batch reporting.",
        },
        settleMs: {
          type: "integer",
          minimum: 0,
          maximum: 10000,
          description: "Optional micro-batch window in ms for mode='any' (default 1500ms) to coalesce nearly simultaneous completions.",
        },
        ignoreAlreadyFinished: {
          type: "boolean",
          description: "Ignore workers or pipeline nodes already finished at the start of this wait. Defaults to true for mode='any'.",
        },
        timeoutSec: { type: "integer", minimum: 1, maximum: 145, description: "Max seconds to wait (default 90, max 145)." },
      },
    },
  },
  {
    name: "swarm_board",
    description:
      "Read the shared Codex swarm message board and/or post a coordinator message (broadcast or @mention).",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        metadataOnly: { type: "boolean" },
        maxChars: { type: "integer", minimum: 1, description: "Total response character limit (default 12000)." },
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        sinceSeq: { type: "integer", minimum: 0, description: "Only return posts with seq > sinceSeq." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max recent posts to return (default 30)." },
        post: {
          type: "object",
          description: "Optional new message to post to the board.",
          properties: {
            to: { type: "string", description: "Target roster name or 'all'." },
            kind: { type: "string", description: "Tag such as 'note', 'decision', 'handoff'." },
            body: { type: "string", description: "Message content." },
          },
          required: ["body"],
        },
      },
    },
  },
  {
    name: "swarm_read",
    description:
      "Read a worker turn's full report, raw events, stderr, prompt, handoff, Git snapshot, verification result or verification logs.",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        name: { type: "string", description: "Worker roster name." },
        stream: {
          type: "string",
          enum: ["last", "events", "stderr", "prompt", "handoff", "git", "verify", "verify-stdout", "verify-stderr"],
          description: "Read a turn's report (default 'last'), logs, verification streams, or structured metadata ('handoff', 'git', 'verify').",
        },
        turn: { type: "integer", minimum: 1, description: "Turn number (defaults to latest turn)." },
        maxChars: { type: "integer", minimum: 500, maximum: 32000, description: "Character cap (default 6000)." },
        offsetBytes: { type: "integer", minimum: 0, description: "Optional UTF-8-safe byte offset for lossless paginated reads." },
        maxBytes: { type: "integer", minimum: 256, maximum: 65536, description: "Optional byte page size when paginating." },
      },
      required: ["name"],
    },
  },
  {
    name: "swarm_kill",
    description:
      "Terminate one running Codex worker (by name) or every worker in the swarm (all=true).",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        pause: { type: "boolean" },
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        name: { type: "string", description: "Worker name to kill." },
        all: { type: "boolean", description: "Kill all workers in the swarm." },
      },
    },
  },
  {
    name: "swarm_artifact",
    description:
      "Manage the swarm's lossless shared artifact blackboard: 'list' all reports/artifacts, 'read' any artifact with UTF-8-safe byte pagination and SHA-256 verification, 'publish' a shared document, or 'merge_check' managed worktrees for overlaps without modifying the repository.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        action: {
          type: "string",
          enum: ["list", "read", "publish", "merge_check"],
          description: "Operation to perform.",
        },
        workers: { type: "array", items: { type: "string" }, uniqueItems: true, description: "Managed checkouts for merge_check (defaults to all managed workers)." },
        emitPatches: { type: "boolean", description: "Publish tracked-file patches during merge_check." },
        artifactId: { type: "string", description: "Artifact ID (for read or publish)." },
        title: { type: "string", description: "Optional human-readable title when publishing." },
        kind: { type: "string", description: "Optional artifact kind (e.g. 'spec', 'report', 'patch', 'evidence')." },
        content: { type: "string", description: "Inline UTF-8 content to publish (mutually exclusive with sourcePath)." },
        sourcePath: { type: "string", description: "Absolute path to an existing file to snapshot into the immutable artifact store." },
        offsetBytes: { type: "integer", minimum: 0, description: "Byte offset for lossless UTF-8-safe paginated reads." },
        maxBytes: { type: "integer", minimum: 256, maximum: 65536, description: "Byte page size (default 16384)." },
      },
      required: ["action"],
    },
  },
  {
    name: "swarm_pipeline",
    description:
      "Create, inspect, cancel, or retry a durable multi-stage Codex DAG pipeline with lossless reports, verification and critic revision gates. Create with explicit nodes or fanOut plus optional reduce.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" }, contextId: { type: "string" },
        action: { type: "string", enum: ["create", "status", "cancel", "retry"] },
        pipelineId: { type: "string", description: "Required for status, cancel and retry." },
        name: { type: "string" }, title: { type: "string" }, goal: { type: "string" }, cwd: { type: "string" },
        maxParallel: PARALLELISM,
        nodes: { type: "array", minItems: 1, maxItems: MAX_CONCURRENT_LIMIT, items: { $ref: "#/$defs/node" } },
        fanOut: {
          type: "object", allOf: [{ $ref: "#/$defs/worker" }], required: ["prefix", "brief"],
          description: `Supply exactly one of n or tasks. Maximum ${MAX_CONCURRENT_LIMIT} nodes including reduce.`,
          properties: {
            prefix: { type: "string", minLength: 1 },
            n: { type: "integer", minimum: 1, maximum: MAX_CONCURRENT_LIMIT },
            tasks: { type: "array", minItems: 1, maxItems: MAX_CONCURRENT_LIMIT, items: { type: "string", minLength: 1 } },
          },
        },
        reduce: { $ref: "#/$defs/node" },
        nodeIds: { type: "array", items: NODE_ID },
      },
      $defs: { worker: PIPELINE_WORKER, node: NODE_SCHEMA },
      required: ["action"],
    },
  },
  {
    name: "swarm_dashboard",
    title: "Codex Swarm",
    description:
      "Open or refresh the interactive Codex Swarm live dashboard UI in Antigravity's side pane (or sidebar) to monitor every Codex worker's status, live timeline, outputs, and shared message board.",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        swarmLimit: { type: "integer", minimum: 1 },
        swarmId: { type: "string", description: "Optional swarm ID to focus (defaults to active/latest swarm)." },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex Swarm", hideFloatingComposer: true },
          { type: "global", title: "Codex Swarm" },
        ],
      },
    },
  },
  {
    name: "swarm_set_concurrency",
    description:
      `Set a custom global concurrency cap (1-${MAX_CONCURRENT_LIMIT}) for Codex workers, or pass reset=true to follow the active quota tier default.`,
    inputSchema: {
      type: "object",
      properties: {
        maxConcurrent: {
          type: "integer",
          minimum: 1,
          maximum: MAX_CONCURRENT_LIMIT,
          description: `Custom global max concurrent Codex workers (1-${MAX_CONCURRENT_LIMIT}).`,
        },
        reset: {
          type: "boolean",
          description: "Reset custom cap and follow the active quota tier default.",
        },
      },
    },
  },
  {
    name: "swarm_telemetry",
    description:
      "Inspect structured Codex Swarm telemetry summaries (latency, failures, retries, tokens, hygiene, dashboard binding, disk), backfill pre-v0.5 history, or gzip-compact historical events.jsonl logs.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["summary", "compact", "backfill"],
          description: "Operation (default 'summary').",
        },
        days: {
          type: "integer",
          minimum: 0,
          description: "Window in days for summary (default 7; 0 for all history).",
        },
        includeBackfill: {
          type: "boolean",
          description: "Include backfilled pre-v0.5 historical turns (default true).",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Output format for summary (default 'text').",
        },
        minBytes: {
          type: "integer",
          minimum: 1,
          description: "Minimum events.jsonl byte size to gzip-compact (default 262144).",
        },
        dryRun: {
          type: "boolean",
          description: "Preview compact savings without modifying files.",
        },
      },
    },
  },
  // --- App-only tools (visible only to the dashboard UI, hidden from the model) ---
  {
    name: "app_set_tier",
    description: "Save the global quota tier and return the effective settings (app-only).",
    inputSchema: {
      type: "object",
      properties: { tier: QUOTA_TIER },
      required: ["tier"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_get_state",
    description: "Fetch structured Codex Swarm dashboard snapshot (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        swarmLimit: { type: "integer", minimum: 1 },
        swarmId: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_read_worker",
    description: "Fetch full output, parsed event timeline, prompt, and stderr for one worker (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
        turn: { type: "integer", minimum: 1 },
      },
      required: ["name"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_send_worker",
    description: "Resume a waiting worker with a follow-up prompt from the dashboard UI (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", minLength: 1 },
        name: { type: "string" },
        message: { type: "string" },
        model: { type: "string" },
      },
      required: ["swarmId", "name", "message"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_kill_worker",
    description: "Terminate one or all workers from the dashboard UI (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        pause: { type: "boolean" },
        swarmId: { type: "string", minLength: 1 },
        name: { type: "string" },
        all: { type: "boolean" },
      },
      required: ["swarmId"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_post_board",
    description: "Post a coordinator note to the shared swarm message board from the dashboard UI (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", minLength: 1 },
        to: { type: "string" },
        kind: { type: "string" },
        body: { type: "string" },
      },
      required: ["swarmId", "body"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_read_artifact",
    description: "Read a lossless paginated artifact from the dashboard UI (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        artifactId: { type: "string" },
        offsetBytes: { type: "integer", minimum: 0 },
        maxBytes: { type: "integer", minimum: 256, maximum: 65536 },
      },
      required: ["artifactId"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

async function waitForPipeline(
  dataDir,
  { swarmId, pipelineId, mode = "all", settleMs = null, ignoreAlreadyFinished, timeoutSec, maxTimeoutSec }
) {
  const cap = Math.max(1, Number(maxTimeoutSec) || 145);
  const deadline = Date.now() + Math.max(1, Math.min(Number(timeoutSec) || 90, cap)) * 1000;
  const effectiveSettleMs =
    settleMs !== null && settleMs !== undefined
      ? Math.max(0, Math.min(Number(settleMs) || 0, 10000))
      : mode === "any"
        ? 1500
        : 0;
  const TERMINAL_STATES = new Set(["succeeded", "failed", "blocked", "cancelled"]);
  // The first tick may reconcile a receipt and immediately launch a successor.
  const initial = getPipeline(dataDir, swarmId, pipelineId);
  const initialActiveIds = new Set(initial.nodes.filter(n => !TERMINAL_STATES.has(n.state)).map(n => n.id));
  const ignorePrevious = ignoreAlreadyFinished ?? (mode === "any");
  let settleUntil = null;

  for (;;) {
    const pipe = tickPipeline(dataDir, swarmId, pipelineId);
    if (!pipe) throw new Error(`Pipeline "${pipelineId}" not found.`);
    const finishedIds = pipe.nodes.filter(n => TERMINAL_STATES.has(n.state)).map(n => n.id);
    const newlyCompletedIds = finishedIds.filter(id => initialActiveIds.has(id));
    const triggeredIds = ignorePrevious ? newlyCompletedIds : finishedIds;
    const result = (timedOut, partialBatch) => ({
      ...pipe, _waitMeta: { timedOut, partialBatch, triggeredIds, newlyCompletedIds },
    });
    if (pipe.status !== "running") {
      return result(false, false);
    }
    if (mode === "any" && triggeredIds.length > 0) {
      if (effectiveSettleMs > 0 && settleUntil === null) {
        settleUntil = Math.min(deadline, Date.now() + effectiveSettleMs);
      }
      if (settleUntil === null || Date.now() >= settleUntil) {
        return result(false, true);
      }
    }
    if (Date.now() >= deadline) {
      return result(true, false);
    }
    const sleepMs =
      settleUntil !== null ? Math.max(50, Math.min(500, settleUntil - Date.now())) : 500;
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
}

function scopedSwarm(dataDir, args) {
  return resolveSwarm(dataDir, args.swarmId, null, { contextId: args.contextId });
}

function dashboardState(dataDir, args) {
  const opts = { swarmLimit: args.swarmLimit };
  if (args.swarmId !== undefined) opts.swarmId = args.swarmId;
  if (args.contextId !== undefined) opts.contextId = args.contextId;
  return getDashboardState(dataDir, opts);
}

function dashboardSelectionMessage(state) {
  if (state.selectionError === "SWARM_NOT_FOUND") return `Swarm ${state.requestedSwarmId} not found.`;
  if (state.selectionSource === "context_unbound") return `No swarm bound to context ${state.contextId}.`;
  return null;
}

function stopWorkers(dataDir, args) {
  const swarm = scopedSwarm(dataDir, args);
  let res;
  try {
    res = killWorkers(dataDir, { ...args, swarmId: swarm.swarmId, pause: Boolean(args.pause) });
  } catch (err) {
    // A single unverified target is reported by the core as a refusal,
    // whereas a bulk request returns it in skippedUnverified.
    if (args.all || !args.name || !err.message?.startsWith("Refused to signal unverified PID")) throw err;
    res = { swarm, skippedUnverified: [args.name] };
  }
  const { killed = [], paused = [], cancelling = [], skippedUnverified = [] } = res;
  if (killed.length || paused.length) tickAllSwarmPipelines(dataDir, { preferredSwarmId: res.swarm.swarmId });
  const details = [
    killed.length && `killed=${killed.join(", ")}`,
    paused.length && `paused=${paused.join(", ")}`,
    cancelling.length && `cancelling=${cancelling.join(", ")}`,
    skippedUnverified.length && `skippedUnverified=${skippedUnverified.join(", ")}`,
  ].filter(Boolean);
  return {
    text: `Swarm ${res.swarm.swarmId} — ${details.join(" | ") || "no running workers to stop (finished workers preserved)"}`,
    structuredContent: { ...res, killed, cancelling, skippedUnverified },
  };
}

async function queueSpawn(dataDir, args) {
  const { name, tasks, n, swarmId, contextId, title, goal, cwd, maxParallel } = args;
  if (tasks !== undefined && (!Array.isArray(tasks) || !tasks.length || tasks.length > MAX_CONCURRENT_LIMIT)) {
    throw new Error(`tasks must contain 1 to ${MAX_CONCURRENT_LIMIT} targets.`);
  }
  if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENT_LIMIT)) {
    throw new Error(`n must be an integer between 1 and ${MAX_CONCURRENT_LIMIT}.`);
  }
  if (tasks && n !== undefined) throw new Error("Specify either n or tasks.");
  const worker = Object.fromEntries(Object.keys(WORKER_FIELDS).filter(k => k in args).map(k => [k, args[k]]));
  // Match direct spawn's single-worker name and slice naming. Template
  // candidates are isolated by default, ordinary queued batches are not.
  const nodes = tasks || n > 1
    ? expandFanOutReduce({ fanOut: { ...worker, isolatedContext: args.isolatedContext ?? false, prefix: name, n, tasks } })
    : [{ ...worker, id: name }];
  const initial = createPipeline(dataDir, { swarmId, contextId, title, goal, cwd, name, maxParallel, nodes });
  const pipe = args.wait ? await waitForPipeline(dataDir, {
    swarmId: initial.swarmId, pipelineId: initial.pipelineId, timeoutSec: args.timeoutSec,
  }) : initial;
  const started = pipe.nodes.filter(n => n.attempt > 0).length;
  const queued = pipe.nodes.filter(n => n.state === "ready" || n.state === "pending").length;
  const timedOut = Boolean(args.wait && pipe.status === "running");
  return {
    text: [
      `Swarm ${pipe.swarmId} pipelineId=${pipe.pipelineId} [${pipe.status}] started=${started} queued=${queued} maxParallel=${pipe.maxParallel}${timedOut ? " [TIMED OUT]" : ""}`,
      ...pipe.nodes.map(formatNodeRow),
    ].join("\n"),
    structuredContent: {
      swarmId: pipe.swarmId, pipelineId: pipe.pipelineId, status: pipe.status, timedOut,
      requested: nodes.length, started, queued, maxParallel: pipe.maxParallel, counts: pipe.counts,
      workers: pipe.nodes.map(n => ({ name: n.workerName, state: n.state, turn: n.turn, error: n.error })),
    },
  };
}

async function executeTool(dataDir, name, args = {}) {
  if (["app_send_worker", "app_kill_worker", "app_post_board"].includes(name) &&
      (typeof args.swarmId !== "string" || !args.swarmId.trim())) {
    throw new Error(`swarmId is required for ${name}.`);
  }
  switch (name) {
    case "swarm_create": {
      const meta = createSwarm(dataDir, args);
      return `Created Codex swarm "${meta.title}"\nswarmId: ${meta.swarmId}\ncwd: ${meta.cwd}${meta.defaultPure ? "\ndefaultPure: true (zero-memory)" : ""}${meta.goal ? `\ngoal: ${meta.goal}` : ""}`;
    }
    case "swarm_spawn": {
      if (args.allowSharedCheckout !== undefined && typeof args.allowSharedCheckout !== "boolean") {
        throw new Error("allowSharedCheckout must be boolean.");
      }
      const protect = isWriteSandbox(args.sandbox) && !args.allowSharedCheckout;
      if (protect && (args.tasks?.length >= 2 || args.n >= 2)) {
        const swarmId = args.swarmId || getActiveSwarmId(dataDir, args.contextId);
        const cwd = args.cwd || (swarmId ? resolveSwarm(dataDir, swarmId).cwd : process.cwd());
        args = { ...args, swarmId, cwd };
        if (!writerTarget(cwd).repo) return queueSpawn(dataDir, { ...args, maxParallel: 1, worktree: false });
        // Queued batches are isolated by the pipeline planner.
        if (!args.queueIfBusy) args = { ...args, worktree: true, worktreeStrategy: "managed", autoWorktree: !args.worktree };
      }
      if (args.queueIfBusy === true) return queueSpawn(dataDir, args);
      let result;
      try {
        result = spawnWorkers(dataDir, args);
      } catch (err) {
        if (!protect || err.code !== "NON_GIT_WRITER_BUSY") throw err;
        return queueSpawn(dataDir, { ...args, maxParallel: 1, worktree: false });
      }
      const { swarm, workers } = result;
      if (args.wait) {
        const waited = await waitForWorkers(dataDir, {
          swarmId: swarm.swarmId,
          names: workers.map((w) => w.name),
          mode: "all",
          timeoutSec: args.timeoutSec || 90,
        });
        const header = `Swarm ${swarm.swarmId} ("${swarm.title}") — spawned ${workers.length} worker(s)${waited.timedOut ? " [still running after timeout]" : " [completed]"}:`;
        return [header, ...waited.workers.map(formatWorkerRow)].join("\n");
      }
      const header = `Swarm ${swarm.swarmId} ("${swarm.title}") — spawned ${workers.length} Codex worker(s) in background:`;
      return [
        header,
        ...workers.map(formatWorkerRow),
        `Tip: call swarm_wait or swarm_status (swarmId="${swarm.swarmId}") to collect results.`,
      ].join("\n");
    }
    case "swarm_send": {
      const { swarm, worker } = sendToWorker(dataDir, args);
      if (args.wait) {
        const waited = await waitForWorkers(dataDir, {
          swarmId: swarm.swarmId,
          names: [worker.name],
          mode: "all",
          timeoutSec: args.timeoutSec || 90,
        });
        return [
          `Swarm ${swarm.swarmId} — resumed @${worker.name} (turn ${worker.turnCount})${waited.timedOut ? " [still running]" : " [completed]"}:`,
          ...waited.workers.map(formatWorkerRow),
        ].join("\n");
      }
      return `Swarm ${swarm.swarmId} — resumed @${worker.name} (turn ${worker.turnCount}, thread=${worker.threadId}) in background.\n${formatWorkerRow(worker)}`;
    }
    case "swarm_status": {
      if (args.listAll) {
        const quotaTier = getQuotaTierConfig(dataDir);
        const maxConcurrentConfig = getMaxConcurrentConfig(dataDir, quotaTier);
        const header = formatQuotaStatus({
          quotaTier,
          maxConcurrent: maxConcurrentConfig.maxConcurrent,
          maxConcurrentConfig,
          globalRunningCount: listGlobalRunningWorkers(dataDir).length,
        });
        const all = listSwarms(dataDir, Infinity);
        if (all.length === 0) return `${header}\nNo Codex swarms found.`;
        return [
          header,
          ...(all.length > 25 ? [`showing 25 of ${all.length}`] : []),
          ...all.slice(0, 25).map(
            (s) =>
              `- ${s.swarmId} "${s.title}" cwd=${s.cwd} workers=${s.workerCount} (running=${s.runningCount}, waiting=${s.waitingCount}, failed=${s.failedCount})`
          ),
        ].join("\n");
      }
      const swarm = scopedSwarm(dataDir, args);
      const state = dashboardState(dataDir, { ...args, swarmId: swarm.swarmId });
      const workers = state.currentSwarm.workers;
      const queued = (state.queue || []).filter(entry => entry.swarmId === swarm.swarmId);
      const board = readBoard(dataDir, swarm.swarmId, { limit: 0 });
      const lines = [
        formatQuotaStatus(state),
        `Swarm: ${swarm.title} (${swarm.swarmId})`,
        ...(swarm.quotaTier ? [`Swarm quota tier: ${swarm.quotaTier}`] : []),
        ...(swarm.defaultPure ? ["Default mode: pure (zero-memory)"] : []),
        `CWD: ${swarm.cwd}`,
        ...(!args.compact && swarm.goal ? [`Goal: ${swarm.goal}`] : []),
        `Board posts: ${board.length} | Workers: ${workers.length} | Queued: ${queued.length}`,
        "",
        ...(workers.length > 0 ? workers.map(w => args.compact
          ? `- @${w.name} [${w.status}] turn=${w.turnCount} ${formatDuration(w.startedAt, w.finishedAt)}`
          : formatWorkerRow(w)) : ["(no workers spawned yet)"]),
        ...queued.map(q => `- @${q.workerName || q.name} [queued] pipelineId=${q.pipelineId} ${q.queueReason || q.reason || ""}`),
      ];
      return lines.join("\n");
    }
    case "swarm_wait": {
      if (args.pipelineId) {
        const swarm = resolveSwarm(dataDir, args.swarmId);
        const pipe = await waitForPipeline(dataDir, { ...args, swarmId: swarm.swarmId });
        const meta = pipe._waitMeta;
        const triggered = pipe.nodes.filter(n => meta.triggeredIds.includes(n.id));
        const batch = args.mode === "any" && triggered.length > 0;
        const tag = meta.partialBatch
          ? " [BATCH READY — MORE NODES RUNNING]"
          : meta.timedOut || pipe.status === "running"
            ? " [TIMED OUT]"
            : "";
        const lines = [
          `Pipeline ${pipe.pipelineId} ("${pipe.name}") [${pipe.status}]${tag}:`,
          ...(batch ? [`Triggered node(s): ${meta.triggeredIds.join(", ")}`] : []),
          ...(meta.newlyCompletedIds?.length
            ? [`Newly completed node(s): ${meta.newlyCompletedIds.join(", ")}`]
            : []),
          ...(batch ? triggered : pipe.nodes).map(formatNodeRow),
        ];
        return lines.join("\n");
      }
      const res = await waitForWorkers(dataDir, args);
      try {
        tickSwarmPipelines(dataDir, res.swarm.swarmId);
      } catch {
        // ignore
      }
      const { triggered } = res;
      const batch = args.mode === "any" && !res.timedOut && triggered.length > 0;
      const isBatchReady = batch && res.stillRunning.length > 0;
      const statusTag = res.timedOut
        ? "TIMED OUT (some workers still running)"
        : isBatchReady
          ? `BATCH READY (${triggered.length} ${triggered.length === res.newlyCompleted.length ? "newly " : ""}finished, ${res.stillRunning.length} still running)`
          : "COMPLETED";
      const lines = [`Swarm ${res.swarm.swarmId} ("${res.swarm.title}") — wait ${statusTag}:`];
      if (batch) {
        lines.push(...triggered.map(formatWorkerRow));
        if (isBatchReady) {
          lines.push(`Still running (${res.stillRunning.length}): ${res.stillRunning.map(w => w.name).join(", ")}`);
        }
      } else {
        lines.push(...res.workers.map(formatWorkerRow));
      }
      return lines.join("\n");
    }
    case "swarm_board": {
      const swarm = scopedSwarm(dataDir, args);
      const limit = args.maxChars ?? 12000;
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("maxChars must be a positive integer.");
      let posted = null;
      if (args.post && args.post.body) {
        posted = appendBoardPost(dataDir, swarm.swarmId, {
          from: "coordinator",
          to: args.post.to || "all",
          kind: args.post.kind || "note",
          body: args.post.body,
        });
      }
      const posts = readBoard(dataDir, swarm.swarmId, {
        sinceSeq: args.sinceSeq || 0,
        limit: args.limit || 30,
      });
      const lines = [
        `Board for ${swarm.title} (${swarm.swarmId}) — ${posts.length} post(s):`,
        ...(posted ? [`(Posted #${posted.seq} -> ${posted.to})`] : []),
        ...posts.map(p => {
          const header = `#${p.seq} [${p.ts}] ${p.from} -> ${p.to} (${p.kind})`;
          return args.metadataOnly ? header : `${header}:\n  ${p.body.replace(/\n/g, "\n  ")}`;
        }),
      ];
      const text = lines.join("\n");
      const marker = "… [truncated]";
      return text.length <= limit ? text : text.slice(0, Math.max(0, limit - marker.length)) + marker.slice(0, limit);
    }
    case "swarm_read": {
      const { swarmId } = scopedSwarm(dataDir, args);
      const res = readWorkerOutput(dataDir, { ...args, swarmId });
      const pageLine =
        res.offsetBytes !== undefined
          ? `Page: offset=${res.offsetBytes}..${res.nextOffsetBytes} / ${res.totalBytes} bytes | eof=${res.eof} | sha256=${res.sha256 || "-"}`
          : `File: ${res.filePath} (${res.totalBytes || 0} bytes)${res.truncated ? " (truncated — pass offsetBytes/maxBytes for lossless pagination)" : ""}`;
      return [
        `Worker @${res.worker.name} [${res.worker.status}] turn=${res.turn} stream=${res.stream} thread=${res.worker.threadId || "-"}`,
        pageLine,
        "---",
        res.content || "(empty)",
      ].join("\n");
    }
    case "swarm_artifact": {
      const swarm = resolveSwarm(dataDir, args.swarmId);
      if (args.action === "merge_check") {
        const { runMergeCheck } = await import("./merge-check.mjs");
        const report = await runMergeCheck(dataDir, {
          swarmId: swarm.swarmId, workers: args.workers, emitPatches: args.emitPatches,
        });
        return { text: JSON.stringify(report, null, 2), structuredContent: report };
      }
      if (args.action === "list") {
        const items = listSwarmArtifacts(dataDir, swarm.swarmId);
        if (items.length === 0) return `No artifacts found in swarm ${swarm.swarmId}.`;
        return [
          `Artifacts for ${swarm.title} (${swarm.swarmId}) — ${items.length} item(s):`,
          ...items.map(
            (a) =>
              `- ${a.artifactId} [${a.kind}] ${a.bytes}B sha256=${(a.sha256 || "").slice(0, 12)} (${a.title || a.artifactId})`
          ),
        ].join("\n");
      }
      if (args.action === "publish") {
        const manifest = publishNamedArtifact(dataDir, swarm.swarmId, args);
        appendBoardPost(dataDir, swarm.swarmId, {
          from: "coordinator",
          to: "all",
          kind: "artifact",
          body: `Published artifact "${manifest.artifactId}" (${manifest.bytes}B, sha256=${manifest.sha256.slice(0, 12)})`,
          handoff: {
            artifactId: manifest.artifactId,
            path: manifest.objectAbsPath,
            bytes: manifest.bytes,
            sha256: manifest.sha256,
            truncated: false,
          },
        });
        return `Published artifact "${manifest.artifactId}" in ${swarm.swarmId}\nbytes: ${manifest.bytes}\nsha256: ${manifest.sha256}\npath: ${manifest.objectAbsPath}`;
      }
      if (args.action === "read") {
        if (!args.artifactId) throw new Error("artifactId is required for action='read'.");
        const art = resolveArtifact(dataDir, swarm.swarmId, args.artifactId);
        const page = readFilePageUtf8(art.readablePath, {
          offsetBytes: args.offsetBytes || 0,
          maxBytes: args.maxBytes || 16384,
          knownSha256: art.object ? art.sha256 : null,
        });
        return {
          text: [
            `Artifact ${art.artifactId} (${art.kind}, ${art.title || art.artifactId})`,
            `Page: ${page.offsetBytes}..${page.nextOffsetBytes} / ${page.totalBytes} bytes | eof=${page.eof} | sha256=${page.sha256}`,
            "---",
            page.content,
          ].join("\n"),
          structuredContent: { artifact: art, ...page },
        };
      }
      throw new Error(`Unsupported swarm_artifact action: ${args.action}`);
    }
    case "swarm_pipeline": {
      if (args.action === "create") {
        if ((args.nodes === undefined) === (args.fanOut === undefined)) {
          throw new Error("Pipeline create requires exactly one of nodes or fanOut.");
        }
        const pipe = createPipeline(dataDir, args);
        return [
          `Created pipeline ${pipe.pipelineId} ("${pipe.name}") in swarm ${pipe.swarmId} [${pipe.status}]:`,
          ...pipe.nodes.map(formatNodeRow),
        ].join("\n");
      }
      if (!["status", "cancel", "retry"].includes(args.action)) throw new Error(`Unsupported swarm_pipeline action: ${args.action}`);
      if (typeof args.pipelineId !== "string" || !args.pipelineId.trim()) {
        throw new Error(`pipelineId is required for ${args.action}.`);
      }
      const swarm = scopedSwarm(dataDir, args);
      if (args.action === "status") {
        const pipe = tickPipeline(dataDir, swarm.swarmId, args.pipelineId);
        if (!pipe) throw new Error(`Pipeline "${args.pipelineId}" not found.`);
        return [
          `Pipeline ${pipe.pipelineId} ("${pipe.name}") [${pipe.status}]:`,
          ...pipe.nodes.map(formatNodeRow),
        ].join("\n");
      }
      if (args.action === "cancel") {
        const pipe = cancelPipeline(dataDir, { swarmId: swarm.swarmId, pipelineId: args.pipelineId });
        return `Cancelled pending nodes in pipeline ${pipe.pipelineId} [${pipe.status}].`;
      }
      const pipe = retryPipelineNodes(dataDir, {
        swarmId: swarm.swarmId,
        pipelineId: args.pipelineId,
        nodeIds: args.nodeIds,
      });
      return `Retried pipeline ${pipe.pipelineId} [${pipe.status}]:\n${pipe.nodes.map((n) => `- ${n.id} [${n.state}]`).join("\n")}`;
    }
    case "swarm_kill":
      return stopWorkers(dataDir, args);
    case "swarm_dashboard": {
      const state = dashboardState(dataDir, args);
      const cur = state.currentSwarm;
      const summaryLines = [
        `Codex Swarm Dashboard — global running: ${state.globalRunningCount}/${state.maxConcurrent}`,
      ];
      if (cur) {
        summaryLines.push(
          `Active swarm: ${cur.meta.title} (${cur.meta.swarmId}) | workers=${cur.workers.length} | board=${cur.board.length}`
        );
        for (const w of cur.workers) {
          summaryLines.push(formatWorkerRow(w));
        }
      } else {
        summaryLines.push(dashboardSelectionMessage(state) || "No Codex swarms recorded yet.");
      }
      return {
        text: summaryLines.join("\n"),
        structuredContent: state,
      };
    }
    case "swarm_telemetry": {
      const action = args.action || "summary";
      if (action === "backfill") {
        const res = backfillHistoricalTelemetry(dataDir);
        return {
          text: `Telemetry backfill complete: indexed ${res.indexed} historical turn(s) (skipped ${res.skippedExisting} already recorded).`,
          structuredContent: res,
        };
      }
      if (action === "compact") {
        const res = compactHistoricalLogs(dataDir, {
          minBytes: args.minBytes ?? undefined,
          dryRun: Boolean(args.dryRun),
        });
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
        return {
          text: `${res.dryRun ? "[dry-run] " : ""}Scanned ${res.scanned} raw events.jsonl files (skipped ${res.skippedActive} active): ${res.compressed} compacted, ${mb(res.rawBytes)} -> ${mb(res.compressedBytes)} (saved ${mb(res.savedBytes)}).`,
          structuredContent: res,
        };
      }
      const summary = summarizeTelemetry(dataDir, {
        days: args.days ?? 7,
        includeBackfill: args.includeBackfill !== false,
      });
      return {
        text: args.format === "json" ? JSON.stringify(summary, null, 2) : formatTelemetrySummary(summary),
        structuredContent: summary,
      };
    }
    case "swarm_set_concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error("Specify maxConcurrent (1-64) or reset=true.");
      }
      const before = getMaxConcurrent(dataDir);
      const maxConcurrentConfig = setMaxConcurrent(dataDir, args.reset ? null : args.maxConcurrent);
      const quotaTier = getQuotaTierConfig(dataDir);
      if (maxConcurrentConfig.maxConcurrent > before) tickAllSwarmPipelines(dataDir);
      const saved = maxConcurrentConfig.source === "env"
        ? `Saved ${maxConcurrentConfig.savedMaxConcurrent ?? "tier default"}. CODEX_SWARM_MAX_CONCURRENT overrides settings. `
        : "";
      const mode = maxConcurrentConfig.source === "settings"
        ? `custom cap ${maxConcurrentConfig.maxConcurrent}`
        : maxConcurrentConfig.source === "env"
          ? `env cap ${maxConcurrentConfig.maxConcurrent}`
          : `tier default ${maxConcurrentConfig.maxConcurrent} (${quotaTier.id})`;
      return {
        text: `${saved}Global concurrency limit: ${mode}`,
        structuredContent: {
          quotaTier,
          maxConcurrent: maxConcurrentConfig.maxConcurrent,
          maxConcurrentConfig,
        },
      };
    }
    case "app_set_tier": {
      const before = getMaxConcurrent(dataDir);
      const quotaTier = setQuotaTier(dataDir, args.tier);
      const maxConcurrentConfig = getMaxConcurrentConfig(dataDir, quotaTier);
      const maxConcurrent = maxConcurrentConfig.maxConcurrent;
      if (maxConcurrent > before) tickAllSwarmPipelines(dataDir);
      const saved = quotaTier.source === "env" ? `Saved ${quotaTier.savedTier}. CODEX_SWARM_TIER overrides settings. ` : "";
      return {
        text: `${saved}Quota tier: ${quotaTier.id} (cap ${maxConcurrent})`,
        structuredContent: { quotaTier, maxConcurrent, maxConcurrentConfig },
      };
    }
    case "app_get_state": {
      const state = dashboardState(dataDir, args);
      return {
        text: dashboardSelectionMessage(state) || `Codex Swarm state (${state.globalRunningCount}/${state.maxConcurrent} running)`,
        structuredContent: state,
      };
    }
    case "app_read_worker": {
      const detail = getWorkerDetail(dataDir, {
        swarmId: args.swarmId,
        name: args.name,
        turn: args.turn,
      });
      return {
        text: `Worker @${detail.worker.name} turn=${detail.turn}`,
        structuredContent: detail,
      };
    }
    case "app_send_worker": {
      const res = sendToWorker(dataDir, {
        swarmId: args.swarmId,
        name: args.name,
        message: args.message,
        ...(args.model ? { model: args.model } : {}),
      });
      return {
        text: `Resumed @${res.worker.name} (turn ${res.worker.turnCount})`,
        structuredContent: res,
      };
    }
    case "app_kill_worker":
      return stopWorkers(dataDir, {
        swarmId: args.swarmId,
        name: args.name,
        all: Boolean(args.all),
        pause: Boolean(args.pause),
      });
    case "app_post_board": {
      const swarm = resolveSwarm(dataDir, args.swarmId);
      const entry = appendBoardPost(dataDir, swarm.swarmId, {
        from: "coordinator",
        to: args.to || "all",
        kind: args.kind || "note",
        body: args.body,
      });
      return {
        text: `Posted #${entry.seq}`,
        structuredContent: entry,
      };
    }
    case "app_read_artifact": {
      const swarm = resolveSwarm(dataDir, args.swarmId);
      const art = resolveArtifact(dataDir, swarm.swarmId, args.artifactId);
      const page = readFilePageUtf8(art.readablePath, {
        offsetBytes: args.offsetBytes || 0,
        maxBytes: args.maxBytes || 24576,
        knownSha256: art.object ? art.sha256 : null,
      });
      return {
        text: `Artifact ${art.artifactId}`,
        structuredContent: { artifact: art, ...page },
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function extractOpResultMeta(toolName, args, rawRes) {
  const sc = rawRes && typeof rawRes === "object" ? rawRes.structuredContent : null;
  const meta = {};
  if (sc && typeof sc === "object") {
    if (sc.selectedSwarmId) meta.swarmId = sc.selectedSwarmId;
    if (sc.contextId) meta.contextId = sc.contextId;
    if (sc.selectionSource) meta.selectionSource = sc.selectionSource;
    if (sc.selectionError) meta.selectionError = sc.selectionError;
    if (sc.maxConcurrent != null) meta.maxConcurrent = sc.maxConcurrent;
  }
  if (toolName === "swarm_artifact" && args.action === "merge_check" && typeof rawRes === "string") {
    try {
      const parsed = JSON.parse(rawRes);
      if (parsed.status) meta.mergeCheckStatus = parsed.status;
      if (Array.isArray(parsed.overlaps)) meta.overlapCount = parsed.overlaps.length;
    } catch { /* ignore */ }
  }
  return meta;
}

async function executeToolTracked(dataDir, name, args = {}) {
  const start = Date.now();
  try {
    const rawRes = await executeTool(dataDir, name, args);
    const text = typeof rawRes === "string" ? rawRes : (rawRes?.text || "");
    if (name !== "swarm_telemetry") {
      recordOpTelemetry(dataDir, {
        tool: name,
        durationMs: Date.now() - start,
        ok: true,
        args,
        resultMeta: extractOpResultMeta(name, args, rawRes),
        responseBytes: Buffer.byteLength(text, "utf8"),
      });
    }
    return rawRes;
  } catch (err) {
    if (name !== "swarm_telemetry") {
      recordOpTelemetry(dataDir, {
        tool: name,
        durationMs: Date.now() - start,
        ok: false,
        errorCode: err?.code || "ERROR",
        args,
        responseBytes: 0,
      });
    }
    throw err;
  }
}

// --- Zero-dependency MCP Stdio Server (supports NDJSON & Content-Length framing) ---
function startMcpServer(dataDir) {
  let useContentLength = false;

  const sendMessage = (obj) => {
    const json = JSON.stringify(obj);
    if (useContentLength) {
      const bytes = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + "\n");
    }
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (isNotification) {
      return;
    }

    try {
      if (method === "initialize") {
        const reqVer = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer)
          ? reqVer
          : DEFAULT_PROTOCOL_VERSION;
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
        return;
      }

      if (method === "ping") {
        sendMessage({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "resources/list") {
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: APP_URI,
                name: "Codex Swarm Dashboard",
                description: "Interactive live monitor for Codex Swarm workers, timelines, outputs, and shared message board.",
                mimeType: APP_MIME_TYPE,
                _meta: {
                  ui: { prefersBorder: false },
                },
              },
            ],
          },
        });
        return;
      }

      if (method === "resources/read") {
        const uri = params?.uri;
        if (uri !== APP_URI) {
          sendMessage({
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          });
          return;
        }
        const html = loadDashboardHtml();
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: APP_URI,
                mimeType: APP_MIME_TYPE,
                text: html,
                _meta: {
                  ui: { prefersBorder: false },
                },
              },
            ],
          },
        });
        return;
      }

      if (method === "tools/list") {
        sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const rawRes = await executeToolTracked(dataDir, toolName, toolArgs);
          const text = typeof rawRes === "string" ? rawRes : rawRes.text;
          const resultObj = {
            content: [{ type: "text", text }],
            isError: false,
          };
          if (rawRes && typeof rawRes === "object" && rawRes.structuredContent !== undefined) {
            resultObj.structuredContent = rawRes.structuredContent;
          }
          sendMessage({
            jsonrpc: "2.0",
            id,
            result: resultObj,
          });
        } catch (err) {
          sendMessage({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
              isError: true,
            },
          });
        }
        return;
      }

      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  };

  let buf = Buffer.alloc(0);
  let pending = 0;
  let stdinEnded = false;

  const maybeExit = () => {
    if (!stdinEnded || pending > 0) return;
    process.stdout.end(() => process.exit(0));
  };

  const dispatchMessage = (msg) => {
    pending++;
    Promise.resolve(handleMessage(msg))
      .catch(() => {})
      .finally(() => {
        pending--;
        maybeExit();
      });
  };

  const processBuffer = () => {
    while (buf.length > 0) {
      const strPrefix = buf.slice(0, Math.min(buf.length, 64)).toString("utf8");
      if (/^Content-Length:/i.test(strPrefix)) {
        useContentLength = true;
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerStr = buf.slice(0, headerEnd).toString("utf8");
        const m = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buf = buf.slice(headerEnd + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const bodyStart = headerEnd + 4;
        if (buf.length < bodyStart + len) return;
        const bodyStr = buf.slice(bodyStart, bodyStart + len).toString("utf8");
        buf = buf.slice(bodyStart + len);
        try {
          dispatchMessage(JSON.parse(bodyStr));
        } catch {
          // ignore parse errors
        }
      } else {
        const nlIdx = buf.indexOf("\n");
        if (nlIdx === -1) return;
        const line = buf.slice(0, nlIdx).toString("utf8").trim();
        buf = buf.slice(nlIdx + 1);
        if (!line) continue;
        try {
          dispatchMessage(JSON.parse(line));
        } catch {
          // ignore parse errors
        }
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    maybeExit();
  });
  process.stdout.on("error", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

// --- CLI Mode (--cli <tool> [json-args | --stdin | --file <path>]) ---
async function runCli(dataDir, args) {
  const cmd = args[0] === "set_tier"
    ? "app_set_tier"
    : args[0] === "set_concurrency"
      ? "swarm_set_concurrency"
      : ["telemetry", "compact_logs", "backfill_telemetry"].includes(args[0])
        ? "swarm_telemetry"
        : args[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "codex-swarm CLI (shares state & board with the MCP server)",
        "Usage:",
        "  node mcp-server.mjs --cli <tool_name> '<json_args>'",
        "  node mcp-server.mjs --cli <tool_name> --stdin <<'EOF' ... EOF",
        "  node mcp-server.mjs --cli <tool_name> --file args.json",
        "  node mcp-server.mjs --cli set_tier '{\"tier\":\"pro200\"}'",
        "  node mcp-server.mjs --cli set_concurrency 12",
        "  node mcp-server.mjs --cli set_concurrency auto",
        "  node mcp-server.mjs --cli telemetry '{\"days\":7}'",
        "  node mcp-server.mjs --cli compact_logs '{\"dryRun\":true}'",
        "  node mcp-server.mjs --cli backfill_telemetry",
        "",
        "Tools:",
        ...TOOLS.map((t) => `  - ${t.name}: ${t.description}`),
      ].join("\n")
    );
    return;
  }

  let parsedArgs = {};
  const rest = args.slice(1);
  if (rest[0] === "--stdin") {
    const raw = fs.readFileSync(0, "utf8").trim();
    parsedArgs = raw ? JSON.parse(raw) : {};
  } else if (rest[0] === "--file" && rest[1]) {
    parsedArgs = JSON.parse(fs.readFileSync(path.resolve(rest[1]), "utf8"));
  } else if (cmd === "app_set_tier" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) {
    parsedArgs = { tier: rest[0] };
  } else if (cmd === "swarm_set_concurrency" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) {
    const val = rest[0].trim().toLowerCase();
    parsedArgs = ["auto", "tier", "default", "reset", "null"].includes(val)
      ? { reset: true }
      : { maxConcurrent: Number.parseInt(val, 10) };
  } else if (rest[0]) {
    parsedArgs = JSON.parse(rest.join(" "));
  }
  if (args[0] === "compact_logs" && !parsedArgs.action) parsedArgs = { action: "compact", ...parsedArgs };
  else if (args[0] === "backfill_telemetry" && !parsedArgs.action) parsedArgs = { action: "backfill", ...parsedArgs };

  // In CLI mode (background run_command watcher), allow long zero-token waits up to 3600s
  if (cmd === "swarm_wait" && parsedArgs && typeof parsedArgs === "object") {
    parsedArgs = { maxTimeoutSec: 3600, ...parsedArgs };
  }
  const out = await executeToolTracked(dataDir, cmd, parsedArgs);
  console.log(typeof out === "string" ? out : out.text);
}

const rawArgs = process.argv.slice(2);
const dataDir = getDataDir(parseDataDirArg(rawArgs));
const cliIdx = rawArgs.indexOf("--cli");

if (cliIdx !== -1) {
  runCli(dataDir, rawArgs.slice(cliIdx + 1)).catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
} else {
  startMcpServer(dataDir);
}
