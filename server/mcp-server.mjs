#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  listSwarmArtifacts,
  publishNamedArtifact,
  readFilePageUtf8,
  resolveArtifact,
} from "./artifacts.mjs";
import {
  cancelPipeline,
  createPipeline,
  getPipeline,
  listPipelines,
  retryPipelineNodes,
  tickPipeline,
  tickSwarmPipelines,
} from "./pipeline.mjs";
import {
  appendBoardPost,
  createSwarm,
  getDashboardState,
  getDataDir,
  getMaxConcurrent,
  getWorkerDetail,
  killWorkers,
  listGlobalRunningWorkers,
  listSwarms,
  listWorkers,
  PLUGIN_ROOT,
  readBoard,
  readWorkerOutput,
  resolveSwarm,
  sendToWorker,
  spawnWorkers,
  waitForWorkers,
} from "./swarm-core.mjs";

const SERVER_NAME = "codex-swarm";
const SERVER_VERSION = "0.3.0";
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

function formatWorkerRow(w) {
  const dur = formatDuration(w.startedAt, w.finishedAt);
  const tid = w.threadId ? w.threadId.slice(0, 8) : "-";
  const wt = w.worktree ? " worktree" : "";
  const mdl = w.model ? ` model=${w.model}` : "";
  const usageStr = w.usage
    ? ` tok=${w.usage.input_tokens || 0}/${w.usage.output_tokens || 0}`
    : "";
  const summary = w.lastSummary
    ? `\n    ↳ ${w.lastSummary.replace(/\n/g, " ").slice(0, 220)}`
    : w.error
      ? `\n    ! ${w.error.slice(0, 220)}`
      : "";
  return `- @${w.name} [${w.status}] role=${w.role} mode=${w.mode} sandbox=${w.sandbox}${wt}${mdl} turn=${w.turnCount} thread=${tid} elapsed=${dur}${usageStr}${summary}`;
}

