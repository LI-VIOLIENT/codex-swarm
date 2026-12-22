#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  listQuotaTiers,
  MAX_CONCURRENT_LIMIT,
  QUOTA_TIERS,
} from "./quota-tiers.mjs";
import {
  addCustomRule,
  getCustomRules,
  MAX_WORKER_RULES_BYTES,
  removeCustomRule,
  resetCustomRules,
  setCustomRules,
} from "./rules.mjs";
import { SwarmRuntime } from "./runtime.mjs";
import {
  backfillHistoricalTelemetry,
  compactHistoricalLogs,
  formatTelemetrySummary,
  recordOpTelemetry,
  summarizeTelemetry,
} from "./telemetry.mjs";
import { captureGitSnapshot } from "./worktree.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

const SERVER_NAME = "codex-swarm";
const SERVER_VERSION = "0.7.1";
export const APP_URI = "ui://codex-swarm/dashboard.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-01-26"]);

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const QUOTA_TIER = { type: "string", enum: Object.keys(QUOTA_TIERS) };
const APP_ONLY = { ui: { visibility: ["app"] } };
const toolDef = (name, description, properties, required, extra) => ({
  name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) }, ...extra,
});

export const TOOLS = [
  toolDef(
    "codex_swarm",
    "Manage a multi-harness swarm session (codex, claude, pi, omp, dsh): title (create/rename with cwd, contextId, defaultHarness, defaultModel, defaultEffort='medium' or 'max' for omp, defaultPure, tier), status (roster/slots or listAll), models (list models/harnesses, pass harness='codex'|'claude'|'pi'|'omp'|'dsh'), discover (inspect locally installed harnesses, default models, sandbox tiers, and whether personal rules/AGENTS.local.md onboarding is configured), set_tier (resets custom cap), set_concurrency (1..64 or reset=true), or delete (remove swarm + worktrees/threads).",
    {
      action: { type: "string", enum: ["title", "status", "models", "discover", "set_tier", "set_concurrency", "delete"] },
      swarmId: S, contextId: S, title: S, cwd: S, newSwarm: B,
      defaultHarness: S, harness: S, defaultModel: S, defaultEffort: S, defaultPure: B,
      tier: S, maxConcurrent: I(1, MAX_CONCURRENT_LIMIT), reset: B,
      listAll: B, all: B,
    },
    ["action"]
  ),
  toolDef(
    "codex_worker_add",
    `Add worker(s) to a swarm using harness='codex'|'claude'|'pi'|'omp'|'dsh' (default swarm defaultHarness or 'codex'; supports single, n copies 1..${MAX_CONCURRENT_LIMIT}, tasks array/newline list, or same-harness fork). Default effort='medium' (omp defaults to 'max'). Concurrent Git writers auto-isolate into managed worktrees across all harnesses; non-Git writers serialize automatically (override with allowSharedCheckout=true). Set pure=true for clean zero-memory one-shot mode.`,
    {
      swarmId: S, contextId: S, name: S, brief: S, role: S, cwd: S,
      harness: S, n: I(1, MAX_CONCURRENT_LIMIT), tasks: S, fork: S, channels: S,
      workspace: S, sandbox: S, model: S, effort: S,
      pure: B, allowSharedCheckout: B,
    },
    ["name", "brief"]
  ),
  toolDef(
    "codex_worker_control",
    "Control worker(s): model (hot-swap model/effort preserving thread history), interrupt (stop active turn keeping thread), or kill (permanent termination + worktree/thread cleanup).",
    {
      action: { type: "string", enum: ["model", "interrupt", "kill"] },
      swarmId: S, contextId: S, name: S, model: S, effort: S, reason: S,
    },
    ["action", "name"]
  ),
  toolDef(
    "codex_swarm_ops",
    "Manage area channels (action='channel', op='create'|'subscribe'|'unsubscribe'|'list'|'archive') or check/integrate managed Git worktrees (action='merge_check'|'integrate', strategy='patch'|'merge', dryRun, includeUntracked, workers=comma-separated names).",
    {
      action: { type: "string", enum: ["channel", "merge_check", "integrate"] },
      swarmId: S, contextId: S, op: S, channel: S, name: S, topic: S, fromSeq: I(1),
      workers: S, dryRun: B, includeUntracked: B, strategy: S,
    },
    ["action"]
  ),
  toolDef(
    "codex_post_message",
    "Post to the shared Codex swarm board. Tag @name, @group, @#channel, or @all to wake recipients (live turn/steer if busy, fresh turn if idle). Post '[done] <summary>' without '@' to mark swarm complete.",
    { swarmId: S, contextId: S, text: S, channel: S }, ["text"]
  ),
  toolDef(
    "codex_read_board",
    "Read Codex swarm board messages oldest-first (by since, seqs, or latest limit), or set status=true for the live member cursor table.",
    { swarmId: S, contextId: S, since: I(0), seqs: { type: "array", items: I(1) }, limit: I(1, 200), channel: S, status: B }
  ),
  toolDef(
    "codex_swarm_wait",
    "Event-driven zero-polling sleep until a matching Codex swarm board message arrives after `since` (default mentions_only=true). Returns matching messages immediately on wake.",
    { swarmId: S, contextId: S, since: I(0), mentions_only: B, timeoutSec: I(1, 145) }, ["since"]
  ),
  toolDef(
    "codex_telemetry",
    "Inspect structured turn/ops telemetry summary (latency, tokens, cache hit rate, pure/auto-worktree adoption, startup rituals, error kinds, disk footprint), compact large JSONL logs to .gz, or backfill historical turns.",
    {
      action: { type: "string", enum: ["summary", "compact", "backfill"] },
      days: I(0, 365), dryRun: B, minBytes: I(1024), format: { type: "string", enum: ["text", "json"] },
    }
  ),
  toolDef(
    "codex_rules",
    "Read, distill/add, replace, remove, or reset personal custom swarm rules stored in gitignored rules/AGENTS.local.md (trigger: always_on, auto-loaded by Antigravity and preserved across plugin updates; optional ## Worker Rules / ## Worker 规则 section also applies to non-pure workers).",
    {
      action: { type: "string", enum: ["get", "add", "set", "remove", "reset"] },
      rule: S, title: S, scope: { type: "string", enum: ["coordinator", "worker"] },
      content: S, index: I(1, 500), match: S,
    },
    ["action"]
  ),
  toolDef(
    "codex_swarm_dashboard",
    "Open or refresh the Codex Swarm live dashboard in Antigravity's side pane or sidebar (Global Fleet, Session-Bound Overview, Agents Conversation Stream, Channels/Board, 1..64 Concurrency Cap).",
    { swarmId: S, contextId: S, swarmLimit: I(1, 200) }, null,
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
  toolDef("app_get_state", "Fetch dashboard state snapshot (app-only).", { swarmId: S, contextId: S, swarmLimit: I(1, 200) }, null, { _meta: APP_ONLY }),
  toolDef("app_read_worker", "Fetch live streaming output, transcript, and optional Git snapshot for one worker (app-only).", { swarmId: S, name: S, includeGit: B }, ["name"], { _meta: APP_ONLY }),
  toolDef("app_post_message", "Post a coordinator board message from the dashboard UI (app-only).", { swarmId: { type: "string", minLength: 1 }, channel: S, text: S }, ["swarmId", "text"], { _meta: APP_ONLY }),
  toolDef("app_worker_action", "Kill, interrupt, or hot-swap model/effort for a worker from the dashboard UI (app-only).", {
    swarmId: { type: "string", minLength: 1 },
    action: { type: "string", enum: ["kill", "model", "interrupt"] },
    name: S, model: { type: ["string", "null"] }, effort: { type: ["string", "null"] },
  }, ["swarmId", "action", "name"], { _meta: APP_ONLY }),
  toolDef("app_set_tier", "Update global concurrency quota tier from the dashboard UI (app-only).", { tier: QUOTA_TIER }, ["tier"], { _meta: APP_ONLY }),
  toolDef("app_set_concurrency", "Update custom global concurrency cap (1..64) or reset to tier default from the dashboard UI (app-only).", {
    maxConcurrent: I(1, MAX_CONCURRENT_LIMIT), reset: B,
  }, null, { _meta: APP_ONLY }),
  toolDef("app_delete_swarm", "Delete a swarm session and clean up its workers/worktrees from the dashboard UI (app-only).", { swarmId: { type: "string", minLength: 1 } }, ["swarmId"], { _meta: APP_ONLY }),
  toolDef("app_get_rules", "Fetch personal custom swarm rules from rules/AGENTS.local.md (app-only).", {}, null, { _meta: APP_ONLY }),
  toolDef("app_save_rules", "Save, add, or reset personal custom swarm rules in rules/AGENTS.local.md from the dashboard UI (app-only).", {
    content: S, action: S, rule: S, title: S, scope: S,
  }, null, { _meta: APP_ONLY }),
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

let _cachedDashboardHtml = { path: null, mtimeMs: -1, size: -1, text: null };
function loadDashboardHtml() {
  const htmlPath = process.env.CODEX_SWARM_APP_HTML || path.join(PLUGIN_ROOT, "ui", "dist", "dashboard.html");
  if (!fs.existsSync(htmlPath)) throw new Error(`Dashboard HTML not found at ${htmlPath}. Run 'npm run build' in ui/.`);
  const st = fs.statSync(htmlPath);
  if (_cachedDashboardHtml.path === htmlPath && _cachedDashboardHtml.mtimeMs === st.mtimeMs && _cachedDashboardHtml.size === st.size && _cachedDashboardHtml.text !== null) {
    return _cachedDashboardHtml.text;
  }
  const text = fs.readFileSync(htmlPath, "utf8");
  _cachedDashboardHtml = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, text };
  return text;
}

function computeUsageSummary(members) {
  const workers = members.filter((m) => m.role !== "coordinator");
  let reportedWorkers = 0;
  let inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, reasoningOutputTokens = 0, totalTokens = 0;
  let allComplete = workers.length > 0;
  for (const w of workers) {
    const u = w.usage;
    const has = Boolean(w.usageReported || (u && (u.inputTokens > 0 || u.outputTokens > 0 || u.totalTokens > 0)));
    if (has) {
      reportedWorkers++;
      inputTokens += Number(u?.inputTokens || 0);
      cachedInputTokens += Number(u?.cachedInputTokens || 0);
      outputTokens += Number(u?.outputTokens || 0);
      reasoningOutputTokens += Number(u?.reasoningOutputTokens || 0);
      totalTokens += Number(u?.totalTokens || ((u?.inputTokens || 0) + (u?.outputTokens || 0)));
      if (!w.usageComplete) allComplete = false;
    } else {
      allComplete = false;
    }
  }
  const usageStatus = reportedWorkers === 0 ? "pending" : (reportedWorkers === workers.length && allComplete) ? "reported" : "partial";
  return {
    usageStatus,
    reportedWorkers,
    totalWorkers: workers.length,
    cumulativeUsage: reportedWorkers > 0
      ? { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens }
      : null,
  };
}

export function buildDashboardState(runtime, { swarmId, contextId, swarmLimit = 60 } = {}) {
  const quotaTier = getQuotaTierConfig(runtime.dataDir);
  const maxConcurrentConfig = getMaxConcurrentConfig(runtime.dataDir, quotaTier);
  const maxConcurrent = maxConcurrentConfig.maxConcurrent;
  const activeSwarmId = runtime.board.getActiveSwarmId();
  const sel = runtime.board.selectSwarm({ swarmId, contextId });
  const session = sel.session;
  const allSwarms = runtime.board.listSwarms();
  const limit = Number.isInteger(swarmLimit) && swarmLimit > 0 ? swarmLimit : 60;
  const includedIds = new Set([session?.swarmId, sel.contextSwarmId].filter(Boolean));
  const swarms = [];
  for (const s of allSwarms) {
    if (includedIds.has(s.swarmId) || swarms.length < limit) swarms.push(s);
  }
  const { fleet, alerts } = runtime.getGlobalFleet();

  const rawWt = session ? runtime.getWorktreeOverview(session.swarmId) : null;
  const worktreeOverview = rawWt ? {
    status: rawWt.status,
    baseCommit: rawWt.baseCommit ?? null,
    overlaps: (rawWt.overlaps || []).slice(0, 20).map((o) => ({ a: o.a, b: o.b, paths: (o.paths || []).slice(0, 12) })),
    manualReviewRequired: Array.isArray(rawWt.manualReviewRequired) ? rawWt.manualReviewRequired.slice(0, 20) : Boolean(rawWt.manualReviewRequired),
  } : null;

  let currentSwarm = null;
  if (session) {
    const members = Object.values(session.members).map(({ threadId: _t, threadPendingDelete: _p, ...m }) => ({
      ...m,
      channels: [...m.channels],
      queued: runtime.isWorkerQueued(session.swarmId, m.name),
      queueReason: m.queueReason || runtime.slots.queueReasonFor(`${session.swarmId}:${m.name}`),
    }));
    const usageMeta = computeUsageSummary(members);
    const totalBoardPosts = session.posts.length;
    const board = session.posts.slice(-200).map((p) => ({
      ...p, text: p.text.length > 2000 ? `${p.text.slice(0, 2000)}... [truncated]` : p.text,
    }));
    currentSwarm = {
      meta: session.meta,
      channels: runtime.board.listChannels(session.swarmId),
      members,
      board,
      totalBoardPosts,
      boardTruncated: totalBoardPosts > board.length,
      ...usageMeta,
      plan: runtime.board.loadPlan(session.swarmId),
      worktreeOverview,
      stallState: runtime.getStallState(session.swarmId),
    };
  }
  const slots = runtime.slots.stats();
  return {
    schemaVersion: 7,
    generatedAt: new Date().toISOString(),
    slots,
    maxConcurrent,
    maxConcurrentConfig,
    quotaTier,
    quotaTiers: listQuotaTiers(),
    harnesses: runtime.getHarnesses(),
    fleet,
    recentAlerts: alerts,
    activeSwarmId,
    selectedSwarmId: session?.swarmId ?? null,
    selectionSource: sel.selectionSource,
    selectionError: sel.selectionError,
    requestedSwarmId: sel.requestedSwarmId,
    contextId: sel.contextId,
    contextSwarmId: sel.contextSwarmId,
    totalSwarms: allSwarms.length,
    swarmsTruncated: allSwarms.length > swarms.length,
    swarms,
    currentSwarm,
    models: runtime.getCachedModels(),
  };
}

export function buildWorkerDetail(runtime, { swarmId, name, includeGit = true } = {}) {
  const session = runtime.board.resolveSwarm(swarmId), member = session.members[name];
  if (!member) throw new Error(`Member "@${name}" not found in swarm "${session.swarmId}".`);
  let git = null;
  if (includeGit !== false) {
    try { git = captureGitSnapshot(member.workspace || session.meta.cwd); } catch {}
  }
  const { threadId: _t, threadPendingDelete: _p, ...safe } = member;
  return {
    swarmId: session.swarmId,
    member: {
      ...safe,
      queued: runtime.isWorkerQueued(session.swarmId, name),
      queueReason: safe.queueReason || runtime.slots.queueReasonFor(`${session.swarmId}:${name}`),
    },
    liveText: runtime.getLiveText(session.swarmId, name),
    transcript: runtime.board.readTranscript(session.swarmId, name, 120),
    git,
  };
}

function formatCursorRow(m) {
  const state = m.retrying ? `retrying(${m.retryCount})` : m.queued ? `${m.state}(queued${m.queueReason ? `:${m.queueReason}` : ""})` : m.state;
  const parked = m.parked_on ? `${m.parked_on.mode}@#${m.parked_on.since}` : "-";
  const lastPost = m.last_post_seq ? `#${m.last_post_seq} (${(m.last_post_time || "").slice(11, 19)})` : "—";
  const ws = m.workspace?.mode === "worktree" ? ` ${m.autoWorktree ? "auto-wt" : "wt"}:${m.workspace.branch || "detached"}` : "";
  const harnessTag = m.role === "coordinator" ? "" : ` harness=${m.harness || "codex"}`;
  const pureTag = m.pure ? " pure" : "";
  const mdl = `${m.resolvedModel || m.model || "default"}${m.effort ? `/${m.effort}` : ""}`;
  const err = m.lastError ? ` !${m.lastError.code}` : "";
  const act = m.lastActivity ? ` | ${m.lastActivity.replace(/\n/g, " ").slice(0, 90)}` : "";
  return `- @${m.name} [${state}]${harnessTag} model=${mdl}${pureTag} ch=[${m.channels.join(",")}]${ws} parked=${parked} read=#${m.read_seq || 0} post=${lastPost}${err}${act}`;
}

const formatPosts = (posts) =>
  posts.map((p) => `#${p.seq} [${(p.ts || "").slice(11, 19)}] #${p.channel} @${p.agent}${p.autoPosted ? " (auto)" : ""}: ${p.text}`);

function formatSlotHeader({ quotaTier, maxConcurrentConfig, slots }) {
  const capLabel = maxConcurrentConfig?.source === "settings"
    ? `custom ${slots.max}`
    : maxConcurrentConfig?.source === "env"
      ? `env ${slots.max}`
      : `cap ${slots.max}`;
  return `Tier: ${quotaTier.id} (${capLabel}) | Slots: ${slots.active}/${slots.max}${slots.queued ? ` (+${slots.queued} queued)` : ""}`;
}

async function handleSwarmTool(runtime, args) {
  switch (args.action) {
    case "title": {
      const meta = runtime.setTitle({ ...args, quotaTier: args.quotaTier ?? args.tier });
      return `Swarm "${meta.title}" (${meta.swarmId})\ncwd: ${meta.cwd}\ndefaultHarness: ${meta.defaultHarness || "codex"}${meta.defaultPure ? "\ndefaultPure: true (zero-memory)" : ""}${meta.contextId ? `\ncontextId: ${meta.contextId}` : ""}`;
    }
    case "status": {
      const st = runtime.getStatus(args.swarmId, { contextId: args.contextId, listAll: Boolean(args.listAll) });
      const slotLine = formatSlotHeader(st);
      if (args.listAll) {
        if (!st.swarms.length) return `${slotLine}\nNo swarms recorded yet.`;
        return [slotLine, ...st.swarms.map((s) => `- ${s.swarmId} "${s.title}" cwd=${s.cwd} live=${s.liveCount} working=${s.workingCount} head=#${s.head}${s.defaultPure ? " [pure]" : ""}${s.doneAt ? " [done]" : ""}`)].join("\n");
      }
      const chLine = `Channels: ${st.channels.map((c) => `#${c.name}(${c.subscriberCount}${c.archived ? ",archived" : ""})`).join(" ")}`;
      const wt = st.worktreeOverview;
      const wtLine = wt ? `Worktrees: ${wt.status}${wt.overlaps.length ? ` (${wt.overlaps.length} overlap)` : ""}` : null;
      const hdr = `Swarm: "${st.meta.title}" (${st.swarmId}) | cwd=${st.meta.cwd} | head=#${st.head} | killed=${st.killedCount}${st.meta.defaultPure ? " [PURE]" : ""}${st.meta.doneAt ? " [DONE]" : ""}`;
      return [slotLine, hdr, chLine, ...(wtLine ? [wtLine] : []), ...st.members.map(formatCursorRow)].join("\n");
    }
    case "models": {
      const res = await runtime.listModels({ all: Boolean(args.all), harness: args.harness || null });
      const hSummary = res.harnesses
        ? Object.values(res.harnesses).map((h) => `${h.id}:${h.available ? "ready" : "missing"}`).join(", ")
        : "";
      const lines = [
        ...(hSummary ? [`Harnesses: ${hSummary}`] : []),
        `Default model (${res.harness || "codex"}): ${res.defaultModel || "(default)"}`,
      ];
      if (res.error) lines.push(`Note: ${res.error}`);
      if (res.rateLimits) lines.push(`Rate limits: ${JSON.stringify(res.rateLimits)}`);
      else if (res.quotaNote) lines.push(`Quota note: ${res.quotaNote}`);
      for (const m of res.models || []) {
        lines.push(`- ${m.slug}${m.isDefault ? " (default)" : ""}${m.isGroup ? " [group]" : ""}${m.reasoningLevels?.length ? ` effort=[${m.reasoningLevels.join(",")}]` : ""}`);
      }
      return lines.join("\n");
    }
    case "discover": {
      const res = await runtime.discoverEnvironment({ fresh: true });
      const lines = [
        `Local Harness Discovery (${res.readyHarnesses.length}/${res.harnesses.length} ready):`,
        ...res.harnesses.map((h) => (
          h.available
            ? `- ${h.id} (${h.label}): ready | defaultModel=${h.defaultModel || "(default)"} | defaultEffort=${h.defaultEffort} | sandbox=${h.sandboxModel}${h.error ? ` | note=${h.error}` : ""}`
            : `- ${h.id} (${h.label}): missing`
        )),
        `Personal rules: ${res.rules.path} (${
          res.rules.hasRoutingRules
            ? `configured, ${res.rules.ruleCount} rule(s)`
            : res.rules.hasPersonalRules
              ? `${res.rules.ruleCount} rule(s), no harness routing rule yet -> first-run onboarding recommended`
              : "not configured -> first-run onboarding recommended"
        })`,
      ];
      return { text: lines.join("\n"), structuredContent: res };
    }
    case "add": {
      const res = runtime.addWorkers(args.swarmId, "coordinator", args);
      const rows = res.members.map((m, i) => `- @${m.name} (#${res.briefSeqs[i]} in #${res.channel}) harness=${m.harness || "codex"} sandbox=${m.sandbox}${m.pure ? " pure" : ""}${m.workspace?.mode === "worktree" ? ` ${m.autoWorktree ? "auto-wt" : "wt"}=${m.workspace.branch}` : ""}${m.forkParent ? ` fork=${m.forkParent}` : ""}`);
      return [`Added ${res.members.length} worker(s) to swarm ${res.swarmId}:`, ...rows].join("\n");
    }
    case "model": {
      const res = runtime.switchModel(args.swarmId, "coordinator", args);
      return `Switched model for [${res.updated.join(", ")}] in ${res.swarmId} -> ${res.model || "default"}${res.effort ? ` (effort=${res.effort})` : ""}`;
    }
    case "interrupt": {
      const res = await runtime.interruptWorker(args.swarmId, "coordinator", args);
      return `Interrupted [${res.interrupted.join(", ") || "none"}] in ${res.swarmId}`;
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
      return {
        text: `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})${note}`,
        structuredContent: res,
      };
    }
    case "set_concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error(`Specify maxConcurrent (1-${MAX_CONCURRENT_LIMIT}) or reset=true.`);
      }
      const res = runtime.setConcurrency(args.reset ? null : args.maxConcurrent);
      const cfg = res.maxConcurrentConfig;
      const mode = cfg.source === "settings" ? `custom cap ${res.maxConcurrent}` : cfg.source === "env" ? `env cap ${res.maxConcurrent}` : `tier default ${res.maxConcurrent} (${res.quotaTier.id})`;
      return {
        text: `Global concurrency limit: ${mode}`,
        structuredContent: res,
      };
    }
    case "delete": {
      const res = await runtime.deleteSwarm(args.swarmId);
      return {
        text: `Deleted swarm ${res.deleted}${res.nextActiveSwarmId ? ` (active -> ${res.nextActiveSwarmId})` : " (no swarms remaining)"}`,
        structuredContent: res,
      };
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

const rulesOptionsFor = (runtime) => (runtime?.rulesFile ? { rulesFile: runtime.rulesFile } : {});

function formatCustomRulesResult(action, res) {
  if (action === "get") {
    const status = res.exists ? "active" : "not configured";
    const lines = [
      `Custom rules: ${res.path} (${status}, ${res.bytes}/${res.maxBytes} bytes${res.items.length ? `, ${res.items.length} rule(s)` : ""})`,
      ...res.items.map((it) => `  ${it.index}. [${it.section}] ${it.text}`),
    ];
    if (res.workerRules) lines.push(`Worker rules: ${res.workerRules.split("\n").length} line(s), ${Buffer.byteLength(res.workerRules, "utf8")}/${MAX_WORKER_RULES_BYTES} bytes`);
    if (!res.items.length && res.body) lines.push("--- body ---", res.body);
    return lines.join("\n");
  }
  if (action === "add") {
    return res.duplicate
      ? `Duplicate rule ignored (already present in ${res.path}).`
      : `Added rule to ${res.path} (${res.items.length} rule(s), ${res.bytes}/${res.maxBytes} bytes).`;
  }
  if (action === "set") {
    return res.deleted
      ? `Custom rules cleared (${res.path} removed).`
      : `Saved custom rules to ${res.path} (${res.bytes}/${res.maxBytes} bytes).`;
  }
  if (action === "remove") {
    return `Removed rule "${res.removed}" (${res.items.length} remaining; ${res.exists ? `${res.bytes}/${res.maxBytes} bytes` : "file deleted"}).`;
  }
  if (action === "reset") return `Custom rules reset (${res.path} removed).`;
  return JSON.stringify(res);
}

export async function executeTool(runtime, name, rawArgs = {}, { allowLongWait = false } = {}) {
  const merged = rawArgs?.options && typeof rawArgs.options === "object" ? { ...rawArgs.options, ...rawArgs } : { ...rawArgs };
  if (typeof merged.tasks === "string") merged.tasks = parseStringList(merged.tasks, true);
  if (typeof merged.channels === "string") merged.channels = parseStringList(merged.channels, false);
  if (typeof merged.workers === "string") merged.workers = parseStringList(merged.workers, false);
  const args = merged;

  if (["app_post_message", "app_worker_action", "app_delete_swarm"].includes(name) &&
      (typeof args.swarmId !== "string" || !args.swarmId.trim())) {
    throw new Error(`swarmId is required for ${name}.`);
  }

  switch (name) {
    case "codex_swarm":
    case "codex_worker_control":
    case "codex_swarm_ops":
    case "swarm": return handleSwarmTool(runtime, args);
    case "codex_worker_add": return handleSwarmTool(runtime, { ...args, action: "add" });
    case "codex_post_message":
    case "post_message": {
      const res = runtime.postMessage(args.swarmId, { agent: "coordinator", channel: args.channel, text: args.text, contextId: args.contextId });
      const notes = [
        res.woken.length && `woken=${res.woken.join(",")}`,
        res.steered.length && `steered=${res.steered.join(",")}`,
        res.queued.length && `queued=${res.queued.join(",")}`,
        res.skippedPure?.length && `skippedPure=${res.skippedPure.join(",")}`,
        res.circuitBroken?.length && `circuitBroken=${res.circuitBroken.join(",")}`,
      ].filter(Boolean).join(" ");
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
    case "codex_rules": {
      const rulesOpts = rulesOptionsFor(runtime);
      const action = args.action || "get";
      let res;
      if (action === "get") res = getCustomRules(rulesOpts);
      else if (action === "add") res = addCustomRule({ rule: args.rule, title: args.title, scope: args.scope || "coordinator" }, rulesOpts);
      else if (action === "set") res = setCustomRules({ content: args.content }, rulesOpts);
      else if (action === "remove") res = removeCustomRule({ index: args.index, match: args.match }, rulesOpts);
      else if (action === "reset") res = resetCustomRules(rulesOpts);
      else throw new Error(`Unsupported codex_rules action "${action}".`);
      return { text: formatCustomRulesResult(action, res), structuredContent: res };
    }
    case "codex_telemetry":
    case "swarm_telemetry": {
      const action = args.action || "summary";
      if (action === "backfill") {
        const res = backfillHistoricalTelemetry(runtime.dataDir);
        return { text: `Telemetry backfill complete: indexed ${res.indexed} turn(s) (skipped ${res.skippedExisting}).`, structuredContent: res };
      }
      if (action === "compact") {
        const res = compactHistoricalLogs(runtime.dataDir, { minBytes: args.minBytes ?? undefined, dryRun: Boolean(args.dryRun) });
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
        return {
          text: `${res.dryRun ? "[dry-run] " : ""}Scanned ${res.scanned} raw log files (skipped ${res.skippedActive} active): ${res.compressed} compacted, ${mb(res.rawBytes)} -> ${mb(res.compressedBytes)} (saved ${mb(res.savedBytes)}).`,
          structuredContent: res,
        };
      }
      const summary = summarizeTelemetry(runtime.dataDir, { days: args.days ?? 7, includeBackfill: args.includeBackfill !== false });
      return { text: args.format === "json" ? JSON.stringify(summary, null, 2) : formatTelemetrySummary(summary), structuredContent: summary };
    }
    case "codex_swarm_dashboard":
    case "swarm_dashboard": {
      const state = buildDashboardState(runtime, args), cur = state.currentSwarm;
      const lines = [formatSlotHeader(state)];
      if (cur) {
        const live = cur.members.filter((m) => !m.killed && m.role !== "coordinator");
        lines.push(`Active: "${cur.meta.title}" (${cur.meta.swarmId}) | head=#${cur.board.at(-1)?.seq || 0} | live=${live.length}`, ...live.map(formatCursorRow));
      } else if (state.selectionError === "SWARM_NOT_FOUND") {
        lines.push(`Swarm ${state.requestedSwarmId} not found.`);
      } else if (state.selectionSource === "context_unbound") {
        lines.push(`No swarm bound to context ${state.contextId}.`);
      } else {
        lines.push("No active Codex swarms yet.");
      }
      return { text: lines.join("\n"), structuredContent: state };
    }
    case "app_get_state": {
      const state = buildDashboardState(runtime, args);
      return { text: `State (${state.slots.active}/${state.slots.max} slots)`, structuredContent: state };
    }
    case "app_read_worker": {
      const detail = buildWorkerDetail(runtime, { swarmId: args.swarmId, name: args.name, includeGit: args.includeGit });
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
    case "app_set_concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error(`Specify maxConcurrent (1-${MAX_CONCURRENT_LIMIT}) or reset=true.`);
      }
      const res = runtime.setConcurrency(args.reset ? null : args.maxConcurrent);
      return { text: `Global concurrency cap: ${res.maxConcurrent}`, structuredContent: res };
    }
    case "app_delete_swarm": {
      const res = await runtime.deleteSwarm(args.swarmId);
      return { text: `Deleted swarm ${res.deleted}`, structuredContent: res };
    }
    case "app_get_rules": {
      const res = getCustomRules(rulesOptionsFor(runtime));
      return { text: `Custom rules (${res.exists ? `${res.bytes}/${res.maxBytes} bytes` : "not configured"})`, structuredContent: res };
    }
    case "app_save_rules": {
      const rulesOpts = rulesOptionsFor(runtime);
      const action = args.action || (args.rule !== undefined ? "add" : "set");
      let res;
      if (action === "reset") res = resetCustomRules(rulesOpts);
      else if (action === "add") res = addCustomRule({ rule: args.rule, title: args.title, scope: args.scope || "coordinator" }, rulesOpts);
      else if (action === "set" || action === "save") res = setCustomRules({ content: args.content }, rulesOpts);
      else throw new Error(`Unsupported app_save_rules action "${action}".`);
      return { text: formatCustomRulesResult(action === "save" ? "set" : action, res), structuredContent: res };
    }
    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

async function executeToolTracked(runtime, name, rawArgs = {}, opts = {}) {
  const start = Date.now();
  const skipLog = name === "codex_telemetry" || name === "swarm_telemetry";
  try {
    const raw = await executeTool(runtime, name, rawArgs, opts);
    if (!skipLog) {
      const text = typeof raw === "string" ? raw : (raw?.text || "");
      const sc = raw && typeof raw === "object" ? raw.structuredContent : null;
      recordOpTelemetry(runtime.dataDir, {
        tool: name,
        durationMs: Date.now() - start,
        ok: true,
        args: rawArgs,
        resultMeta: sc && typeof sc === "object" ? {
          swarmId: sc.selectedSwarmId ?? sc.swarmId,
          contextId: sc.contextId,
          selectionSource: sc.selectionSource,
          selectionError: sc.selectionError,
          maxConcurrent: sc.maxConcurrent,
          mergeCheckStatus: sc.status,
          overlapCount: Array.isArray(sc.overlaps) ? sc.overlaps.length : undefined,
        } : {},
        responseBytes: Buffer.byteLength(text, "utf8"),
      });
    }
    return raw;
  } catch (err) {
    if (!skipLog) {
      recordOpTelemetry(runtime.dataDir, {
        tool: name,
        durationMs: Date.now() - start,
        ok: false,
        errorCode: err?.code || "ERROR",
        args: rawArgs,
        responseBytes: 0,
      });
    }
    throw err;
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
        return send({ jsonrpc: "2.0", id, result: { resources: [{ uri: APP_URI, name: "Codex Swarm Dashboard", description: "Live Global Fleet, Session-Bound Overview, Agents Conversation Stream, and Channels/Board.", mimeType: APP_MIME_TYPE, _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "resources/read") {
        if (params?.uri !== APP_URI) return send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } });
        return send({ jsonrpc: "2.0", id, result: { contents: [{ uri: APP_URI, mimeType: APP_MIME_TYPE, text: loadDashboardHtml(), _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        try {
          const raw = await executeToolTracked(runtime, params?.name, params?.arguments || {});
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
    console.log(
      [
        `${SERVER_NAME} v${SERVER_VERSION} CLI`,
        "Usage:",
        "  node server/mcp-server.mjs [--data-dir <dir>] --cli <tool> [<json> | --stdin | --file <path>]",
        "  node server/mcp-server.mjs --cli set_tier pro200",
        "  node server/mcp-server.mjs --cli set_concurrency 32",
        "  node server/mcp-server.mjs --cli set_concurrency auto",
        "  node server/mcp-server.mjs --cli discover",
        "  node server/mcp-server.mjs --cli rules '{\"action\":\"get\"}'",
        "  node server/mcp-server.mjs --cli codex_rules '{\"action\":\"get\"}'",
        "  node server/mcp-server.mjs --cli telemetry '{\"days\":7}'",
        "  node server/mcp-server.mjs --cli compact_logs '{\"dryRun\":true}'",
        "  node server/mcp-server.mjs --cli backfill_telemetry",
      ].join("\n")
    );
    return;
  }
  const rest = argv.slice(1);
  let parsed = {};
  if (rest[0] === "--stdin") { const raw = fs.readFileSync(0, "utf8").trim(); parsed = raw ? JSON.parse(raw) : {}; }
  else if (rest[0] === "--file" && rest[1]) parsed = JSON.parse(fs.readFileSync(path.resolve(rest[1]), "utf8"));
  else if (cmd === "set_tier" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) parsed = { tier: rest[0] };
  else if (cmd === "set_concurrency" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) {
    const val = rest[0].trim().toLowerCase();
    parsed = ["auto", "tier", "default", "reset", "null"].includes(val) ? { reset: true } : { maxConcurrent: Number.parseInt(val, 10) };
  } else if (rest[0]) parsed = JSON.parse(rest.join(" "));

  const runtime = new SwarmRuntime(dataDir, { cliMode: true });
  try {
    let toolName = cmd;
    let toolArgs = parsed;
    if (cmd === "set_tier") { toolName = "codex_swarm"; toolArgs = { action: "set_tier", tier: parsed.tier }; }
    else if (cmd === "set_concurrency") { toolName = "codex_swarm"; toolArgs = { action: "set_concurrency", ...parsed }; }
    else if (cmd === "telemetry") { toolName = "codex_telemetry"; toolArgs = { action: "summary", ...parsed }; }
    else if (cmd === "compact_logs") { toolName = "codex_telemetry"; toolArgs = { action: "compact", ...parsed }; }
    else if (cmd === "backfill_telemetry") { toolName = "codex_telemetry"; toolArgs = { action: "backfill", ...parsed }; }
    else if (cmd === "discover") { toolName = "codex_swarm"; toolArgs = { action: "discover", ...parsed }; }
    else if (cmd === "rules") { toolName = "codex_rules"; toolArgs = { action: "get", ...parsed }; }
    const out = await executeToolTracked(runtime, toolName, toolArgs, { allowLongWait: true });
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
