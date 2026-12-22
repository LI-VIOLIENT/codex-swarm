import fs from "node:fs";
import path from "node:path";
import {
  AppServerClient,
  classifyTurnError,
  isRoutingGroupModel,
  listLocalModels,
  normalizeModelSelection,
  resolvePureMode,
  runPureExecTurn,
  toSandboxPolicy,
} from "./app-server.mjs";
import { BoardBridge } from "./board-bridge.mjs";
import { BoardStore, validateChannel, validateName } from "./board.mjs";
import { ClaudeDriver } from "./drivers/claude-driver.mjs";
import { DshDriver } from "./drivers/dsh-driver.mjs";
import { detectHarnesses, HARNESS_META, HARNESSES, normalizeHarness } from "./drivers/index.mjs";
import { PiRpcDriver } from "./drivers/pi-rpc-driver.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  MAX_CONCURRENT_LIMIT,
  setMaxConcurrent,
  setQuotaTier,
} from "./quota-tiers.mjs";
import { getCustomRules } from "./rules.mjs";
import { CrossProcessSlotPool } from "./slot-lock.mjs";
import { recordRuntimeTurnTelemetry } from "./telemetry.mjs";
import {
  createWorktree,
  getGitCheckoutIdentity,
  integrateWorktrees,
  isWriteSandbox,
  mergeCheck,
  removeWorktree,
  resolveCanonicalPath,
} from "./worktree.mjs";

const SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const RETRY_CAPS_MS = [3_000, 8_000, 18_000, 36_000, 72_000, 144_000];
const DEFAULT_EFFORT = "medium";
const HARNESS_DEFAULT_EFFORT = Object.freeze({ omp: "max" });
function defaultEffortForHarness(harness) { return HARNESS_DEFAULT_EFFORT[harness] || DEFAULT_EFFORT; }
const HARNESS_SANDBOX_MODEL = Object.freeze({
  codex: "native-os-sandbox",
  dsh: "native-os-sandbox",
  claude: "tool-allowlist",
  pi: "read-only-tools",
  omp: "read-only-tools",
});
const HARNESS_ROUTING_RULE_RE = /\b(?:codex|claude|pi|omp|dsh|deepseek|harness|routing|onboarding)\b|路由|冷启动|初始化|派活/i;
function hasHarnessRoutingRule(rules) {
  const raw = Array.isArray(rules?.items) && rules.items.length
    ? rules.items.map((it) => it.text).join("\n")
    : String(rules?.body || "").replace(/^#+\s.*$/gm, "");
  const cleaned = raw.replace(/\bcodex[\s-]swarm\b/gi, "");
  return HARNESS_ROUTING_RULE_RE.test(cleaned);
}
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => { if (timer) clearTimeout(timer); });
}
const STARTUP_RITUAL_RE = /\bRTK\.md\b|mem-search|claude-mem/i;
const INTERACTIVE_CMD_RE = /\bpython3?\b[^\n]*\s-i\b|for\s+\w+\s+in\s+sys\.stdin\b|\bstty\s+-echo\b/i;
const RESUME_RETRY_PROMPT =
  "[System Auto-Retry] Your previous Codex turn was interrupted by a transient upstream error. " +
  "Continue from current workspace state and finish your assignment without repeating completed work.";

const nowIso = () => new Date().toISOString();
const workerKey = (swarmId, name) => `${swarmId}:${name}`;
const defaultCh = (session, m) => m?.channels?.find((c) => c !== "main" && session?.channels?.[c] && !session.channels[c].archived) || "main";
const formatPosts = (posts) => posts.map((p) => `#${p.seq} [#${p.channel}] @${p.agent}: ${p.text}`).join("\n\n");
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const envInt = (name, fallback, min = 0, max = Infinity) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback;
};

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const fnTool = (name, description, properties, required) => ({
  type: "function", name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) },
});

export const WORKER_DYNAMIC_TOOLS = Object.freeze([
  fnTool("post_message", "Post to the shared board. Tag @peer or @coordinator to wake them; prefix completion posts with [done].", { text: S, channel: S }, ["text"]),
  fnTool("read_board", "Read board messages oldest-first, or set status=true for the live member cursor table.", {
    since: I(0), seqs: { type: "array", items: I(1) }, limit: I(1, 200), channel: S, status: B,
  }),
  fnTool("swarm", "Inspect status/models, manage channels, or add/model/kill your own helpers.", {
    action: { type: "string", enum: ["status", "models", "add", "model", "channel", "kill"] },
    name: S, brief: S, fork: S, harness: { type: "string", enum: [...HARNESSES] }, model: S, role: S, channel: S, topic: S, reason: S, all: B,
    n: I(1, MAX_CONCURRENT_LIMIT), tasks: { type: "array", items: S, minItems: 1, maxItems: MAX_CONCURRENT_LIMIT }, channels: { type: "array", items: S },
    workspace: { type: "string", enum: ["inherit", "worktree", "share"] },
    effort: { type: "string", enum: [...EFFORT_LEVELS] }, sandbox: { type: "string", enum: Object.keys(SANDBOX_RANK) },
    op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"] }, fromSeq: I(1),
  }, ["action"]),
]);

function retryDelayMs(attempt) {
  const base = envInt("CODEX_SWARM_RETRY_BASE_MS", -1, 0);
  if (base >= 0) return base * attempt;
  const cap = RETRY_CAPS_MS[Math.min(attempt - 1, RETRY_CAPS_MS.length - 1)];
  return 1_000 + Math.floor(Math.random() * Math.max(1, cap - 1_000));
}

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
    const t = setTimeout(done, ms);
    t.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function backendFor(harness, pure) {
  if (harness === "claude") return pure ? "claude-pure" : "claude-stream";
  if (harness === "pi") return pure ? "pi-pure" : "pi-rpc";
  if (harness === "omp") return pure ? "omp-pure" : "omp-rpc";
  if (harness === "dsh") return pure ? "dsh-pure" : "dsh-headless";
  return pure ? "exec" : "app-server";
}

function buildWorkerInstructions(session, m, opts = {}) {
  const adder = m.addedBy || "coordinator";
  const harness = m.harness || "codex";
  const hLabel = HARNESS_META[harness]?.label || "Codex";
  const ws = m.workspace?.mode === "worktree"
    ? `Isolated Git worktree${m.autoWorktree ? " (auto-isolated)" : ""}: ${m.workspace.actualCwd} (branch: ${m.workspace.branch || "detached"}, base: ${m.workspace.baseCommit.slice(0, 8)}).`
    : `Shared workspace: ${m.workspace?.actualCwd || session.meta.cwd} (edit ONLY files assigned to you).`;
  if (m.pure) {
    return `You are @${m.name}, a clean zero-memory ${hLabel} worker in swarm "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox}
${ws}
- Start immediately; skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Deliver a complete, evidence-backed final answer citing exact file paths, commands run, and results.`;
  }
  const toolHint = (harness === "claude" || harness === "dsh")
    ? "MCP tools: `mcp__swarm__post_message` (`post_message`), `mcp__swarm__read_board` (`read_board`), `mcp__swarm__swarm` (`swarm`)."
    : "Tools: `post_message`, `read_board`, `swarm` (status, models, channels, adding/killing/modelling your own helpers).";
  const roHint = m.sandbox === "read-only" && harness !== "codex" && harness !== "dsh"
    ? "\n- Read-only mode: Bash and file-editing tools are disabled; use your native file reading/search tools (Read/Glob/Grep) directly and do NOT call Bash."
    : "";
  const base = `You are @${m.name}, a ${hLabel} worker in Swarm "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox} | Channels: ${m.channels.map((c) => `#${c}`).join(", ")}
${ws}
${toolHint}${roHint}
- Start immediately; never post greetings and skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Tag ONLY the next peer (@peer) or @${adder} via \`post_message\`; prefix completion posts with \`[done]\`, then END your turn.
- Ending your turn parks you at zero cost until @mentioned again; never poll \`read_board\`. Cite posts by \`#seq\`.
- Helpers you add should report to @${m.name}; integrate their work and \`kill\` them before finishing.`;
  let workerRules = "";
  try {
    ({ workerRules } = getCustomRules({ rulesFile: opts.rulesFile }));
  } catch {}
  return workerRules ? `${base}\n\n## Custom Worker Rules (from AGENTS.local.md)\n${workerRules}` : base;
}

export class SwarmRuntime {
  constructor(dataDir, opts = {}) {
    this.dataDir = path.resolve(dataDir);
    this.cliMode = Boolean(opts.cliMode);
    this.rulesFile = opts.rulesFile ? path.resolve(opts.rulesFile) : null;
    this.board = new BoardStore(this.dataDir, { normalizeOnLoad: !this.cliMode });
    this.slots = new CrossProcessSlotPool(this.dataDir);
    this.appServer = opts.appServer || new AppServerClient({
      codexBin: opts.codexBin, codexHome: opts.codexHome, onToolCall: (p) => this._handleDynamicToolCall(p),
    });
    if (opts.appServer && !opts.appServer.onToolCall) this.appServer.onToolCall = (p) => this._handleDynamicToolCall(p);
    this.bridge = new BoardBridge({
      onToolCall: (req) => this._handleWorkerToolCall(req.swarmId, req.workerName, req.tool, req.arguments),
    });
    this.drivers = {
      claude: opts.claudeDriver || new ClaudeDriver({ claudeBin: opts.claudeBin }),
      pi: opts.piDriver || new PiRpcDriver("pi", { piBin: opts.piBin }),
      omp: opts.ompDriver || new PiRpcDriver("omp", { ompBin: opts.ompBin }),
      dsh: opts.dshDriver || new DshDriver({ dshBin: opts.dshBin }),
    };
    this.binOverrides = {
      codexBin: opts.codexBin || null,
      claudeBin: opts.claudeBin || null,
      piBin: opts.piBin || null,
      ompBin: opts.ompBin || null,
      dshBin: opts.dshBin || null,
    };
    Object.assign(this, {
      threadIndex: new Map(), workers: new Map(), coordWaiters: new Map(),
      stallState: new Map(), stallTimers: new Map(), closed: false, _cachedModels: null,
    });
    for (const s of this.board.sessions.values()) {
      for (const m of Object.values(s.members)) if (m.threadId) this.threadIndex.set(m.threadId, { swarmId: s.swarmId, name: m.name });
    }
    this._bindEvents();
  }

