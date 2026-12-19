#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getQuotaTierConfig, listQuotaTiers, QUOTA_TIERS } from "./quota-tiers.mjs";
import { SwarmRuntime } from "./runtime.mjs";
import { captureGitSnapshot } from "./worktree.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

const SERVER_NAME = "codex-swarm";
const SERVER_VERSION = "0.5.0";
export const APP_URI = "ui://codex-swarm/dashboard.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-01-26"]);

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const EFFORT = { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "ultra"] };
const SANDBOX = { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] };
const QUOTA_TIER = { type: "string", enum: Object.keys(QUOTA_TIERS) };
const APP_ONLY = { ui: { visibility: ["app"] } };
const toolDef = (name, description, properties, required, extra) => ({
  name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) }, ...extra,
});

export const TOOLS = [
  toolDef(
    "codex_swarm",
    "Manage a Codex swarm session: title (create/rename with cwd, defaultModel, defaultEffort, tier), status (roster/slots or listAll), models (list models/rate limits), set_tier (plus|pro100|pro200|pro500|unlimited), or delete (remove an old swarm and its worktrees/threads).",
    {
      action: { type: "string", enum: ["title", "status", "models", "set_tier", "delete"] },
      swarmId: S, title: S, cwd: S, newSwarm: B, defaultModel: S, defaultEffort: S, tier: S, listAll: B, all: B,
    },
    ["action"]
  ),
  toolDef(
    "codex_worker_add",
    "Add Codex worker(s) to a swarm (single, n copies, tasks as JSON array string or newline-separated list, or fork from waiting/stopped worker). workspace: 'inherit' (default, sandbox 'read-only') | 'worktree' | 'share' (sandbox 'workspace-write'). channels: comma-separated names.",
    {
      swarmId: S, name: S, brief: S, n: I(1, 24), tasks: S, fork: S, channels: S, workspace: S, sandbox: S, model: S, effort: S,
    },
    ["name", "brief"]
  ),
  toolDef(
    "codex_worker_control",
    "Hot-swap a waiting/stopped worker's model/effort (keeping thread history) or permanently kill worker(s) (deleting managed worktrees and forked threads child-before-parent).",
    {
      action: { type: "string", enum: ["model", "kill"] },
      swarmId: S, name: S, model: S, effort: S, reason: S,
    },
    ["action", "name"]
  ),
  toolDef(
    "codex_swarm_ops",
    "Manage area channels (action='channel', op='create'|'subscribe'|'unsubscribe'|'list'|'archive') or check/integrate managed Git worktrees (action='merge_check'|'integrate', strategy='patch'|'merge', workers=comma-separated names).",
    {
      action: { type: "string", enum: ["channel", "merge_check", "integrate"] },
      swarmId: S, op: S, channel: S, name: S, topic: S, fromSeq: I(1), workers: S, dryRun: B, strategy: S,
    },
    ["action"]
  ),
  toolDef(
    "codex_post_message",
    "Post to the shared Codex swarm board. Tag @name, @group, @#channel, or @all to wake recipients (turn/steer if busy, fresh turn/start if idle). Post '[done] <summary>' without '@' to mark swarm complete.",
    { swarmId: S, text: S, channel: S }, ["text"]
  ),
  toolDef(
    "codex_read_board",
    "Read Codex swarm board messages oldest-first (by since, seqs, or latest limit), or set status=true for the live member cursor table (state, parked_on, read_seq, last_post_seq).",
    { swarmId: S, since: I(0), seqs: { type: "array", items: I(1) }, limit: I(1, 200), channel: S, status: B }
  ),
  toolDef(
    "codex_swarm_wait",
    "Event-driven zero-polling sleep until a matching Codex swarm board message arrives after `since` (default mentions_only=true). Returns matching messages immediately on wake.",
    { swarmId: S, since: I(0), mentions_only: B, timeoutSec: I(1, 145) }, ["since"]
  ),
  toolDef(
    "codex_swarm_dashboard",
    "Open or refresh the lightweight Codex Swarm live dashboard in Antigravity's side pane or sidebar (Overview, Channels/Board, Member Cursor Table, live worker activity).",
    { swarmId: S }, null,
    {
      title: "Codex Swarm",
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Codex Swarm", hideFloatingComposer: true },
            { type: "global", title: "Codex Swarm" },
          ],
        },
      },
    }
  ),
  toolDef("app_get_state", "Fetch compact dashboard state snapshot (app-only).", { swarmId: S }, null, { _meta: APP_ONLY }),
  toolDef("app_read_worker", "Fetch live output, transcript, and Git snapshot for one worker (app-only).", { swarmId: S, name: S }, ["name"], { _meta: APP_ONLY }),
  toolDef("app_post_message", "Post a coordinator board message from the dashboard UI (app-only).", { swarmId: S, channel: S, text: S }, ["text"], { _meta: APP_ONLY }),
  toolDef("app_worker_action", "Kill, interrupt, or hot-swap model for a worker from the dashboard UI (app-only).", {
    swarmId: S, action: { type: "string", enum: ["kill", "model", "interrupt"] },
    name: S, model: { type: ["string", "null"] }, effort: { type: ["string", "null"] },
  }, ["action", "name"], { _meta: APP_ONLY }),
  toolDef("app_set_tier", "Update global concurrency quota tier from the dashboard UI (app-only).", { tier: QUOTA_TIER }, ["tier"], { _meta: APP_ONLY }),
  toolDef("app_delete_swarm", "Delete a swarm session and clean up its workers/worktrees from the dashboard UI (app-only).", { swarmId: S }, ["swarmId"], { _meta: APP_ONLY }),
];