const TOOLS = [
  {
    name: "swarm_create",
    description:
      "Create and activate a new Codex multi-agent swarm session with a shared message board and roster.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title for the Codex swarm." },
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
      "Spawn 1 Codex worker, N homogeneous copies (n), or a sharded parallel fan-out group (tasks) in the background. Posts the brief on the shared swarm board and returns immediately unless wait=true.",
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
        role: { type: "string", description: "Short role label (e.g. 'Code Reviewer', 'Backend Author')." },
        brief: { type: "string", description: "Clear assignment: what the worker owns, constraints, and what done looks like." },
        tasks: {
          type: "array",
          items: { type: "string" },
          maxItems: 24,
          description: "Optional per-worker slice targets for parallel sharded fan-out (<name>-1..<k>). Hard global cap: 24 concurrent running workers.",
        },
        n: {
          type: "integer",
          minimum: 1,
          maximum: 24,
          description: "Optional number of homogeneous worker copies (<name>-1..<n>). Hard global cap: 24 concurrent running workers.",
        },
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
        contextId: { type: "string", description: "Optional conversation/session key for scoped swarm resolution." },
        model: { type: "string", description: "Optional Codex model override (-m)." },
        reasoningEffort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: "Optional Codex reasoning effort override.",
        },
        profile: { type: "string", description: "Optional Codex config profile (-p)." },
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
        model: { type: "string", description: "Optional model override for this resumed turn." },
        reasoningEffort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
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
          description: "'all' (default) waits until every tracked worker finishes; 'any' returns as soon as one finishes.",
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
      "Read a Codex worker's full final message ('last'), raw JSONL events ('events'), stderr log ('stderr'), or sent prompt ('prompt').",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        name: { type: "string", description: "Worker roster name." },
        stream: {
          type: "string",
          enum: ["last", "events", "stderr", "prompt", "handoff", "git"],
          description: "Which output stream to read (default 'last'; 'handoff' and 'git' return structured JSON metadata).",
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
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        name: { type: "string", description: "Worker name to kill." },
        all: { type: "boolean", description: "Kill all workers in the swarm." },
      },
    },
  },
  {
    name: "swarm_artifact",
    description:
      "Manage the swarm's lossless shared artifact blackboard: 'list' all reports/artifacts, 'read' any artifact with UTF-8-safe byte pagination and SHA-256 verification, or 'publish' a shared document/file.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm)." },
        action: {
          type: "string",
          enum: ["list", "read", "publish"],
          description: "Operation to perform.",
        },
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
      "Create, inspect, cancel, or retry a durable multi-stage Codex DAG pipeline with automatic lossless upstream report inheritance (dependsOn + inheritReports).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string", description: "Swarm ID (defaults to active swarm; auto-creates on 'create' if omitted)." },
        action: {
          type: "string",
          enum: ["create", "status", "cancel", "retry"],
          description: "Pipeline operation.",
        },
        pipelineId: { type: "string", description: "Pipeline ID (for status/cancel/retry)." },
        name: { type: "string", description: "Short pipeline name (for create)." },
        title: { type: "string", description: "Optional swarm title if auto-creating." },
        goal: { type: "string", description: "Optional swarm goal if auto-creating." },
        cwd: { type: "string", description: "Optional swarm cwd if auto-creating." },
        nodes: {
          type: "array",
          description: "DAG nodes: [{ id, name?, role?, brief, dependsOn?: string[], inheritReports?: boolean, sandbox?, worktree?, model?, reasoningEffort?, cwd?, attachArtifacts? }].",
          items: { type: "object" },
        },
        nodeIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of failed/blocked node IDs to retry.",
        },
      },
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
  // --- App-only tools (visible only to the dashboard UI, hidden from the model) ---
  {
    name: "app_get_state",
    description: "Fetch structured Codex Swarm dashboard snapshot (app-only).",
    inputSchema: {
      type: "object",
      properties: {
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
        swarmId: { type: "string" },
        name: { type: "string" },
        message: { type: "string" },
      },
      required: ["name", "message"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_kill_worker",
    description: "Terminate one or all workers from the dashboard UI (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        name: { type: "string" },
        all: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_post_board",
    description: "Post a coordinator note to the shared swarm message board from the dashboard UI (app-only).",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: { type: "string" },
        to: { type: "string" },
        kind: { type: "string" },
        body: { type: "string" },
      },
      required: ["body"],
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

async function executeTool(dataDir, name, args = {}) {
  switch (name) {
    case "swarm_create": {
      const meta = createSwarm(dataDir, args);
      return `Created Codex swarm "${meta.title}"\nswarmId: ${meta.swarmId}\ncwd: ${meta.cwd}${meta.goal ? `\ngoal: ${meta.goal}` : ""}`;
    }
    case "swarm_spawn": {
      const { swarm, workers } = spawnWorkers(dataDir, args);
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
      const globalRunning = listGlobalRunningWorkers(dataDir);
      const maxConcurrent = getMaxConcurrent();
      if (args.listAll) {
        const all = listSwarms(dataDir);
        if (all.length === 0) return `No Codex swarms found. (Global running: ${globalRunning.length}/${maxConcurrent})`;
        return [
          `Global running Codex workers: ${globalRunning.length}/${maxConcurrent}`,
          ...all.map(
            (s) =>
              `- ${s.swarmId} "${s.title}" cwd=${s.cwd} workers=${s.workerCount} (running=${s.runningCount}, waiting=${s.waitingCount}, failed=${s.failedCount})`
          ),
        ].join("\n");
      }
      const swarm = resolveSwarm(dataDir, args.swarmId);
      const workers = listWorkers(dataDir, swarm.swarmId);
      const board = readBoard(dataDir, swarm.swarmId, { limit: 0 });
      const lines = [
        `Swarm: ${swarm.title} (${swarm.swarmId})`,
        `CWD: ${swarm.cwd}`,
        ...(swarm.goal ? [`Goal: ${swarm.goal}`] : []),
        `Board posts: ${board.length} | Workers: ${workers.length} | Global running: ${globalRunning.length}/${maxConcurrent}`,
        "",
        ...(workers.length > 0 ? workers.map(formatWorkerRow) : ["(no workers spawned yet)"]),
      ];
      return lines.join("\n");
    }
    case "swarm_wait": {
      if (args.pipelineId) {
        const swarm = resolveSwarm(dataDir, args.swarmId);
        const cap = Math.max(1, Number(args.maxTimeoutSec) || 145);
        const clamped = Math.max(1, Math.min(Number(args.timeoutSec) || 90, cap));
        const deadline = Date.now() + clamped * 1000;
        let pipe = tickPipeline(dataDir, swarm.swarmId, args.pipelineId);
        while (pipe && pipe.status === "running" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 500));
          pipe = tickPipeline(dataDir, swarm.swarmId, args.pipelineId);
        }
        if (!pipe) throw new Error(`Pipeline "${args.pipelineId}" not found.`);
        const lines = [
          `Pipeline ${pipe.pipelineId} ("${pipe.name}") [${pipe.status}]${pipe.status === "running" ? " [TIMED OUT]" : ""}:`,
          ...pipe.nodes.map(
            (n) =>
              `- ${n.id} (@${n.workerName}) [${n.state}]${n.dependsOn?.length ? ` deps=[${n.dependsOn.join(",")}]` : ""}${n.turn ? ` turn=${n.turn}` : ""}${n.error ? ` ! ${n.error}` : ""}`
          ),
        ];
        return lines.join("\n");
      }
      const res = await waitForWorkers(dataDir, args);
      try {
        tickSwarmPipelines(dataDir, res.swarm.swarmId);
      } catch {
        // ignore
      }
      const lines = [
        `Swarm ${res.swarm.swarmId} ("${res.swarm.title}") — wait ${res.timedOut ? "TIMED OUT (some workers still running)" : "COMPLETED"}:`,
        ...res.workers.map(formatWorkerRow),
      ];
      return lines.join("\n");
    }
    case "swarm_board": {
      const swarm = resolveSwarm(dataDir, args.swarmId);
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
        ...posts.map((p) => `#${p.seq} [${p.ts}] ${p.from} -> ${p.to} (${p.kind}):\n  ${p.body.replace(/\n/g, "\n  ")}`),
      ];
      return lines.join("\n");
    }
    case "swarm_read": {
      const res = readWorkerOutput(dataDir, args);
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
        const pipe = createPipeline(dataDir, args);
        return [
          `Created pipeline ${pipe.pipelineId} ("${pipe.name}") in swarm ${pipe.swarmId} [${pipe.status}]:`,
          ...pipe.nodes.map(
            (n) =>
              `- ${n.id} (@${n.workerName}) [${n.state}]${n.dependsOn?.length ? ` deps=[${n.dependsOn.join(",")}]` : ""}${n.error ? ` ! ${n.error}` : ""}`
          ),
        ].join("\n");
      }
      const swarm = resolveSwarm(dataDir, args.swarmId);
      if (args.action === "status") {
        if (args.pipelineId) {
          const pipe = tickPipeline(dataDir, swarm.swarmId, args.pipelineId) || getPipeline(dataDir, swarm.swarmId, args.pipelineId);
          return [
            `Pipeline ${pipe.pipelineId} ("${pipe.name}") [${pipe.status}]:`,
            ...pipe.nodes.map(
              (n) =>
                `- ${n.id} (@${n.workerName}) [${n.state}]${n.dependsOn?.length ? ` deps=[${n.dependsOn.join(",")}]` : ""}${n.turn ? ` turn=${n.turn}` : ""}${n.error ? ` ! ${n.error}` : ""}`
            ),
          ].join("\n");
        }
        const pipes = tickSwarmPipelines(dataDir, swarm.swarmId);
        if (pipes.length === 0) return `No pipelines in swarm ${swarm.swarmId}.`;
        return pipes
          .map(
            (p) =>
              `- ${p.pipelineId} "${p.name}" [${p.status}] nodes=${p.nodes.length} (${JSON.stringify(p.counts || {})})`
          )
          .join("\n");
      }
      if (args.action === "cancel") {
        const pipe = cancelPipeline(dataDir, { swarmId: swarm.swarmId, pipelineId: args.pipelineId });
        return `Cancelled pending nodes in pipeline ${pipe.pipelineId} [${pipe.status}].`;
      }
      if (args.action === "retry") {
        const pipe = retryPipelineNodes(dataDir, {
          swarmId: swarm.swarmId,
          pipelineId: args.pipelineId,
          nodeIds: args.nodeIds,
        });
        return `Retried pipeline ${pipe.pipelineId} [${pipe.status}]:\n${pipe.nodes.map((n) => `- ${n.id} [${n.state}]`).join("\n")}`;
      }
      throw new Error(`Unsupported swarm_pipeline action: ${args.action}`);
    }
    case "swarm_kill": {
      const res = killWorkers(dataDir, args);
      if (res.killed.length === 0) {
        return `Swarm ${res.swarm.swarmId} — no running workers to stop (finished workers preserved).`;
      }
      return `Swarm ${res.swarm.swarmId} — stopped running worker(s): ${res.killed.join(", ")}`;
    }
    case "swarm_dashboard": {
      const state = getDashboardState(dataDir, { swarmId: args.swarmId });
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
        summaryLines.push("No Codex swarms recorded yet.");
      }
      return {
        text: summaryLines.join("\n"),
        structuredContent: state,
      };
    }
    case "app_get_state": {
      const state = getDashboardState(dataDir, { swarmId: args.swarmId });
      return {
        text: `Codex Swarm state (${state.globalRunningCount}/${state.maxConcurrent} running)`,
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
      });
      return {
        text: `Resumed @${res.worker.name} (turn ${res.worker.turnCount})`,
        structuredContent: res,
      };
    }
    case "app_kill_worker": {
      const res = killWorkers(dataDir, {
        swarmId: args.swarmId,
        name: args.name,
        all: Boolean(args.all),
      });
      return {
        text: res.killed.length ? `Stopped: ${res.killed.join(", ")}` : "No running workers to stop",
        structuredContent: res,
      };
    }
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
          const rawRes = await executeTool(dataDir, toolName, toolArgs);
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
  const cmd = args[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "codex-swarm CLI (shares state & board with the MCP server)",
        "Usage:",
        "  node mcp-server.mjs --cli <tool_name> '<json_args>'",
        "  node mcp-server.mjs --cli <tool_name> --stdin <<'EOF' ... EOF",
        "  node mcp-server.mjs --cli <tool_name> --file args.json",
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
  } else if (rest[0]) {
    parsedArgs = JSON.parse(rest.join(" "));
  }

  // In CLI mode (background run_command watcher), allow long zero-token waits up to 3600s
  if (cmd === "swarm_wait" && parsedArgs && typeof parsedArgs === "object") {
    parsedArgs = { maxTimeoutSec: 3600, ...parsedArgs };
  }
  const out = await executeTool(dataDir, cmd, parsedArgs);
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