  _ws(swarmId, name) {
    const key = workerKey(swarmId, name);
    let ws = this.workers.get(key);
    if (!ws) this.workers.set(key, (ws = { active: null, wakeups: new Set(), initialPrompt: null, queuedAt: null, loop: null, abort: null, modelReset: false }));
    return ws;
  }
  _live(session) { return Object.values(session.members).filter((m) => m.role !== "coordinator" && !m.killed); }
  _activeFor(tid) { const r = this.threadIndex.get(tid); return r ? (this.workers.get(workerKey(r.swarmId, r.name))?.active || null) : null; }
  _memberOf(a) { return a ? this.board.sessions.get(a.swarmId)?.members[a.name] : null; }
  _normModel(model) { return normalizeModelSelection(model, { codexHome: this.appServer.codexHome }); }
  _localModels() { return listLocalModels({ codexHome: this.appServer.codexHome }); }

  _bindEvents() {
    this.board.on("post", ({ swarmId, post }) => {
      if (this.cliMode) return;
      if (post.kind !== "stall") this._ensureStallTimer(swarmId);
      if (post.kind !== "brief") this._routePost(swarmId, post);
    });
    const listeners = {
      "item/agentMessage/delta": (p) => {
        const a = this._activeFor(p?.threadId);
        if (!a) return;
        const now = nowIso();
        if (!a.firstProgressAt) a.firstProgressAt = now;
        const id = p.itemId || "_default", next = (a.deltas.get(id) || "") + (p.delta || "");
        a.deltas.set(id, next); a.lastItemId = id;
        const line = next.trim().split(/\r?\n/).at(-1)?.slice(0, 110);
        const m = this._memberOf(a);
        if (m) {
          if (line) m.lastActivity = line;
          m.lastProgressAt = now;
        }
      },
      "item/started": (p) => this._onItemEvent(this._activeFor(p?.threadId), "started", p?.item),
      "item/completed": (p) => this._onItemEvent(this._activeFor(p?.threadId), "completed", p?.item),
      "thread/tokenUsage/updated": (p) => {
        const ref = this.threadIndex.get(p?.threadId), t = p?.tokenUsage?.total;
        if (!ref || !t) return;
        const a = this._activeFor(p?.threadId);
        if (a) a.turnUsage = t;
        this.board.updateMember(ref.swarmId, ref.name, { usage: t, usageReported: true, usageComplete: true });
      },
      error: (p) => {
        const a = this._activeFor(p?.threadId);
        if (!a || !p?.willRetry) return;
        const msg = p?.error?.message || "Reconnecting...";
        if (this._memberOf(a)) this._memberOf(a).lastActivity = msg.slice(0, 110);
        this.board.appendTranscript(a.swarmId, a.name, { type: "retry", code: "internal_retry", message: msg });
      },
      "turn/completed": (p) => this._activeFor(p?.threadId)?.finish({ status: p?.turn?.status || "completed", error: p?.turn?.error || null }),
      exit: ({ reason }) => {
        const error = { message: `codex app-server disconnected (${reason})`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
        for (const ws of this.workers.values()) ws.active?.finish({ status: "failed", error });
      },
    };
    for (const [ev, fn] of Object.entries(listeners)) this.appServer.on(ev, fn);
  }

  setTitle({ swarmId, contextId = null, title, cwd, newSwarm = false, quotaTier, defaultHarness, defaultModel, defaultEffort, defaultPure, planPath }) {
    assert(typeof title === "string" && title.trim(), "title is required.");
    assert(!defaultEffort || EFFORT_LEVELS.has(defaultEffort), `Invalid defaultEffort "${defaultEffort}".`);
    assert(defaultPure === undefined || typeof defaultPure === "boolean", "defaultPure must be a boolean.");
    const normHarness = defaultHarness !== undefined ? normalizeHarness(defaultHarness) : undefined;
    const activeId = !swarmId && !newSwarm ? this.board.getActiveSwarmId(contextId) : null;
    const active = activeId ? this.board.sessions.get(activeId) : null;
    const existing = (!newSwarm && swarmId) ? this.board.sessions.get(swarmId) : active;
    const createNew = Boolean(newSwarm) || Boolean(active && cwd && path.resolve(cwd) !== path.resolve(active.meta.cwd));
    const effectiveDefaultHarness = normHarness ?? (createNew ? null : existing?.meta?.defaultHarness) ?? "codex";
    const harnessChanged = normHarness !== undefined && normHarness !== (existing?.meta?.defaultHarness ?? "codex");
    const nextDefaultEffort = defaultEffort !== undefined
      ? defaultEffort
      : (!existing || createNew || harnessChanged)
        ? defaultEffortForHarness(effectiveDefaultHarness)
        : undefined;
    const model = defaultModel !== undefined
      ? (effectiveDefaultHarness === "codex" ? this._normModel(defaultModel) : (defaultModel ? String(defaultModel).trim() : null))
      : undefined;
    return this.board.createOrRenameSwarm({
      swarmId, contextId, title, cwd, newSwarm: createNew, quotaTier,
      ...(normHarness !== undefined ? { defaultHarness: normHarness } : {}),
      defaultModel: model,
      ...(nextDefaultEffort !== undefined ? { defaultEffort: nextDefaultEffort } : {}),
      ...(defaultPure !== undefined ? { defaultPure } : {}),
      planPath,
    }).meta;
  }

  setTier(tier) {
    const quotaTier = setQuotaTier(this.dataDir, tier);
    const maxConcurrentConfig = getMaxConcurrentConfig(this.dataDir, quotaTier);
    this.slots.drain();
    return { quotaTier, maxConcurrent: maxConcurrentConfig.maxConcurrent, maxConcurrentConfig };
  }

  setConcurrency(raw) {
    const maxConcurrentConfig = setMaxConcurrent(this.dataDir, raw);
    const quotaTier = getQuotaTierConfig(this.dataDir);
    this.slots.drain();
    return { quotaTier, maxConcurrent: maxConcurrentConfig.maxConcurrent, maxConcurrentConfig };
  }

  getHarnesses({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._harnessesCache && now - this._harnessesCache.at < 30_000) {
      return this._harnessesCache.value;
    }
    const value = detectHarnesses(this.binOverrides);
    this._harnessesCache = { at: now, value };
    return value;
  }

  async listModels({ all = false, harness = null } = {}) {
    const harnesses = this.getHarnesses();
    if (harness) {
      const h = normalizeHarness(harness);
      if (h === "claude") return { ...this.drivers.claude.listModels({ all }), harnesses };
      if (h === "dsh") return { ...this.drivers.dsh.listModels({ all }), harnesses };
      if (h === "pi" || h === "omp") return { ...(await this.drivers[h].listModels({ all })), harnesses };
    }
    const res = await this.appServer.listModels({ all });
    if (!all && Array.isArray(res?.models) && res.models.length) this._cachedModels = res.models;
    return { harness: "codex", ...res, harnesses };
  }
  getCachedModels() { return this._cachedModels || this._localModels().models; }

  async discoverEnvironment({ fresh = true, timeoutMs = 4000 } = {}) {
    const detected = this.getHarnesses({ fresh });
    const entries = await Promise.all(
      HARNESSES.map(async (id) => {
        const meta = detected[id] || { id, label: HARNESS_META[id]?.label || id, available: false, bin: null };
        const base = {
          id,
          label: meta.label,
          available: Boolean(meta.available),
          bin: meta.bin || null,
          defaultEffort: defaultEffortForHarness(id),
          sandboxModel: HARNESS_SANDBOX_MODEL[id] || "unknown",
        };
        if (!base.available) return base;
        try {
          let listed;
          if (id === "codex") {
            try {
              listed = await withTimeout(this.appServer.listModels({ all: false }), timeoutMs, "codex listModels");
            } catch {
              listed = this._localModels();
            }
          } else if (id === "claude" || id === "dsh") {
            listed = this.drivers[id].listModels({ all: false });
          } else if (id === "pi" || id === "omp") {
            listed = await withTimeout(this.drivers[id].listModels({ all: false }), timeoutMs, `${id} listModels`);
          }
          return {
            ...base,
            defaultModel: listed?.defaultModel || null,
            modelCount: Array.isArray(listed?.models) ? listed.models.length : 0,
            ...(listed?.error ? { error: listed.error } : {}),
          };
        } catch (err) {
          return {
            ...base,
            defaultModel: null,
            modelCount: 0,
            error: err?.message || String(err),
          };
        }
      })
    );
    const rules = getCustomRules(this.rulesFile ? { rulesFile: this.rulesFile } : {});
    const rulesBody = String(rules.body || "").trim();
    const hasPersonalRules = Boolean(rules.exists && rulesBody);
    const hasRoutingRules = hasPersonalRules && hasHarnessRoutingRule(rules);
    const readyHarnesses = entries.filter((e) => e.available).map((e) => e.id);
    const missingHarnesses = entries.filter((e) => !e.available).map((e) => e.id);
    return {
      harnesses: entries,
      readyHarnesses,
      missingHarnesses,
      rules: {
        exists: Boolean(rules.exists),
        path: rules.path,
        ruleCount: Array.isArray(rules.items) ? rules.items.length : 0,
        hasPersonalRules,
        hasRoutingRules,
      },
      onboardingRecommended: !hasRoutingRules,
    };
  }

  getGlobalFleet() {
    const fleet = [];
    const alerts = [];
    for (const s of this.board.sessions.values()) {
      for (const m of this._live(s)) {
        const queued = this.isWorkerQueued(s.swarmId, m.name);
        if (m.state === "working" || m.retrying || queued) {
          fleet.push({
            swarmId: s.swarmId, swarmTitle: s.meta.title, name: m.name, state: m.state,
            harness: m.harness || "codex",
            model: m.model, resolvedModel: m.resolvedModel, effort: m.effort, sandbox: m.sandbox,
            pure: Boolean(m.pure), autoWorktree: Boolean(m.autoWorktree), workspace: m.workspace,
            turns: m.turns || 0, retrying: Boolean(m.retrying), retryCount: m.retryCount || 0,
            nextRetryAt: m.nextRetryAt || null, queued, queueReason: m.queueReason || this.slots.queueReasonFor(workerKey(s.swarmId, m.name)),
            lastActivity: m.lastActivity, lastProgressAt: m.lastProgressAt, lastError: m.lastError,
            usage: m.usage, usageReported: Boolean(m.usageReported),
          });
        }
        if (m.lastError) {
          alerts.push({
            swarmId: s.swarmId, swarmTitle: s.meta.title, name: m.name, kind: "error",
            message: m.lastError.message || m.lastError.code, timestamp: m.lastError.at || s.meta.updatedAt,
          });
        }
      }
    }
    alerts.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    return { fleet, alerts: alerts.slice(0, 30) };
  }

  getStatus(swarmId, { contextId = null, listAll = false } = {}) {
    const quotaTier = getQuotaTierConfig(this.dataDir);
    const maxConcurrentConfig = getMaxConcurrentConfig(this.dataDir, quotaTier);
    const slots = this.slots.stats();
    if (listAll) return { quotaTier, maxConcurrentConfig, slots, swarms: this.board.listSwarms() };
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const table = this.board.getStatusTable(session.swarmId);
    return {
      swarmId: session.swarmId, meta: session.meta, quotaTier, maxConcurrentConfig, slots,
      head: table.head, killedCount: table.killedCount, channels: table.channels,
      members: table.members.map((m) => ({
        ...m,
        queued: this.isWorkerQueued(session.swarmId, m.name),
        queueReason: m.queueReason || this.slots.queueReasonFor(workerKey(session.swarmId, m.name)),
      })),
      worktreeOverview: this.getWorktreeOverview(session.swarmId),
      stall: this.getStallState(session.swarmId),
    };
  }

  channelOp(swarmId, caller, { op, channel, topic, fromSeq, name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (op === "list") return { swarmId: session.swarmId, channels: this.board.listChannels(session.swarmId) };
    if (op === "create") {
      assert(channel && channel !== "main", "Provide a non-main channel name.");
      return this.board.createChannel(session.swarmId, { channel, topic, fromSeq, creator: caller });
    }
    if (op === "archive") {
      const ch = session.channels[channel];
      assert(!ch || caller === "coordinator" || ch.creator === caller, `Permission denied: cannot archive #${channel}.`);
      return this.board.archiveChannel(session.swarmId, { channel });
    }
    assert(op === "subscribe" || op === "unsubscribe", `Unsupported channel op "${op}".`);
    const target = name || caller;
    this._assertCanManageMember(session, caller, target, { allowSelf: true });
    return this.board[op === "subscribe" ? "subscribeChannel" : "unsubscribeChannel"](session.swarmId, { channel, name: target });
  }

  _hasActiveWriterConflict(canonicalRoot, { excludeSwarmId = null } = {}) {
    if (this.slots.findActiveWriterConflict(canonicalRoot)) return true;
    for (const s of this.board.sessions.values()) {
      for (const m of this._live(s)) {
        if (!isWriteSandbox(m.sandbox)) continue;
        const active = m.state === "working" || m.retrying || this.isWorkerQueued(s.swarmId, m.name);
        if (!active) continue;
        if (m.workspace?.mode === "worktree") continue;
        const mCwd = m.workspace?.actualCwd || s.meta.cwd;
        if (!mCwd) continue;
        const id = getGitCheckoutIdentity(mCwd);
        const mRoot = id.topLevel || id.canonicalPath;
        if (mRoot === canonicalRoot) return true;
      }
    }
    return false;
  }

  addWorkers(swarmId, caller, args = {}) {
    const {
      name, brief, n, tasks, fork, channels, workspace = "inherit", cwd, harness, model, effort, sandbox, role,
      pure: explicitPure, allowSharedCheckout = false, contextId = null, profile = null,
    } = args;
    assert(typeof brief === "string" && brief.trim(), "brief is required.");
    assert(!(n !== undefined && tasks !== undefined), "Specify either n or tasks, not both.");
    assert(n === undefined || (Number.isInteger(n) && n >= 1 && n <= MAX_CONCURRENT_LIMIT), `n must be 1..${MAX_CONCURRENT_LIMIT}.`);
    assert(
      tasks === undefined || (Array.isArray(tasks) && tasks.length >= 1 && tasks.length <= MAX_CONCURRENT_LIMIT && tasks.every((t) => typeof t === "string" && t.trim())),
      `tasks must be 1..${MAX_CONCURRENT_LIMIT} non-empty strings.`
    );
    assert(!effort || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    assert(explicitPure === undefined || explicitPure === null || typeof explicitPure === "boolean", "pure must be a boolean.");
    assert(typeof allowSharedCheckout === "boolean", "allowSharedCheckout must be a boolean.");

    // Validate harness + pure + model/profile before auto-creating a swarm.
    const existingSwarmId = swarmId ?? this.board.getActiveSwarmId(contextId);
    const existingSession = existingSwarmId ? this.board.sessions.get(existingSwarmId) : null;
    const preCaller = existingSession?.members?.[caller];
    const preHarness = normalizeHarness(harness ?? (caller !== "coordinator" ? preCaller?.harness : null) ?? existingSession?.meta?.defaultHarness ?? "codex");
    const prePure = resolvePureMode({ explicit: explicitPure, swarm: existingSession?.meta });
    if (prePure) {
      assert(!profile, "Cannot combine pure=true (--ignore-user-config) with profile (-p).");
      assert(!fork, "Cannot fork into a pure=true zero-memory worker.");
      if (preHarness === "codex" && model) {
        const norm = this._normModel(model);
        assert(
          !isRoutingGroupModel(norm),
          `Routing group model "${norm}" cannot be used with pure=true (--ignore-user-config disables $CODEX_HOME/config.toml). Omit model to use the default direct model or pass a direct model slug.`
        );
      }
    }

    const hasSwarm = Boolean(existingSession || (swarmId !== undefined && swarmId !== null));
    assert(hasSwarm || caller === "coordinator", "No active swarm exists.");
    const session = hasSwarm
      ? this.board.resolveSwarm(swarmId, { contextId })
      : this.board.createOrRenameSwarm({ title: `Swarm (${name})`, cwd: cwd || process.cwd(), contextId });

    const pure = resolvePureMode({ explicit: explicitPure, swarm: session.meta });
    if (pure) {
      assert(!profile, "Cannot combine pure=true (--ignore-user-config) with profile (-p).");
      assert(!fork, "Cannot fork into a pure=true zero-memory worker.");
    }

    const callerMember = session.members[caller];
    const effectiveHarness = normalizeHarness(harness ?? (caller !== "coordinator" ? callerMember?.harness : null) ?? session.meta.defaultHarness ?? "codex");
    let wsMode = workspace === "share" ? "worktree" : workspace;
    assert(caller === "coordinator" || cwd === undefined, "Permission denied: workers cannot override cwd.");
    assert(wsMode === "inherit" || wsMode === "worktree", `Invalid workspace "${workspace}".`);
    const effectiveSandbox = sandbox || (wsMode === "worktree" ? "workspace-write" : "read-only");
    assert(Object.hasOwn(SANDBOX_RANK, effectiveSandbox), `Invalid sandbox "${effectiveSandbox}".`);
    assert(caller === "coordinator" || !callerMember || SANDBOX_RANK[effectiveSandbox] <= SANDBOX_RANK[callerMember.sandbox],
      `Permission denied: @${caller} (${callerMember?.sandbox}) cannot spawn "${effectiveSandbox}" helper.`);

    const forkSource = fork ? session.members[fork] : null;
    if (fork) {
      assert(fork !== "coordinator", "Cannot fork coordinator (only worker sessions can be forked). Reference #seq posts instead.");
      assert(effectiveHarness !== "dsh", 'Harness "dsh" does not support session fork; add a fresh worker and reference #seq posts instead.');
      assert(forkSource && !forkSource.killed && forkSource.threadId, `Fork source "@${fork}" must be a live worker with an active session.`);
      assert((forkSource.harness || "codex") === effectiveHarness, `Cannot fork ${forkSource.harness || "codex"} worker "@${fork}" into harness "${effectiveHarness}".`);
      assert(!forkSource.pure, `Cannot fork pure zero-memory worker "@${fork}" (--ephemeral has no persistent rollout).`);
      assert(forkSource.state !== "working", `Cannot fork "@${fork}" while it is working.`);
    }
    const inherited = caller !== "coordinator" && callerMember
      ? callerMember.channels.filter((c) => c !== "main" && session.channels[c] && !session.channels[c].archived)
      : [];
    const extraCh = (channels ?? inherited).filter((c) => c !== "main");
    for (const ch of extraCh) { validateChannel(ch); assert(session.channels[ch] && !session.channels[ch].archived, `Channel "#${ch}" does not exist or is archived.`); }
    const postChannel = extraCh[0] || "main";
    const specs = tasks ? tasks.map((t, i) => ({ name: `${name}-${i + 1}`, group: name, brief: `${brief}\n\nAssigned slice: ${t}` }))
      : n && n > 1 ? Array.from({ length: n }, (_, i) => ({ name: `${name}-${i + 1}`, group: name, brief })) : [{ name, group: null, brief }];
    for (const s of specs) { validateName(s.name); assert(!session.members[s.name], `Member "@${s.name}" already exists (killed names cannot be reused).`); }

    const baseCwd = path.resolve(cwd || (caller !== "coordinator" ? callerMember?.workspace?.actualCwd : null) || session.meta.cwd);
    assert(fs.existsSync(baseCwd), `Working directory does not exist: ${baseCwd}`);

    // Model resolution (only apply Codex aliases/routing-group checks to Codex workers; avoid leaking Codex defaultModel onto other harnesses).
    const sameAsSwarmDefaultHarness = effectiveHarness === (session.meta.defaultHarness || "codex");
    let resolvedModel = model !== undefined
      ? (effectiveHarness === "codex" ? this._normModel(model) : (model ? String(model).trim() : null))
      : (sameAsSwarmDefaultHarness ? (session.meta.defaultModel || null) : null);
    if (pure && effectiveHarness === "codex") {
      if (model && isRoutingGroupModel(resolvedModel)) {
        throw new Error(`Routing group model "${resolvedModel}" cannot be used with pure=true (--ignore-user-config disables $CODEX_HOME/config.toml).`);
      }
      if (!model && isRoutingGroupModel(resolvedModel)) {
        resolvedModel = null;
      }
    }
    const resolvedEffort = effort ?? (sameAsSwarmDefaultHarness ? session.meta.defaultEffort : null) ?? defaultEffortForHarness(effectiveHarness);

    // Automatic write isolation (Git concurrent writers -> auto managed worktree; non-Git -> automatic serialization).
    let autoWorktree = false;
    let serializeDir = null;
    const checkoutId = getGitCheckoutIdentity(baseCwd);
    const checkoutRoot = checkoutId.topLevel || checkoutId.canonicalPath;
    if (isWriteSandbox(effectiveSandbox) && !allowSharedCheckout && wsMode !== "worktree") {
      const concurrentConflict = specs.length >= 2 || this._hasActiveWriterConflict(checkoutRoot);
      if (concurrentConflict) {
        if (checkoutId.isGit && checkoutId.hasHead) {
          wsMode = "worktree";
          autoWorktree = true;
        } else {
          serializeDir = resolveCanonicalPath(baseCwd);
        }
      } else if (!checkoutId.isGit || !checkoutId.hasHead) {
        // Always register non-Git writers on their canonical dir so a subsequent writer serializes behind it.
        serializeDir = resolveCanonicalPath(baseCwd);
      }
    }

    const workspaces = [];
    try {
      for (const s of specs) {
        workspaces.push(
          wsMode === "worktree"
            ? createWorktree({ dataDir: this.dataDir, swarmId: session.swarmId, name: s.name, baseCwd })
            : { mode: "inherit", actualCwd: baseCwd, ...(serializeDir ? { serializeDir } : {}) }
        );
      }
    } catch (err) {
      for (const ws of workspaces) if (ws.mode === "worktree") try { removeWorktree(ws); } catch {}
      throw err;
    }

    if (autoWorktree) {
      this.board.appendPost(session.swarmId, {
        agent: "coordinator", channel: postChannel, kind: "system",
        text: `Concurrent writers detected in ${checkoutRoot}. Automatically isolated ${specs.map((s) => `@${s.name}`).join(", ")} in managed Git worktree(s).`,
      });
    }
    const briefPosts = specs.map((s) => this.board.appendPost(session.swarmId, { agent: caller, channel: postChannel, text: `@${s.name} ${s.brief}`, kind: "brief" }));
    const batchHead = briefPosts.at(-1).seq;
    const created = specs.map((s, i) => {
      const rec = this.board.addMemberRecord(session.swarmId, {
        name: s.name, label: role || null, group: s.group, harness: effectiveHarness, addedBy: caller, forkParent: forkSource?.name || null,
        model: resolvedModel, effort: resolvedEffort, sandbox: effectiveSandbox,
        pure, backend: backendFor(effectiveHarness, pure), autoWorktree, allowSharedCheckout,
        channels: ["main", ...extraCh], workspace: workspaces[i], read_seq: batchHead,
      });
      const ws = this._ws(session.swarmId, rec.name);
      ws.initialPrompt = `Your assignment (board #${briefPosts[i].seq} in #${postChannel}):\n\n${s.brief}`;
      ws.queuedAt = nowIso();
      this._scheduleWorker(session.swarmId, rec.name);
      return rec;
    });
    this._ensureStallTimer(session.swarmId);
    return { swarmId: session.swarmId, channel: postChannel, autoWorktree, members: created, briefSeqs: briefPosts.map((p) => p.seq) };
  }

  switchModel(swarmId, caller, { name, model, effort, reason, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(effort == null || effort === "" || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    const targetName = name || (caller !== "coordinator" ? caller : null);
    assert(targetName, "name is required for action='model'.");
    const targets = this._resolveTargets(session, caller, targetName, { allowSelf: true });
    for (const m of targets) {
      assert(!m.pure, `Worker @${m.name} is pure zero-memory (--ephemeral) and cannot hot-swap/resume. Add a new worker instead.`);
      assert((m.state !== "working" && !m.retrying) || m.name === caller, `Cannot switch model of @${m.name} while it is ${m.retrying ? "retrying" : "working"}.`);
    }
    const hasModel = model !== undefined;
    let lastNormalized;
    for (const m of targets) {
      const h = m.harness || "codex";
      const normalized = hasModel ? (model ? (h === "codex" ? this._normModel(model) : String(model).trim()) : null) : undefined;
      lastNormalized = normalized;
      const hadError = Boolean(m.lastError), ws = this._ws(session.swarmId, m.name);
      const patch = { lastError: null, ...(hasModel ? { model: normalized } : {}), ...(effort !== undefined ? { effort: effort || null } : {}) };
      this.board.updateMember(session.swarmId, m.name, patch);
      ws.modelReset = true;
      if (m.name !== caller && (hadError || ws.wakeups.size > 0)) {
        const nextM = hasModel ? normalized : m.model;
        const nextE = effort !== undefined ? (effort || null) : m.effort;
        ws.initialPrompt = `[System] Model config updated (${nextM || "default"}${nextE ? `/${nextE}` : ""})${reason ? ` (${reason})` : ""}. Resume your unfinished work from where you left off.`;
        ws.queuedAt = nowIso();
        this._scheduleWorker(session.swarmId, m.name);
      }
    }
    return { swarmId: session.swarmId, updated: targets.map((m) => m.name), model: hasModel ? lastNormalized : undefined, effort: effort !== undefined ? (effort || null) : undefined };
  }

  async _interruptActive(swarmId, m) {
    const key = workerKey(swarmId, m.name);
    const ws = this.workers.get(key);
    ws?.abort?.abort();
    const active = ws?.active;
    if (!active) return false;
    const h = m.harness || "codex";
    if (h === "codex") {
      if (!m.pure && active.turnId && m.threadId) await this.appServer.interruptTurn({ threadId: m.threadId, turnId: active.turnId }).catch(() => {});
      else active.finish({ status: "interrupted", error: null });
    } else if (this.drivers[h]) {
      await Promise.resolve(this.drivers[h].interrupt(key)).catch(() => {});
    } else {
      active.finish({ status: "interrupted", error: null });
    }
    return true;
  }

  async interruptWorker(swarmId, caller, { name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId }), interrupted = [];
    for (const m of this._resolveTargets(session, caller, name, { allowSelf: false })) if (await this._interruptActive(session.swarmId, m)) interrupted.push(m.name);
    return { swarmId: session.swarmId, interrupted };
  }

  async killWorkers(swarmId, caller, { name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(name, "name is required for action='kill'.");
    const targets = this._resolveTargets(session, caller, name, { allowSelf: false }), killed = [], orphans = new Set();
    for (const m of targets) {
      const key = workerKey(session.swarmId, m.name), ws = this.workers.get(key);
      this.board.updateMember(session.swarmId, m.name, { killed: true, state: "killed", killedAt: nowIso(), retrying: false, nextRetryAt: null, queueReason: null });
      if (ws) { ws.wakeups.clear(); ws.initialPrompt = null; ws.modelReset = false; }
      await this._interruptActive(session.swarmId, m);
      ws?.active?.finish({ status: "interrupted", error: null });
      this.bridge.revokeWorker(session.swarmId, m.name);
      const h = m.harness || "codex";
      if (h !== "codex" && this.drivers[h]) {
        try { this.drivers[h].cleanupWorker(key, { sessionDir: session.dir, workerName: m.name }); } catch {}
      }
      this.slots.release(key);
      if (m.workspace?.mode === "worktree") try { removeWorktree(m.workspace); } catch {}
      await this._tryDeleteThreadTree(session.swarmId, m);
      killed.push(m.name);
      for (const o of Object.values(session.members)) if (!o.killed && o.addedBy === m.name) orphans.add(o.name);
    }
    for (const k of killed) orphans.delete(k);
    return { swarmId: session.swarmId, killed, orphanedHelpers: [...orphans] };
  }

  async deleteSwarm(swarmId) {
    const session = this.board.resolveSwarm(swarmId);
    const id = session.swarmId;
    const timer = this.stallTimers.get(id);
    if (timer) clearInterval(timer);
    this.stallTimers.delete(id);
    this.stallState.delete(id);
    const liveWorkers = Object.values(session.members).filter((m) => m.role !== "coordinator" && !m.killed);
    if (liveWorkers.length) await this.killWorkers(id, "coordinator", { name: "all" });
    for (const key of [...this.workers.keys()]) if (key.startsWith(`${id}:`)) this.workers.delete(key);
    for (const [tid, ref] of [...this.threadIndex.entries()]) if (ref.swarmId === id) this.threadIndex.delete(tid);
    this.bridge.revokeSwarm(id);
    try { fs.rmSync(path.join(this.dataDir, "worktrees", id), { recursive: true, force: true }); } catch {}
    return this.board.deleteSwarm(id);
  }

  async _tryDeleteThreadTree(swarmId, member) {
    const session = this.board.sessions.get(swarmId);
    if (!session || !member?.threadId) return;
    if (member.pure) {
      this.threadIndex.delete(member.threadId);
      this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
      return;
    }
    if (Object.values(session.members).some((c) => c.forkParent === member.name && (!c.killed || Boolean(c.threadId)))) {
      return void this.board.updateMember(swarmId, member.name, { threadPendingDelete: true });
    }
    const tid = member.threadId;
    if ((member.harness || "codex") === "codex" && (this.appServer.ready || this.appServer.loadedThreads.has(tid))) {
      await this.appServer.deleteThread(tid).catch(() => {});
    }
    this.threadIndex.delete(tid);
    this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
    const parent = member.forkParent ? session.members[member.forkParent] : null;
    if (parent?.threadPendingDelete && parent.threadId) await this._tryDeleteThreadTree(swarmId, parent);
  }

  postMessage(swarmId, { agent = "coordinator", channel, text, kind = "post", autoPosted = false, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const targetCh = channel || (agent !== "coordinator" ? defaultCh(session, session.members[agent]) : "main");
    const routing = { woken: [], steered: [], queued: [], skippedPure: [], circuitBroken: [] };
    this._lastRouting = routing;
    try {
      const post = this.board.appendPost(session.swarmId, { agent, channel: targetCh, text, kind, autoPosted });
      return { swarmId: session.swarmId, post, ...routing };
    } finally { this._lastRouting = null; }
  }

  readBoard(swarmId, opts = {}) {
    const id = this.board.resolveSwarm(swarmId, { contextId: opts.contextId }).swarmId;
    return opts.status ? this.board.getStatusTable(id) : this.board.readPosts(id, opts);
  }

  waitForBoard(swarmId, { since, mentions_only = true, timeoutSec = 120, maxTimeoutSec = 145, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (this.cliMode) this.board.syncSwarmFromDisk?.(session.swarmId);
    assert(Number.isInteger(since) && since >= 0, "since must be a non-negative integer.");
    const waitMs = Math.max(1, Math.min(Number(timeoutSec) || 120, Math.max(1, Number(maxTimeoutSec) || 145))) * 1000;
    const wakesCoord = (p) => this.board.doesPostWakeMember(session, "coordinator", p, { mentionsOnly: mentions_only });
    const reply = (timedOut, messages) => {
      const coord = session.members.coordinator;
      if (!this.cliMode && messages.length && messages.at(-1).seq > (coord.read_seq || 0)) this.board.updateMember(session.swarmId, "coordinator", { read_seq: messages.at(-1).seq });
      return { swarmId: session.swarmId, timedOut, head: session.head, messages, status: this.board.getStatusTable(session.swarmId) };
    };
    const matching = () => session.posts.filter((p) => p.seq > since && wakesCoord(p));
    const existing = matching();
    if (existing.length) return Promise.resolve(reply(false, existing));
    if (!this.cliMode) {
      this.board.updateMember(session.swarmId, "coordinator", { state: "waiting", parked_on: { mode: mentions_only ? "mentions" : "anything", since } });
      this._ensureStallTimer(session.swarmId);
    }
    return new Promise((resolve) => {
      const waiters = this.coordWaiters.get(session.swarmId) || new Set();
      this.coordWaiters.set(session.swarmId, waiters);
      let settled = false, watcher = null;
      const done = (timedOut, msgs) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.board.off("post", onPost); waiters.delete(cancel);
        try { watcher?.close(); } catch {}
        resolve(reply(timedOut, msgs));
      };
      const cancel = () => done(true, []);
      const onPost = ({ swarmId: sid, post }) => { if (sid === session.swarmId && post.seq > since && wakesCoord(post)) done(false, matching()); };
      const timer = setTimeout(cancel, waitMs);
      waiters.add(cancel);
      this.board.on("post", onPost);
      if (this.cliMode) {
        try {
          watcher = fs.watch(session.dir, () => { try { this.board.syncSwarmFromDisk?.(session.swarmId); } catch {} });
          watcher.on("error", () => {});
        } catch {}
        try { this.board.syncSwarmFromDisk?.(session.swarmId); } catch {}
      }
    });
  }

  _routePost(swarmId, post) {
    const session = this.board.sessions.get(swarmId);
    if (!session) return;
    const isCoordPost = post.agent === "coordinator";
    const isPeerPost = !isCoordPost && post.agent !== "monitor";
    const maxPeerWakes = envInt("CODEX_SWARM_MAX_PEER_WAKES", 6, 1, 50);

    for (const w of this._live(session)) {
      if (!this.board.doesPostWakeMember(session, w, post, { mentionsOnly: w.parked_on?.mode !== "anything" })) continue;
      // Pure ephemeral workers are strictly one-shot zero-memory sessions and never resume from board mentions.
      if (w.pure && (w.turns || 0) >= 1) {
        this._lastRouting?.skippedPure.push(w.name);
        continue;
      }
      if (isCoordPost && w.peerWakeStreak) {
        this.board.updateMember(swarmId, w.name, { peerWakeStreak: 0 });
      } else if (isPeerPost) {
        const nextStreak = (w.peerWakeStreak || 0) + 1;
        if (nextStreak > maxPeerWakes) {
          this._lastRouting?.circuitBroken.push(w.name);
          this.board.appendPost(swarmId, {
            agent: "monitor", channel: defaultCh(session, w), kind: "stall",
            text: `@coordinator [stall] peer ping-pong circuit breaker tripped for @${w.name} (${maxPeerWakes} consecutive peer wakeups without coordinator input, triggered by #${post.seq} from @${post.agent}). Intervene or send a coordinator post to reset.`,
          });
          continue;
        }
        this.board.updateMember(swarmId, w.name, { peerWakeStreak: nextStreak });
      }
      const ws = this._ws(swarmId, w.name);
      const enqueue = () => {
        ws.wakeups.add(post.seq);
        if (!ws.queuedAt) ws.queuedAt = nowIso();
        this._scheduleWorker(swarmId, w.name);
      };
      const h = w.harness || "codex";
      const steerText = `[Board update]\n${formatPosts([post])}`;
      if (!w.pure && w.state === "working" && !w.retrying && !ws.modelReset && (h !== "codex" || ws.active?.turnId)) {
        this._lastRouting?.steered.push(w.name);
        const markRead = () => { if (post.seq > (w.read_seq || 0)) this.board.updateMember(swarmId, w.name, { read_seq: post.seq }); };
        if (h === "codex") {
          void this.appServer.steerTurn({ threadId: w.threadId, expectedTurnId: ws.active.turnId, text: steerText }).then(markRead, enqueue);
        } else if (this.drivers[h]) {
          void Promise.resolve(this.drivers[h].steer(workerKey(swarmId, w.name), steerText)).then(
            (ok) => (ok ? markRead() : enqueue()),
            enqueue
          );
        } else {
          enqueue();
        }
      } else {
        const stats = this.slots.stats();
        const wasBusy = stats.active >= stats.max || Boolean(ws.loop);
        enqueue();
        (wasBusy ? this._lastRouting?.queued : this._lastRouting?.woken)?.push(w.name);
      }
    }
  }

  isWorkerQueued(swarmId, name) {
    const m = this.board.sessions.get(swarmId)?.members[name], ws = this.workers.get(workerKey(swarmId, name));
    return Boolean(m && !m.killed && m.state !== "working" && ws && (ws.wakeups.size > 0 || ws.initialPrompt));
  }
  getLiveText(swarmId, name) {
    const a = this.workers.get(workerKey(swarmId, name))?.active;
    return a?.lastItemId ? (a.deltas.get(a.lastItemId) || "") : "";
  }

  _scheduleWorker(swarmId, name) {
    const ws = this._ws(swarmId, name);
    if (this.closed || ws.loop) return;
    ws.loop = (async () => {
      while (!this.closed) {
        const session = this.board.sessions.get(swarmId), m = session?.members[name];
        if (!m || m.killed || (!ws.initialPrompt && !ws.wakeups.size)) return;
        const intro = ws.initialPrompt; ws.initialPrompt = null;
        const queuedAt = ws.queuedAt; ws.queuedAt = null;
        const triggers = new Set(ws.wakeups); ws.wakeups.clear();
        const prevRead = m.read_seq || 0;
        const posts = triggers.size
          ? session.posts.filter((p) => p.agent !== name && ((p.seq > prevRead && this.board.isPostVisibleTo(session, name, p)) || triggers.has(p.seq)))
          : [];
        if (posts.length && posts.at(-1).seq > prevRead) this.board.updateMember(swarmId, name, { read_seq: posts.at(-1).seq });
        const prompt = [intro, posts.length ? `New board message(s) for @${name}:\n\n${formatPosts(posts)}` : ""].filter(Boolean).join("\n\n");
        if (!prompt) continue;
        await this._executeTurnWithRetry(swarmId, name, ws, prompt, { queuedAt });
      }
    })().finally(() => { ws.loop = null; if (!this.closed && this.isWorkerQueued(swarmId, name)) this._scheduleWorker(swarmId, name); });
  }

  async _executeTurnWithRetry(swarmId, name, ws, initialPrompt, { queuedAt = null } = {}) {
    const key = workerKey(swarmId, name), maxRetries = envInt("CODEX_SWARM_MAX_RETRIES", 3, 0, 6);
    const idlePatch = { state: "waiting", retrying: false, nextRetryAt: null, queueReason: null };
    const turnStartedAt = nowIso();
    let hadProgress = false;
    let firstProgressAt = null;
    let commandCount = 0;
    let startupRitualCount = 0;
    let interactiveHangSuspected = false;

    for (let attempt = 0, prompt = initialPrompt; ; attempt++) {
      const session = this.board.sessions.get(swarmId), m = session?.members[name];
      if (!m || m.killed || this.closed) return;
      ws.abort = new AbortController();
      const cwd = m.workspace?.actualCwd || session.meta.cwd;
      const checkoutId = getGitCheckoutIdentity(cwd);
      const slotMeta = {
        swarmId, name,
        isWriter: isWriteSandbox(m.sandbox),
        checkoutRoot: m.workspace?.mode === "worktree" ? resolveCanonicalPath(m.workspace.worktreeRoot || cwd) : (checkoutId.topLevel || checkoutId.canonicalPath),
        serializeDir: m.workspace?.serializeDir || null,
      };
      try {
        await this.slots.acquire(key, ws.abort.signal, slotMeta);
      } catch {
        ws.abort = null;
        return;
      }
      let out;
      try {
        const liveM = this.board.sessions.get(swarmId)?.members[name];
        if (!liveM || liveM.killed || this.closed) return;
        const h = liveM.harness || "codex";
        if (h === "codex") {
          out = liveM.pure
            ? await this._runPureTurn(session, liveM, ws, prompt)
            : await this._runSingleTurn(session, liveM, ws, prompt);
        } else {
          out = await this._runExternalHarnessTurn(session, liveM, ws, prompt);
        }
        if (out.firstProgressAt && !firstProgressAt) firstProgressAt = out.firstProgressAt;
        commandCount += out.commandCount || 0;
        startupRitualCount += out.startupRitualCount || 0;
        interactiveHangSuspected ||= Boolean(out.interactiveHangSuspected);
      }
      catch (err) { out = { status: "failed", error: { message: err.message }, finalAnswer: "", postedDuringTurn: false, progressItems: 0 }; }
      finally { this.slots.release(key); ws.active = null; ws.abort = null; }

      const fresh = this.board.sessions.get(swarmId)?.members[name];
      if (!fresh || fresh.killed || this.closed) return;
      hadProgress ||= out.progressItems > 0;
      const emitTelemetry = (outcome, errorKind = null) => {
        recordRuntimeTurnTelemetry(this.dataDir, {
          swarmId,
          contextId: session.meta.contextId || null,
          workerName: name,
          turn: fresh.turns || 1,
          threadId: fresh.threadId || null,
          harness: fresh.harness || "codex",
          backend: fresh.backend || backendFor(fresh.harness || "codex", fresh.pure),
          pure: Boolean(fresh.pure),
          model: fresh.resolvedModel || fresh.model || null,
          effort: fresh.effort || defaultEffortForHarness(fresh.harness || "codex"),
          sandbox: fresh.sandbox,
          worktree: fresh.workspace?.mode === "worktree",
          autoWorktree: Boolean(fresh.autoWorktree),
          allowSharedCheckout: Boolean(fresh.allowSharedCheckout),
          outcome,
          errorKind,
          retryCount: attempt,
          queuedAt,
          startedAt: turnStartedAt,
          firstProgressAt,
          finishedAt: nowIso(),
          promptBytes: Buffer.byteLength(initialPrompt || "", "utf8"),
          commandCount,
          startupRitualCount,
          interactiveHangSuspected,
          peerWakeStreak: fresh.peerWakeStreak || 0,
          usage: out.usage || fresh.usage,
          usageComplete: Boolean(fresh.usageComplete || out.usage),
          transcriptFile: this.board.transcriptFilePath(swarmId, name),
          compress: true,
        });
      };

      if (out.status === "completed") {
        this.board.updateMember(swarmId, name, { ...idlePatch, retryCount: 0, lastError: null, parked_on: { mode: "mentions", since: fresh.read_seq || 0 } });
        if (!out.postedDuringTurn && out.finalAnswer.trim()) {
          const safe = out.finalAnswer.trim().replace(/(?<![A-Za-z0-9_.-])@#main(?![A-Za-z0-9_-])/gi, "@all");
          const hasAt = /(?<![A-Za-z0-9_.-])@#?[a-z0-9][a-z0-9_-]{0,31}(?![A-Za-z0-9_-])/i.test(safe);
          try { this.postMessage(swarmId, { agent: name, text: hasAt ? safe : `@${fresh.addedBy || "coordinator"} ${safe}`, autoPosted: true }); } catch {}
        }
        emitTelemetry("succeeded", null);
        return;
      }
      if (out.status === "interrupted") {
        this.board.updateMember(swarmId, name, { ...idlePatch, state: fresh.killed ? "killed" : "waiting" });
        emitTelemetry(fresh.killed ? "killed" : "paused", null);
        return;
      }
      const cls = classifyTurnError(out.error);
      if (cls.retryable && attempt < maxRetries && !fresh.killed && !this.closed) {
        const delayMs = retryDelayMs(attempt + 1);
        this.board.updateMember(swarmId, name, { state: "waiting", retrying: true, retryCount: attempt + 1, nextRetryAt: new Date(Date.now() + delayMs).toISOString(), lastActivity: `Retrying (${attempt + 1}/${maxRetries}, ${cls.kind}): ${cls.message.slice(0, 100)}` });
        this.board.appendTranscript(swarmId, name, { type: "retry", code: cls.code, attempt: attempt + 1, maxRetries, message: `${cls.message} (${delayMs}ms)` });
        ws.abort = new AbortController();
        await abortableSleep(delayMs, ws.abort.signal);
        ws.abort = null;
        // Ephemeral pure runs have no saved thread; always retry with full prompt on fresh_exec.
        prompt = !fresh.pure && hadProgress ? RESUME_RETRY_PROMPT : initialPrompt;
        continue;
      }
      this.board.updateMember(swarmId, name, { ...idlePatch, lastError: { code: cls.code, kind: cls.kind, message: cls.message, retryable: cls.retryable, at: nowIso() }, lastActivity: `Failed (${cls.kind}): ${cls.message.slice(0, 120)}` });
      this.board.appendTranscript(swarmId, name, { type: "error", code: cls.code, kind: cls.kind, message: cls.message });
      this.postMessage(swarmId, { agent: "monitor", channel: defaultCh(session, fresh), kind: "system", text: `@${fresh.addedBy || "coordinator"} [error] worker ${name} turn failed (${cls.code}/${cls.kind}): ${cls.message.slice(0, 220)}.${fresh.pure ? "" : ` Switch model with codex_worker_control{action:"model"} or re-ping to retry.`}` });
      emitTelemetry("failed", cls.kind || cls.code);
      return;
    }
  }

  async _runExternalHarnessTurn(session, member, ws, text) {
    const swarmId = session.swarmId;
    const name = member.name;
    const harness = member.harness || "codex";
    const driver = this.drivers[harness];
    assert(driver, `Unsupported harness "${harness}".`);
    const key = workerKey(swarmId, name);
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const hLabel = HARNESS_META[harness]?.label || harness;

    let bridgeSocketPath = null;
    let bridgeToken = null;
    if (!member.pure) {
      bridgeSocketPath = await this.bridge.ensureStarted();
      bridgeToken = this.bridge.issueToken(swarmId, name);
    }

    const forkParentThreadId = !member.threadId && member.forkParent
      ? (session.members[member.forkParent]?.threadId || null)
      : null;
    const modelReset = Boolean(ws.modelReset);
    ws.modelReset = false;

    const active = {
      swarmId, name, harness, threadId: member.threadId || null, turnId: `${harness}-${Date.now()}`,
      postedDuringTurn: false, progressItems: 0, commandCount: 0, startupRitualCount: 0,
      interactiveHangSuspected: false, firstProgressAt: null, turnUsage: null,
      deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working", retrying: false, nextRetryAt: null, queueReason: null,
      turns: (member.turns || 0) + 1,
      lastActivity: `Starting ${member.pure ? "pure " : ""}${hLabel}...`,
    });

    const res = await driver.runTurn({
      workerKey: key,
      sessionDir: session.dir,
      workerName: name,
      cwd,
      workspace: member.workspace,
      sandbox: member.sandbox,
      model: member.model || null,
      effort: member.effort || defaultEffortForHarness(harness),
      pure: Boolean(member.pure),
      prompt: text,
      instructions,
      threadId: member.threadId || null,
      forkParentThreadId,
      modelReset,
      bridgeSocketPath,
      bridgeToken,
      signal: ws.abort?.signal,
      onEvent: (ev) => {
        if (ev.type === "threadStarted" && ev.threadId) {
          active.threadId = ev.threadId;
          if (!member.pure) this.threadIndex.set(ev.threadId, { swarmId, name });
          this.board.updateMember(swarmId, name, {
            threadId: ev.threadId,
            ...(ev.model ? { resolvedModel: ev.model } : {}),
          });
        } else if (ev.type === "resolvedModel" && ev.model) {
          this.board.updateMember(swarmId, name, { resolvedModel: ev.model });
        } else if (ev.type === "delta" && typeof ev.delta === "string") {
          const now = nowIso();
          if (!active.firstProgressAt) active.firstProgressAt = now;
          const id = ev.itemId || "_default";
          const next = (active.deltas.get(id) || "") + ev.delta;
          active.deltas.set(id, next);
          active.lastItemId = id;
          const line = next.trim().split(/\r?\n/).at(-1)?.slice(0, 110);
          const m = this._memberOf(active);
          if (m) {
            if (line) m.lastActivity = line;
            m.lastProgressAt = now;
          }
        } else if (ev.type === "usage" && ev.usage) {
          active.turnUsage = ev.usage;
          this.board.updateMember(swarmId, name, { usage: ev.usage, usageReported: true, usageComplete: true });
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });

    if (res.threadId && res.threadId !== active.threadId) {
      if (!member.pure) this.threadIndex.set(res.threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, { threadId: res.threadId });
    }
    if (res.resolvedModel) {
      this.board.updateMember(swarmId, name, { resolvedModel: res.resolvedModel });
    }
    return {
      status: res.status || "failed",
      error: res.error || null,
      postedDuringTurn: active.postedDuringTurn,
      progressItems: active.progressItems,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: res.usage || active.turnUsage,
      finalAnswer: res.finalAnswer || active.finalAnswer || active.lastAgentText || [...active.deltas.values()].join(""),
    };
  }

  async _runPureTurn(session, member, ws, text) {
    const swarmId = session.swarmId, name = member.name, cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const fullPrompt = `${instructions}\n\n${text}`;
    const lastMessageFile = path.join(session.dir, "pure", `${name}-t${(member.turns || 0) + 1}.last.md`);
    const checkoutId = getGitCheckoutIdentity(cwd);
    const active = {
      swarmId, name, threadId: null, turnId: null, postedDuringTurn: false, progressItems: 0,
      commandCount: 0, startupRitualCount: 0, interactiveHangSuspected: false,
      firstProgressAt: null, deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, { state: "working", retrying: false, nextRetryAt: null, queueReason: null, turns: (member.turns || 0) + 1, lastActivity: "Starting pure Codex..." });
    const res = await runPureExecTurn({
      codexBin: this.appServer.codexBin,
      cwd,
      sandbox: member.sandbox,
      model: member.model || null,
      effort: member.effort || DEFAULT_EFFORT,
      prompt: fullPrompt,
      lastMessageFile,
      skipGitRepoCheck: !checkoutId.isGit,
      signal: ws.abort?.signal,
      onEvent: (ev) => {
        if (ev.type === "threadStarted" && ev.threadId) {
          this.board.updateMember(swarmId, name, { threadId: ev.threadId });
        } else if (ev.type === "usage" && ev.usage) {
          this.board.updateMember(swarmId, name, { usage: ev.usage, usageReported: true, usageComplete: true });
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });
    return {
      ...res,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
    };
  }

  async _runSingleTurn(session, member, ws, text) {
    const swarmId = session.swarmId, name = member.name, cwd = member.workspace?.actualCwd || session.meta.cwd;
    let threadId = member.threadId;
    if (!threadId) {
      const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
      const opened = member.forkParent
        ? await this.appServer.forkThread({ threadId: session.members[member.forkParent].threadId, cwd, sandbox: member.sandbox, model: member.model, developerInstructions: instructions })
        : await this.appServer.startThread({ cwd, sandbox: member.sandbox, model: member.model, developerInstructions: instructions, dynamicTools: WORKER_DYNAMIC_TOOLS });
      threadId = opened.threadId;
      this.threadIndex.set(threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, { threadId, resolvedModel: opened.model || member.model || null });
    } else if (!this.appServer.loadedThreads.has(threadId) || ws.modelReset) {
      const swapModel = ws.modelReset ? (member.model || this._localModels().defaultModel || null) : member.model;
      const resumed = await this.appServer.resumeThread({ threadId, cwd, sandbox: member.sandbox, model: swapModel, forceModelSwap: ws.modelReset });
      ws.modelReset = false;
      if (resumed.model) this.board.updateMember(swarmId, name, { resolvedModel: resumed.model });
    }
    const cur = this.board.sessions.get(swarmId)?.members[name];
    if (this.closed || !cur || cur.killed) {
      if (cur?.killed && cur.threadId) await this._tryDeleteThreadTree(swarmId, cur);
      return { status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" };
    }
    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const active = {
      swarmId, name, threadId, turnId: null, postedDuringTurn: false, progressItems: 0,
      commandCount: 0, startupRitualCount: 0, interactiveHangSuspected: false,
      firstProgressAt: null, turnUsage: null, deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: (p) => { if (!active.finished) { active.finished = true; resolveDone(p); } },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, { state: "working", retrying: false, nextRetryAt: null, queueReason: null, turns: (cur.turns || 0) + 1, lastActivity: "Starting turn..." });
    const started = await this.appServer.startTurn({
      threadId, text, model: cur.model || null, effort: cur.effort || DEFAULT_EFFORT, sandboxPolicy: toSandboxPolicy(cur.sandbox, cwd),
    });
    active.turnId = started.turnId;
    if (active.finished || this.closed || this.board.sessions.get(swarmId)?.members[name]?.killed) {
      if (active.turnId) void this.appServer.interruptTurn({ threadId, turnId: active.turnId }).catch(() => {});
      active.finish({ status: "interrupted", error: null });
    }
    const completed = await donePromise;
    return {
      status: completed.status || "failed",
      error: completed.error || null,
      postedDuringTurn: active.postedDuringTurn,
      progressItems: active.progressItems,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: active.turnUsage,
      finalAnswer: active.finalAnswer || active.lastAgentText || [...active.deltas.values()].join(""),
    };
  }

  _onItemEvent(active, phase, item) {
    if (!active || !item) return;
    const now = nowIso();
    if (!active.firstProgressAt && item.type !== "userMessage") active.firstProgressAt = now;
    const m = this._memberOf(active), log = (entry) => this.board.appendTranscript(active.swarmId, active.name, entry);
    if (m && item.type !== "userMessage") m.lastProgressAt = now;
    if (phase === "completed" && item.type !== "userMessage") active.progressItems++;
    if (item.type === "agentMessage" && phase === "completed" && typeof item.text === "string") {
      active.lastAgentText = item.text;
      if (item.phase === "final_answer") active.finalAnswer = item.text;
      log({ type: "agentMessage", text: item.text, phase: item.phase || null });
      if (m) m.lastActivity = item.text.trim().split(/\r?\n/)[0].slice(0, 110);
    } else if (item.type === "commandExecution") {
      const cmd = String(item.command || "");
      if (phase === "started") {
        active.commandCount++;
        if (active.commandCount <= 5 && STARTUP_RITUAL_RE.test(cmd)) active.startupRitualCount++;
        if (INTERACTIVE_CMD_RE.test(cmd)) active.interactiveHangSuspected = true;
      }
      if (m) m.lastActivity = `${phase === "started" ? "Running" : "Ran"}: ${cmd.slice(0, 90)}`;
      if (phase === "completed") log({ type: "commandExecution", command: cmd, status: item.status, exitCode: item.exitCode ?? null, aggregatedOutput: String(item.aggregatedOutput || "").slice(0, 4000) });
    } else if (item.type === "fileChange" && phase === "completed") {
      const changes = (item.changes || []).map((c) => ({ path: c.path, kind: c.kind, diff: String(c.diff || "").slice(0, 3000) }));
      if (m) m.lastActivity = `Edited ${changes.map((c) => c.path).join(", ").slice(0, 90)}`;
      log({ type: "fileChange", status: item.status, changes });
    } else if (item.type === "dynamicToolCall") {
      const a = item.arguments || {};
      const detail = a.file_path || a.path || a.pattern || a.query || a.text || "";
      if (m) m.lastActivity = `${item.tool || "tool"}${detail ? `: ${String(detail).replace(/\s+/g, " ").slice(0, 80)}` : ""}`;
      if (phase === "completed") {
        log({ type: "dynamicToolCall", tool: item.tool, arguments: item.arguments, status: item.status, success: item.success, contentItems: item.contentItems });
      }
    }
  }

  async _handleDynamicToolCall(params) {
    const ref = this.threadIndex.get(params?.threadId);
    if (!ref) return { success: false, text: "Unknown or killed worker thread." };
    return this._handleWorkerToolCall(ref.swarmId, ref.name, params.tool, params.arguments);
  }

  async _handleWorkerToolCall(swarmId, name, tool, rawArgs) {
    const worker = this.board.sessions.get(swarmId)?.members[name];
    if (!worker || worker.killed) return { success: false, text: "Unknown or killed worker thread." };
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const ok = (data) => ({ success: true, text: JSON.stringify(data) });
    try {
      if (tool === "post_message") {
        const r = this.postMessage(swarmId, { agent: name, channel: args.channel, text: args.text });
        const active = this.workers.get(workerKey(swarmId, name))?.active;
        if (active) active.postedDuringTurn = true;
        return ok({ seq: r.post.seq, channel: r.post.channel, woken: r.woken, steered: r.steered, queued: r.queued });
      }
      if (tool === "read_board") return ok(this.readBoard(swarmId, { ...args, viewer: name }));
      if (tool === "swarm") {
        const handlers = {
          status: () => this.getStatus(swarmId),
          models: () => this.listModels({ all: Boolean(args.all), harness: args.harness }),
          add: () => { const r = this.addWorkers(swarmId, name, args); return { added: r.members.map((m) => m.name), channel: r.channel, autoWorktree: r.autoWorktree, briefSeqs: r.briefSeqs }; },
          kill: () => this.killWorkers(swarmId, name, { name: args.name }),
          model: () => this.switchModel(swarmId, name, args),
          channel: () => this.channelOp(swarmId, name, args),
        };
        assert(Object.hasOwn(handlers, args.action), `Permission denied: workers cannot invoke swarm action "${args.action}".`);
        return ok(await handlers[args.action]());
      }
      return { success: false, text: `Unknown dynamic tool "${tool}".` };
    } catch (err) { return { success: false, text: `Error: ${err.message}` }; }
  }

  _worktreeMembers(session, names) {
    if (!Array.isArray(names) || !names.length) return this._live(session).filter((m) => m.workspace?.mode === "worktree");
    return names.map((n) => { const m = session.members[n]; assert(m && !m.killed, `Live worker "@${n}" not found.`); return m; });
  }
  runMergeCheck(swarmId, { workers, contextId = null } = {}) { return mergeCheck(this._worktreeMembers(this.board.resolveSwarm(swarmId, { contextId }), workers)); }
  runIntegrate(swarmId, { workers, dryRun = false, includeUntracked = true, strategy = "patch", contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return integrateWorktrees({ baseCwd: session.meta.cwd, members: this._worktreeMembers(session, workers), dryRun, includeUntracked, strategy });
  }
  getWorktreeOverview(swarmId) {
    const session = this.board.sessions.get(swarmId), wt = session ? this._worktreeMembers(session) : [];
    if (wt.length < 2 || wt.some((m) => m.state === "working")) return null;
    try { return mergeCheck(wt); } catch { return null; }
  }

  _ensureStallTimer(swarmId) {
    if (this.closed || this.cliMode || this.stallTimers.has(swarmId)) return;
    const timer = setInterval(() => { try { this.checkStall(swarmId); } catch {} }, envInt("CODEX_SWARM_STALL_INTERVAL_MS", 90_000, 20));
    timer.unref?.();
    this.stallTimers.set(swarmId, timer);
  }
  getStallState(swarmId) {
    const st = this.stallState.get(swarmId);
    return { dormant: !this.stallTimers.has(swarmId), lastAlertSeq: st?.lastAlertSeq ?? null, alertCount: st?.alertCount ?? 0 };
  }

  checkStall(swarmId, { now = Date.now(), ignoreGrace = false } = {}) {
    const session = this.board.sessions.get(swarmId);
    if (!session) return null;
    const live = this._live(session);
    if (session.meta.doneAt || !live.length) { clearInterval(this.stallTimers.get(swarmId)); this.stallTimers.delete(swarmId); return null; }
    let st = this.stallState.get(swarmId);
    if (!st) this.stallState.set(swarmId, (st = { tick: 0, lastSig: null, alertCount: 0, lastAlertTick: -99, lastAlertSeq: null, quietTicks: 0, repinged: new Set() }));
    st.tick++;
    if (live.some((w) => w.state === "working" || w.retrying || this.isWorkerQueued(swarmId, w.name))) { st.quietTicks = 0; return null; }

    const parked = (this.coordWaiters.get(swarmId)?.size || 0) > 0, envGrace = envInt("CODEX_SWARM_STALL_GRACE_MS", -1, 0);
    const graceMs = parked ? Math.min(envGrace >= 0 ? envGrace : 15_000, 15_000) : (envGrace >= 0 ? envGrace : 180_000);
    const nonStall = session.posts.filter((p) => p.kind !== "stall"), lastReal = nonStall.at(-1);
    if (!ignoreGrace && now - Math.max(Date.parse(lastReal?.ts || 0) || 0, Date.parse(session.meta.createdAt || 0) || 0) < graceMs) return null;

    const sinceTime = (lastReal?.ts || session.meta.createdAt || nowIso()).slice(11, 19);
    const diag = this._diagnoseStall(session, live, session.members.coordinator, nonStall, sinceTime, st);
    const sig = `${diag.caseId}:${diag.target}:${lastReal?.seq || 0}:${live.map((w) => `${w.name}:${w.state}:${w.last_post_seq || 0}`).join(",")}`;
    if (st.lastSig === sig) {
      if (st.alertCount >= 3) { if (++st.quietTicks >= 5) { clearInterval(this.stallTimers.get(swarmId)); this.stallTimers.delete(swarmId); } return null; }
      if (st.tick - st.lastAlertTick < 3) return null;
    } else Object.assign(st, { lastSig: sig, alertCount: 0, quietTicks: 0 });
    if (diag.markReping) st.repinged.add(diag.markReping);
    const res = this.postMessage(swarmId, { agent: "monitor", channel: diag.channel || "main", text: diag.text, kind: "stall" });
    Object.assign(st, { alertCount: st.alertCount + 1, lastAlertTick: st.tick, lastAlertSeq: res.post.seq });
    return { caseId: diag.caseId, post: res.post };
  }

  _diagnoseStall(session, live, coord, posts, sinceTime, st) {
    const coordRead = coord.read_seq || 0, wakes = (t, p) => this.board.doesPostWakeMember(session, t, p, { mentionsOnly: true });
    const hit = (caseId, target, text, extra) => ({ caseId, target, text, ...extra });
    const unanswered = new Map(), lastByAgent = new Map(), lastByCh = new Map(), unaddressed = [], unreadCoord = [];
    for (const p of posts) {
      lastByAgent.set(p.agent, p); lastByCh.set(p.channel, p);
      for (const w of live) if (!w.pure && p.seq > (w.last_post_seq || 0) && wakes(w, p)) unanswered.set(w.name, p);
      if (p.seq > coordRead && p.agent !== "coordinator" && p.agent !== "monitor") {
        if (wakes(coord, p)) unreadCoord.push(p);
        else if (!live.some((w) => wakes(w, p))) unaddressed.push(p);
      }
    }
    if (unaddressed.length) return hit("unaddressed", "coordinator", `@coordinator [stall] ${unaddressed.map((p) => `#${p.seq} (${p.agent} in #${p.channel})`).join(", ")} posted to nobody; everyone waiting since ${sinceTime}.`);
    if (unreadCoord.length) return hit("unread_coord", "coordinator", `@coordinator [stall] unread post(s) ${unreadCoord.map((p) => `#${p.seq}`).join(", ")}; all workers waiting since ${sinceTime}.`);
    const waitEdge = new Map();
    for (const w of live) {
      const own = lastByAgent.get(w.name);
      const targets = own && !/\[done\]/i.test(own.text) ? live.filter((o) => o.name !== w.name && wakes(o, own)).map((o) => o.name) : [];
      if (targets.length) waitEdge.set(w.name, { seq: own.seq, targets });
    }
    const findCycle = (cur, stk = []) => {
      const i = stk.indexOf(cur);
      if (i !== -1) return stk.slice(i);
      for (const nxt of waitEdge.get(cur)?.targets || []) { const c = findCycle(nxt, [...stk, cur]); if (c) return c; }
      return null;
    };
    for (const start of waitEdge.keys()) {
      const cyc = findCycle(start);
      if (cyc) return hit("chain", [...cyc].sort().join("<->"), `@coordinator [stall] chain deadlock: ${cyc.map((n) => `${n} (#${waitEdge.get(n).seq})`).join(" -> ")} -> ${cyc[0]}, waiting since ${sinceTime}.`);
    }
    for (const [wName, post] of unanswered) {
      const tag = `${wName}:${post.seq}`, w = session.members[wName];
      const repingCh = session.channels[post.channel] && !session.channels[post.channel].archived ? post.channel : "main";
      if (!st.repinged.has(tag)) return hit("reping", wName, `@${wName} [stall] #${post.seq} is for you.`, { markReping: tag, channel: repingCh });
      return hit("escalate", wName, `@coordinator [stall] worker ${wName} did not respond to #${post.seq} after re-ping${w.lastError ? ` (lastError: ${w.lastError.code})` : ""}; consider codex_worker_control{action:"model"} or reassigning.`);
    }
    for (const ch of Object.values(session.channels)) {
      if (ch.name === "main" || ch.archived) continue;
      const subs = live.filter((w) => w.channels.includes(ch.name)), last = lastByCh.get(ch.name);
      if (subs.length >= 2 && last && !/\[done\]/i.test(last.text) && subs.every((w) => waitEdge.has(w.name))) {
        return hit("channel_chain", ch.name, `@coordinator [stall] channel #${ch.name} stalled (members: ${subs.map((w) => w.name).join(", ")}, last #${last.seq} at ${sinceTime}).`);
      }
    }
    return hit("idle", "coordinator", `@coordinator [stall] all ${live.length} live worker(s) waiting since ${sinceTime} (${live.map((w) => `${w.name}:${w.last_post_seq ? `#${w.last_post_seq}` : "—"}`).join(", ")}); waiting on next step or [done].`);
  }

  _assertCanManageMember(session, caller, targetName, { allowSelf = false } = {}) {
    const m = session.members[targetName];
    assert(m && !m.killed, `Live member "@${targetName}" not found.`);
    assert(caller === "coordinator" || (allowSelf && targetName === caller) || m.addedBy === caller, `Permission denied: @${caller} may only manage helpers it added (not @${targetName}).`);
    return m;
  }
  _resolveTargets(session, caller, name, { allowSelf = false } = {}) {
    const live = this._live(session);
    if (name === "all") {
      const list = caller === "coordinator" ? live : live.filter((m) => m.addedBy === caller);
      assert(list.length > 0, "No matching live workers.");
      return list;
    }
    if (session.members[name]) return [this._assertCanManageMember(session, caller, name, { allowSelf })];
    const group = live.filter((m) => m.group === name);
    assert(group.length > 0, `Live worker or group "@${name}" not found.`);
    return group.map((m) => this._assertCanManageMember(session, caller, m.name, { allowSelf }));
  }
  async close() {
    this.closed = true;
    for (const t of this.stallTimers.values()) clearInterval(t);
    this.stallTimers.clear();
    for (const ws of this.workers.values()) { ws.abort?.abort(); ws.active?.finish({ status: "interrupted", error: null }); }
    for (const waiters of this.coordWaiters.values()) for (const fn of [...waiters]) fn();
    this.coordWaiters.clear();
    this.slots.releaseAllLocal();
    await Promise.allSettled([
      this.bridge.close(),
      this.appServer.close(),
      ...Object.values(this.drivers).map((d) => d.close()),
    ]);
  }
}