export function resolveDataDir(explicitDir) {
  return path.resolve(explicitDir || process.env.CODEX_SWARM_DATA_DIR || path.join(PLUGIN_ROOT, ".data"));
}

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

function loadDashboardHtml() {
  const htmlPath = process.env.CODEX_SWARM_APP_HTML || path.join(PLUGIN_ROOT, "ui", "dist", "dashboard.html");
  if (!fs.existsSync(htmlPath)) throw new Error(`Dashboard HTML not found at ${htmlPath}. Run 'npm run build' in ui/.`);
  return fs.readFileSync(htmlPath, "utf8");
}

export function buildDashboardState(runtime, { swarmId } = {}) {
  const quotaTier = getQuotaTierConfig(runtime.dataDir), activeSwarmId = runtime.board.getActiveSwarmId();
  const targetId = swarmId && runtime.board.sessions.has(swarmId) ? swarmId : activeSwarmId;
  const session = targetId ? runtime.board.sessions.get(targetId) : null;
  const rawWt = session ? runtime.getWorktreeOverview(session.swarmId) : null;
  const worktreeOverview = rawWt ? {
    status: rawWt.status,
    baseCommit: rawWt.baseCommit ?? null,
    overlaps: (rawWt.overlaps || []).slice(0, 20).map((o) => ({ a: o.a, b: o.b, paths: (o.paths || []).slice(0, 12) })),
    manualReviewRequired: Array.isArray(rawWt.manualReviewRequired) ? rawWt.manualReviewRequired.slice(0, 20) : Boolean(rawWt.manualReviewRequired),
  } : null;
  const currentSwarm = session ? {
    meta: session.meta,
    channels: runtime.board.listChannels(session.swarmId),
    members: Object.values(session.members).map(({ threadId: _t, threadPendingDelete: _p, ...m }) => ({
      ...m, channels: [...m.channels], queued: runtime.isWorkerQueued(session.swarmId, m.name),
    })),
    board: session.posts.slice(-200).map((p) => ({ ...p, text: p.text.length > 2000 ? `${p.text.slice(0, 2000)}... [truncated]` : p.text })),
    plan: runtime.board.loadPlan(session.swarmId),
    worktreeOverview,
    stallState: runtime.getStallState(session.swarmId),
  } : null;
  return {
    schemaVersion: 5, generatedAt: new Date().toISOString(), slots: runtime.slots.stats(),
    quotaTier, quotaTiers: listQuotaTiers(), activeSwarmId, selectedSwarmId: session?.swarmId ?? null,
    swarms: runtime.board.listSwarms().slice(0, 30), currentSwarm, models: runtime.getCachedModels(),
  };
}

export function buildWorkerDetail(runtime, { swarmId, name } = {}) {
  const session = runtime.board.resolveSwarm(swarmId), member = session.members[name];
  if (!member) throw new Error(`Member "@${name}" not found in swarm "${session.swarmId}".`);
  let git = null;
  try { git = captureGitSnapshot(member.workspace || session.meta.cwd); } catch {}
  const { threadId: _t, threadPendingDelete: _p, ...safe } = member;
  return {
    swarmId: session.swarmId,
    member: { ...safe, queued: runtime.isWorkerQueued(session.swarmId, name) },
    liveText: runtime.getLiveText(session.swarmId, name),
    transcript: runtime.board.readTranscript(session.swarmId, name, 120),
    git,
  };
}

function formatCursorRow(m) {
  const state = m.retrying ? `retrying(${m.retryCount})` : m.queued ? `${m.state}(queued)` : m.state;
  const parked = m.parked_on ? `${m.parked_on.mode}@#${m.parked_on.since}` : "-";
  const lastPost = m.last_post_seq ? `#${m.last_post_seq} (${(m.last_post_time || "").slice(11, 19)})` : "—";
  const ws = m.workspace?.mode === "worktree" ? ` wt:${m.workspace.branch || "detached"}` : "";
  const mdl = `${m.resolvedModel || m.model || "default"}${m.effort ? `/${m.effort}` : ""}`;
  const err = m.lastError ? ` !${m.lastError.code}` : "";
  const act = m.lastActivity ? ` | ${m.lastActivity.replace(/\n/g, " ").slice(0, 90)}` : "";
  return `- @${m.name} [${state}] model=${mdl} ch=[${m.channels.join(",")}]${ws} parked=${parked} read=#${m.read_seq || 0} post=${lastPost}${err}${act}`;
}

const formatPosts = (posts) =>
  posts.map((p) => `#${p.seq} [${(p.ts || "").slice(11, 19)}] #${p.channel} @${p.agent}${p.autoPosted ? " (auto)" : ""}: ${p.text}`);

async function handleSwarmTool(runtime, args) {
  switch (args.action) {
    case "title": {
      const meta = runtime.setTitle({ ...args, quotaTier: args.quotaTier ?? args.tier });
      return `Swarm "${meta.title}" (${meta.swarmId})\ncwd: ${meta.cwd}`;
    }
    case "status": {
      const st = runtime.getStatus(args.swarmId, { listAll: Boolean(args.listAll) });
      const slotLine = `Tier: ${st.quotaTier.id} | Slots: ${st.slots.active}/${st.slots.max}${st.slots.queued ? ` (+${st.slots.queued} queued)` : ""}`;
      if (args.listAll) {
        if (!st.swarms.length) return `${slotLine}\nNo swarms recorded yet.`;
        return [slotLine, ...st.swarms.map((s) => `- ${s.swarmId} "${s.title}" cwd=${s.cwd} live=${s.liveCount} working=${s.workingCount} head=#${s.head}${s.doneAt ? " [done]" : ""}`)].join("\n");
      }
      const chLine = `Channels: ${st.channels.map((c) => `#${c.name}(${c.subscriberCount}${c.archived ? ",archived" : ""})`).join(" ")}`;
      const wt = st.worktreeOverview;
      const wtLine = wt ? `Worktrees: ${wt.status}${wt.overlaps.length ? ` (${wt.overlaps.length} overlap)` : ""}` : null;
      const hdr = `Swarm: "${st.meta.title}" (${st.swarmId}) | cwd=${st.meta.cwd} | head=#${st.head} | killed=${st.killedCount}${st.meta.doneAt ? " [DONE]" : ""}`;
      return [slotLine, hdr, chLine, ...(wtLine ? [wtLine] : []), ...st.members.map(formatCursorRow)].join("\n");
    }
    case "models": {
      const res = await runtime.listModels({ all: Boolean(args.all) });
      const lines = [`Default model (config.toml): ${res.defaultModel || "(codex default)"}`];
      if (res.rateLimits) lines.push(`Rate limits: ${JSON.stringify(res.rateLimits)}`);
      else if (res.quotaNote) lines.push(`Quota note: ${res.quotaNote}`);
      for (const m of res.models) {
        lines.push(`- ${m.slug}${m.isDefault ? " (default)" : ""}${m.isGroup ? " [group]" : ""}${m.reasoningLevels?.length ? ` effort=[${m.reasoningLevels.join(",")}]` : ""}`);
      }
      return lines.join("\n");
    }
    case "add": {
      const res = runtime.addWorkers(args.swarmId, "coordinator", args);
      const rows = res.members.map((m, i) => `- @${m.name} (#${res.briefSeqs[i]} in #${res.channel}) sandbox=${m.sandbox}${m.workspace?.mode === "worktree" ? ` wt=${m.workspace.branch}` : ""}${m.forkParent ? ` fork=${m.forkParent}` : ""}`);
      return [`Added ${res.members.length} worker(s) to swarm ${res.swarmId}:`, ...rows].join("\n");
    }
    case "model": {
      const res = runtime.switchModel(args.swarmId, "coordinator", args);
      return `Switched model for [${res.updated.join(", ")}] in ${res.swarmId} -> ${res.model || "default"}${res.effort ? ` (effort=${res.effort})` : ""}`;
    }
    case "channel": {
      const res = runtime.channelOp(args.swarmId, "coordinator", args);
      if (args.op === "list") {
        return res.channels.map((c) => `- #${c.name} subs=${c.subscriberCount} posts=${c.postCount}${c.archived ? " [archived]" : ""}${c.fromSeq ? ` from=#${c.fromSeq}` : ""}${c.topic ? ` — ${c.topic}` : ""}`).join("\n");
      }
      return `Channel ${args.op} ok: ${JSON.stringify(res)}`;
    }
    case "kill": {
      const res = await runtime.killWorkers(args.swarmId, "coordinator", args);
      const orphan = res.orphanedHelpers.length ? `\nNote: orphaned helpers still live: ${res.orphanedHelpers.map((n) => `@${n}`).join(", ")}` : "";
      return `Killed [${res.killed.join(", ")}] in ${res.swarmId}${orphan}`;
    }
    case "merge_check": {
      const report = runtime.runMergeCheck(args.swarmId, args);
      return { text: JSON.stringify(report, null, 2), structuredContent: report };
    }
    case "integrate": {
      const report = runtime.runIntegrate(args.swarmId, args);
      return { text: JSON.stringify(report, null, 2), structuredContent: report };
    }
    case "set_tier": {
      const res = runtime.setTier(args.tier);
      const note = res.quotaTier.source === "env" ? ` (saved ${res.quotaTier.savedTier}; CODEX_SWARM_TIER env active)` : "";
      return `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})${note}`;
    }
    case "delete": {
      const res = await runtime.deleteSwarm(args.swarmId);
      return `Deleted swarm ${res.deleted}${res.nextActiveSwarmId ? ` (active -> ${res.nextActiveSwarmId})` : " (no swarms remaining)"}`;
    }
    default:
      throw new Error(`Unsupported swarm action "${args.action}".`);
  }
}

function parseStringList(val, splitNewlines = false) {
  if (val == null || Array.isArray(val)) return val;
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) return parsed.map(String); } catch {}
  }
  return trimmed.split(splitNewlines ? /\r?\n/ : /[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

export async function executeTool(runtime, name, rawArgs = {}, { allowLongWait = false } = {}) {
  const merged = rawArgs?.options && typeof rawArgs.options === "object" ? { ...rawArgs.options, ...rawArgs } : { ...rawArgs };
  if (typeof merged.tasks === "string") merged.tasks = parseStringList(merged.tasks, true);
  if (typeof merged.channels === "string") merged.channels = parseStringList(merged.channels, false);
  if (typeof merged.workers === "string") merged.workers = parseStringList(merged.workers, false);
  const args = merged;
  switch (name) {
    case "codex_swarm":
    case "codex_worker_control":
    case "codex_swarm_ops":
    case "swarm": return handleSwarmTool(runtime, args);
    case "codex_worker_add": return handleSwarmTool(runtime, { ...args, action: "add" });
    case "codex_post_message":
    case "post_message": {
      const res = runtime.postMessage(args.swarmId, { agent: "coordinator", channel: args.channel, text: args.text });
      const notes = [res.woken.length && `woken=${res.woken.join(",")}`, res.steered.length && `steered=${res.steered.join(",")}`, res.queued.length && `queued=${res.queued.join(",")}`].filter(Boolean).join(" ");
      return `Posted #${res.post.seq} in #${res.post.channel} (${res.swarmId})${notes ? ` | ${notes}` : ""}`;
    }
    case "codex_read_board":
    case "read_board": {
      const res = runtime.readBoard(args.swarmId, { ...args, viewer: "coordinator" });
      if (args.status) {
        return [`Swarm "${res.title}" (${res.swarmId}) | head=#${res.head} | live=${res.members.length} killed=${res.killedCount}${res.doneAt ? " [DONE]" : ""}`, ...res.members.map(formatCursorRow)].join("\n");
      }
      return [`Board (${res.swarmId}) | head=#${res.head} | showing ${res.messages.length} post(s)${res.hasMore ? " (more available)" : ""}:`, ...(res.messages.length ? formatPosts(res.messages) : ["(no matching posts)"])].join("\n");
    }
    case "codex_swarm_wait":
    case "swarm_wait": {
      const res = await runtime.waitForBoard(args.swarmId, { ...args, maxTimeoutSec: allowLongWait ? 3600 : 145 });
      const working = res.status.members.filter((m) => m.role !== "coordinator" && m.state === "working").map((m) => m.name);
      return [`codex_swarm_wait ${res.timedOut ? "TIMED OUT" : `WOKE (${res.messages.length} new)`} | swarm=${res.swarmId} head=#${res.head} | working=[${working.join(",")}]`, ...(res.messages.length ? formatPosts(res.messages) : ["(no new matching posts)"])].join("\n");
    }
    case "codex_swarm_dashboard":
    case "swarm_dashboard": {
      const state = buildDashboardState(runtime, { swarmId: args.swarmId }), cur = state.currentSwarm;
      const lines = [`Codex Swarm Dashboard — slots ${state.slots.active}/${state.slots.max} (queued=${state.slots.queued}, tier=${state.quotaTier.id})`];
      if (cur) {
        const live = cur.members.filter((m) => !m.killed && m.role !== "coordinator");
        lines.push(`Active: "${cur.meta.title}" (${cur.meta.swarmId}) | head=#${cur.board.at(-1)?.seq || 0} | live=${live.length}`, ...live.map(formatCursorRow));
      } else lines.push("No active Codex swarms yet.");
      return { text: lines.join("\n"), structuredContent: state };
    }
    case "app_get_state": {
      const state = buildDashboardState(runtime, { swarmId: args.swarmId });
      return { text: `State (${state.slots.active}/${state.slots.max} slots)`, structuredContent: state };
    }
    case "app_read_worker": {
      const detail = buildWorkerDetail(runtime, { swarmId: args.swarmId, name: args.name });
      return { text: `Worker @${detail.member.name} [${detail.member.state}]`, structuredContent: detail };
    }
    case "app_post_message": {
      const res = runtime.postMessage(args.swarmId, { agent: "coordinator", channel: args.channel, text: args.text });
      return { text: `Posted #${res.post.seq}`, structuredContent: res };
    }
    case "app_worker_action": {
      const res = args.action === "kill" ? await runtime.killWorkers(args.swarmId, "coordinator", { name: args.name })
        : args.action === "interrupt" ? await runtime.interruptWorker(args.swarmId, "coordinator", { name: args.name })
          : args.action === "model" ? runtime.switchModel(args.swarmId, "coordinator", args)
            : (() => { throw new Error(`Unsupported app_worker_action "${args.action}".`); })();
      return { text: `${args.action} @${args.name} ok`, structuredContent: res };
    }
    case "app_set_tier": {
      const res = runtime.setTier(args.tier);
      return { text: `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})`, structuredContent: res };
    }
    case "app_delete_swarm": {
      const res = await runtime.deleteSwarm(args.swarmId);
      return { text: `Deleted swarm ${res.deleted}`, structuredContent: res };
    }
    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

// --- Zero-Dependency MCP Stdio Server (NDJSON & Content-Length framing) ---

export function startMcpServer(dataDir) {
  const runtime = new SwarmRuntime(dataDir);
  let useContentLength = false, buf = Buffer.alloc(0), pending = 0, stdinEnded = false, closing = false;

  const send = (obj) => {
    const json = JSON.stringify(obj);
    process.stdout.write(useContentLength ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}` : `${json}\n`);
  };
  const shutdown = async (immediate = false) => {
    if (closing) return;
    closing = true;
    const force = setTimeout(() => process.exit(0), 500);
    force.unref?.();
    await runtime.close().catch(() => {});
    if (immediate) return process.exit(0);
    process.stdout.end(() => process.exit(0));
  };
  const maybeExit = () => { if (stdinEnded && pending === 0) void shutdown(false); };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return;
    const { id, method, params } = msg;
    try {
      if (method === "initialize") {
        const ver = PROTOCOL_VERSIONS.has(params?.protocolVersion) ? params.protocolVersion : "2025-03-26";
        return send({ jsonrpc: "2.0", id, result: { protocolVersion: ver, capabilities: { tools: {}, resources: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "resources/list") {
        return send({ jsonrpc: "2.0", id, result: { resources: [{ uri: APP_URI, name: "Codex Swarm Dashboard", description: "Live overview, channels, board, and member cursor table.", mimeType: APP_MIME_TYPE, _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "resources/read") {
        if (params?.uri !== APP_URI) return send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } });
        return send({ jsonrpc: "2.0", id, result: { contents: [{ uri: APP_URI, mimeType: APP_MIME_TYPE, text: loadDashboardHtml(), _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        try {
          const raw = await executeTool(runtime, params?.name, params?.arguments || {});
          const result = { content: [{ type: "text", text: typeof raw === "string" ? raw : raw.text }], isError: false };
          if (raw && typeof raw === "object" && raw.structuredContent !== undefined) result.structuredContent = raw.structuredContent;
          return send({ jsonrpc: "2.0", id, result });
        } catch (err) {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }], isError: true } });
        }
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } });
    }
  };

  const dispatch = (msg) => { pending++; Promise.resolve(handleMessage(msg)).catch(() => {}).finally(() => { pending--; maybeExit(); }); };

  const drainBuffer = () => {
    while (buf.length > 0) {
      if (/^Content-Length:/i.test(buf.subarray(0, Math.min(buf.length, 64)).toString("utf8"))) {
        useContentLength = true;
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const m = buf.subarray(0, headerEnd).toString("utf8").match(/Content-Length:\s*(\d+)/i);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const len = Number.parseInt(m[1], 10), start = headerEnd + 4;
        if (buf.length < start + len) return;
        const body = buf.subarray(start, start + len).toString("utf8");
        buf = buf.subarray(start + len);
        try { dispatch(JSON.parse(body)); } catch {}
      } else {
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line) try { dispatch(JSON.parse(line)); } catch {}
      }
    }
  };

  process.stdin.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); drainBuffer(); });
  process.stdin.on("end", () => { stdinEnded = true; maybeExit(); });
  process.stdout.on("error", () => void shutdown(true));
  process.on("SIGTERM", () => void shutdown(true));
  process.on("SIGINT", () => void shutdown(true));
  return runtime;
}

async function runCli(dataDir, argv) {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log("codex-swarm v0.5.0 CLI\nUsage: node server/mcp-server.mjs [--data-dir <dir>] --cli <codex_swarm|codex_post_message|codex_read_board|codex_swarm_wait|codex_swarm_dashboard|set_tier> [<json> | --stdin | --file <path>]");
    return;
  }
  const rest = argv.slice(1);
  let parsed = {};
  if (rest[0] === "--stdin") { const raw = fs.readFileSync(0, "utf8").trim(); parsed = raw ? JSON.parse(raw) : {}; }
  else if (rest[0] === "--file" && rest[1]) parsed = JSON.parse(fs.readFileSync(path.resolve(rest[1]), "utf8"));
  else if (cmd === "set_tier" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) parsed = { tier: rest[0] };
  else if (rest[0]) parsed = JSON.parse(rest.join(" "));

  const runtime = new SwarmRuntime(dataDir, { cliMode: true });
  try {
    const toolName = cmd === "set_tier" ? "codex_swarm" : cmd;
    const toolArgs = cmd === "set_tier" ? { action: "set_tier", tier: parsed.tier } : parsed;
    const out = await executeTool(runtime, toolName, toolArgs, { allowLongWait: true });
    console.log(typeof out === "string" ? out : out.text);
  } finally {
    await runtime.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
  const rawArgs = process.argv.slice(2);
  const dataDir = resolveDataDir(parseDataDirArg(rawArgs));
  const cliIdx = rawArgs.indexOf("--cli");
  if (cliIdx !== -1) {
    runCli(dataDir, rawArgs.slice(cliIdx + 1)).catch((err) => { console.error(`Error: ${err?.message || String(err)}`); process.exit(1); });
  } else startMcpServer(dataDir);
}
