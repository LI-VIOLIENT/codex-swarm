import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";

const HOME = os.homedir();
const BIN_DIRS = [path.join(HOME, ".npm-global/bin"), path.join(HOME, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
const MODEL_ALIASES = new Map(Object.entries({
  "auto/gpt-6.3-astra": ["group/gpt-6.3-astra", "group/astra6.3", "group/astra-6.3", "auto/astra6.3", "auto/astra-6.3", "astra6.3-group", "gpt-6.3-astra-group"],
  "auto/gpt-6.2-sol": ["group/gpt-6.2-sol", "group/sol6.2", "auto/sol6.2"],
  "auto/gpt-6.1-sol": ["group/gpt-6.1-sol", "auto/sol6.1"],
  "auto/gpt-6.1-terra": ["group/gpt-6.1-terra", "auto/terra6.1"],
  "auto/gpt-6-astra": ["group/gpt-6-astra", "group/astra6", "auto/astra6"],
  "gpt-6.3-astra": ["astra6.3", "astra-6.3"],
}).flatMap(([target, keys]) => keys.map((k) => [k, target])));

export const PURE_CODEX_FLAGS = Object.freeze([
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--disable", "hooks",
  "--disable", "memories",
  "--disable", "plugins",
]);

const HARD_QUOTA_CODES = new Set(["usageLimitExceeded", "insufficientQuota"]);
const HARD_QUOTA_RE = /you['’]ve hit your usage limit|usage cap reached|insufficient_quota|try again at\s+\S|purchase more credits|out of credits|credit balance is too low|billing.*(?:limit|disabled|required)/i;
const RATE_LIMIT_CODES = new Set(["rateLimitExceeded"]);
const TRANSIENT_CODES = new Set(["serverOverloaded", "flexUnavailable", "internalServerError", "policyCapacityUnavailable"]);
const HTTP_KEYS = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"]);
const ROUTING_FAILURE_RE = /routing[\s\w-]*fail(?:ed|ure)|route\s+(?:failed|unavailable)|no available (?:routes?|providers?|accounts?)|failed to route/i;
const OPT_OUT_NOTIFICATIONS = [
  "mcpServer/startupStatus/updated", "hook/started", "hook/completed",
  "turn/moderationMetadata", "thread/readState/changed", "deprecationNotice", "remoteControl/status/changed",
];

const omitEmpty = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && v !== ""));
export const childEnv = (extra = {}) => ({
  ...process.env,
  PATH: [...new Set([...BIN_DIRS, "/usr/bin", "/bin", ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean))].join(path.delimiter),
  ...extra,
});

export function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const hit = BIN_DIRS.map((d) => path.join(d, "codex")).find((c) => fs.existsSync(c));
  if (hit) return hit;
  const which = spawnSync("which", ["codex"], { encoding: "utf8", env: childEnv() });
  return which.status === 0 && which.stdout.trim() ? which.stdout.trim().split(/\r?\n/)[0] : "codex";
}

export function isRoutingGroupModel(model) {
  if (typeof model !== "string") return false;
  return /^(?:auto|group)\//i.test(model.trim());
}

export function envPureDefault() {
  const raw = process.env.CODEX_SWARM_PURE;
  if (raw === undefined) return false;
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

export function resolvePureMode({ explicit, swarm } = {}) {
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== "boolean") throw new Error("pure must be a boolean.");
    return explicit;
  }
  if (typeof swarm?.defaultPure === "boolean") return swarm.defaultPure;
  return envPureDefault();
}

export function listLocalModels({ codexHome } = {}) {
  const home = codexHome || process.env.CODEX_HOME || path.join(HOME, ".codex");
  let defaultModel = null;
  let catalogFile = null;
  try {
    for (const raw of fs.readFileSync(path.join(home, "config.toml"), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[")) break;
      const m = line.match(/^(model|model_catalog_json)\s*=\s*"([^"]+)"/);
      if (m?.[1] === "model") defaultModel = m[2].trim();
      else if (m?.[1] === "model_catalog_json") catalogFile = m[2].trim();
    }
  } catch { /* missing or unreadable config.toml */ }

  const catalogPath = catalogFile ? catalogFile.replace(/^~(?=\/|$)/, HOME) : path.join(home, "magpie-desktop-models.json");
  const models = [];
  const seen = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    for (const m of Array.isArray(raw?.models) ? raw.models : []) {
      const slug = typeof m?.slug === "string" ? m.slug.trim() : "";
      if (!slug || m.visibility === "hide" || seen.has(slug)) continue;
      seen.add(slug);
      const displayName = String(m.display_name || slug).trim();
      const description = String(m.description || "").trim();
      const reasoningLevels = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
        .map((r) => (typeof r === "string" ? r : r?.effort)).filter(Boolean);
      models.push({
        slug, displayName, description,
        isGroup: /^(?:auto|group)\//.test(slug) || /routing group/i.test(`${displayName} ${description}`),
        isDefault: defaultModel === slug,
        reasoningLevels,
      });
    }
  } catch { /* missing or malformed catalog */ }
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({
      slug: defaultModel, displayName: defaultModel, description: "Default Codex model",
      isGroup: /^(?:auto|group)\//.test(defaultModel), isDefault: true, reasoningLevels: [],
    });
  }
  models.sort((a, b) => (a.isGroup !== b.isGroup ? (a.isGroup ? -1 : 1) : a.slug === "auto/gpt-6.3-astra" ? -1 : b.slug === "auto/gpt-6.3-astra" ? 1 : 0));
  return { defaultModel, catalogPath: fs.existsSync(catalogPath) ? catalogPath : null, models };
}

export function normalizeModelSelection(model, { codexHome } = {}) {
  const trimmed = model == null ? "" : String(model).trim();
  if (!trimmed) return null;
  const { models } = listLocalModels({ codexHome });
  const lower = trimmed.toLowerCase();
  const exact = models.find((m) => m.slug === trimmed) || models.find((m) => m.slug.toLowerCase() === lower);
  if (exact) return exact.slug;
  const alias = MODEL_ALIASES.get(lower);
  if (alias) return models.find((m) => m.slug.toLowerCase() === alias.toLowerCase())?.slug || alias;
  return [...MODEL_ALIASES.values()].find((slug) => slug === lower) || trimmed;
}

function cleanDiagnosticText(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/Under-development features enabled:/i.test(line))
    .join("\n")
    .trim();
}

/**
 * Structured error classifier combining codexErrorInfo + hard-quota fail-fast.
 * Hard quota exhaustion (usageLimitExceeded / usage cap reached / insufficient_quota) NEVER retries.
 */
export function classifyTurnError(turnError) {
  const rawMessage = typeof turnError === "string"
    ? turnError
    : String(turnError?.message || turnError?.additionalDetails || "Turn failed");
  const message = cleanDiagnosticText(rawMessage) || rawMessage;
  const hay = `${message} ${turnError?.additionalDetails || ""}`;
  const info = turnError && typeof turnError === "object" ? turnError.codexErrorInfo : null;

  // Hard quota always fails fast (0 short retries), even if wrapped in 429 or text.
  if (HARD_QUOTA_RE.test(hay)) {
    return { retryable: false, kind: "hard_quota", code: typeof info === "string" ? info : "hard_quota", message };
  }
  if (typeof info === "string" && info !== "other") {
    if (HARD_QUOTA_CODES.has(info)) return { retryable: false, kind: "hard_quota", code: info, message };
    if (RATE_LIMIT_CODES.has(info)) return { retryable: true, kind: "rate_limit", code: info, message };
    if (TRANSIENT_CODES.has(info)) return { retryable: true, kind: "transient", code: info, message };
    return { retryable: false, kind: "permanent", code: info, message };
  }
  if (info && typeof info === "object") {
    const key = Object.keys(info)[0] || "unknown";
    if (!HTTP_KEYS.has(key)) return { retryable: false, kind: "permanent", code: key, message };
    const status = info[key]?.httpStatusCode ?? null;
    const code = status != null ? `${key}:${status}` : key;
    if (status === 429) return { retryable: true, kind: "rate_limit", code, message };
    if (status == null || status === 408 || status >= 500) return { retryable: true, kind: "transient", code, message };
    return { retryable: false, kind: "permanent", code, message };
  }
  if (/invalid (?:cli|argument|parameter|request)|unknown (?:flag|option)|permission denied|unauthorized|authentication_error|invalid_api_key|not logged in|please log in/i.test(hay)) {
    return { retryable: false, kind: "permanent", code: "invalid_request", message };
  }
  if (/rate[\s_-]*limit|too\s*many\s*requests|\b429\b/i.test(hay)) {
    return { retryable: true, kind: "rate_limit", code: "rate_limit", message };
  }
  if (ROUTING_FAILURE_RE.test(hay)) {
    return { retryable: true, kind: "routing_unavailable", code: "routing_unavailable", message };
  }
  if (/overloaded|temporar(?:y|ily)|timeout|timed?\s*out|econnreset|etimedout|eai_again|socket\s*hang\s*up|stream\s*disconnected|couldn['’]t compact|remote compact.*\beof\b|\bunexpected eof\b|\b50[0234]\b|\b529\b/i.test(hay)) {
    return { retryable: true, kind: "transient", code: "upstream_transient", message };
  }
  return { retryable: false, kind: "permanent", code: "other", message };
}

export function toSandboxPolicy(sandboxMode, cwd = null) {
  if (sandboxMode === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandboxMode === "workspace-write") return { type: "workspaceWrite", writableRoots: cwd ? [path.resolve(cwd)] : [], networkAccess: false };
  return { type: "readOnly", networkAccess: false };
}

export function resolveCodexEffort(effort, model, { codexHome } = {}) {
  const desired = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!desired) return effort;
  const { defaultModel, models } = listLocalModels({ codexHome });
  const target = model || defaultModel;
  const rec = target ? models.find((m) => m.slug === target || m.slug.toLowerCase() === String(target).toLowerCase()) : null;
  const supported = Array.isArray(rec?.reasoningLevels) ? rec.reasoningLevels : [];
  if (!supported.length || supported.includes(desired)) return desired;
  const fallbacks = {
    medium: ["high", "low", "max"],
    xhigh: ["max", "high", "ultra"],
    ultra: ["max", "high", "persistent"],
    low: ["medium", "high"],
    high: ["max", "medium", "low"],
  }[desired] || [];
  for (const cand of fallbacks) {
    if (supported.includes(cand)) return cand;
  }
  return supported[0];
}

export function buildPureExecArgs({ cwd, sandbox = "read-only", model = null, effort = null, lastMessageFile, skipGitRepoCheck = false, addDirs = [] }) {
  const args = ["exec", ...PURE_CODEX_FLAGS, "--json", "-o", lastMessageFile, "-C", cwd];
  if (sandbox) args.push("-s", sandbox);
  if (model) args.push("-m", model);
  if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
  for (const d of Array.isArray(addDirs) ? addDirs : []) {
    if (d) args.push("--add-dir", d);
  }
  if (skipGitRepoCheck) args.push("--skip-git-repo-check");
  args.push("-");
  return args;
}

/**
 * Run a single clean zero-memory Codex exec turn using the official pure flags.
 * Streams normalized events directly into callbacks so pure workers share transcript,
 * live status, usage, and telemetry with persistent app-server workers.
 */
export async function runPureExecTurn({
  codexBin = null, cwd, sandbox = "read-only", model = null, effort = null,
  prompt, lastMessageFile, skipGitRepoCheck = false, addDirs = [], signal = null,
  onEvent = null,
}) {
  const bin = codexBin || resolveCodexBin();
  const args = buildPureExecArgs({ cwd, sandbox, model, effort, lastMessageFile, skipGitRepoCheck, addDirs });
  fs.mkdirSync(path.dirname(lastMessageFile), { recursive: true });
  fs.rmSync(lastMessageFile, { force: true });

  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let stderrTail = "";
    let threadId = null;
    let usage = null;
    let progressItems = 0;
    let finalAnswer = "";
    let lastAgentText = "";
    let terminalError = null;
    let errors = [];
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      try { child.kill("SIGTERM"); } catch {}
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try { ev = JSON.parse(trimmed); } catch { return; }
      if (!ev?.type) return;
      if (ev.type === "thread.started" && ev.thread_id) {
        threadId = ev.thread_id;
        onEvent?.({ type: "threadStarted", threadId });
      } else if (ev.type === "turn.completed") {
        if (ev.usage) {
          usage = {
            inputTokens: Number(ev.usage.input_tokens || 0),
            cachedInputTokens: Number(ev.usage.cached_input_tokens || 0),
            outputTokens: Number(ev.usage.output_tokens || 0),
            reasoningOutputTokens: Number(ev.usage.reasoning_output_tokens || 0),
            totalTokens: Number(ev.usage.input_tokens || 0) + Number(ev.usage.output_tokens || 0),
          };
          onEvent?.({ type: "usage", usage });
        }
      } else if (ev.type === "turn.failed") {
        const msg = ev.error?.message || (typeof ev.error === "string" ? ev.error : ev.message) || "Turn failed";
        terminalError = cleanDiagnosticText(msg) || msg;
      } else if (ev.type === "error") {
        const msg = cleanDiagnosticText(ev.message || ev.error?.message || "");
        if (msg && !msg.includes("is ignoring")) errors.push(msg);
      } else if ((ev.type === "item.started" || ev.type === "item.completed") && ev.item) {
        const item = ev.item;
        const phase = ev.type === "item.started" ? "started" : "completed";
        if (item.type === "error") {
          const msg = cleanDiagnosticText(item.message || "");
          if (msg && !msg.includes("is ignoring")) errors.push(msg);
          return;
        }
        if (phase === "completed") progressItems++;
        if (item.type === "command_execution") {
          onEvent?.({
            type: "item", phase,
            item: {
              type: "commandExecution",
              command: item.command || item.cmd || "",
              status: item.status || (phase === "completed" ? "completed" : "inProgress"),
              exitCode: item.exit_code ?? item.exitCode ?? null,
              aggregatedOutput: item.aggregated_output || "",
            },
          });
        } else if (item.type === "file_change") {
          onEvent?.({ type: "item", phase, item: { type: "fileChange", status: item.status || "completed", changes: item.changes || [] } });
        } else if (item.type === "agent_message" && phase === "completed" && typeof item.text === "string") {
          lastAgentText = item.text;
          if (item.phase === "final_answer") finalAnswer = item.text;
          onEvent?.({ type: "item", phase, item: { type: "agentMessage", text: item.text, phase: item.phase || null } });
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) consumeLine(line);
    });
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);

    let spawnErr = null;
    child.on("error", (err) => { spawnErr = err; });
    child.once("close", (code, sig) => {
      signal?.removeEventListener("abort", onAbort);
      pending += decoder.end();
      if (pending.trim()) consumeLine(pending);
      const fileOut = fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, "utf8") : "";
      const answer = finalAnswer || fileOut.trim() || lastAgentText;
      if (aborted || sig) {
        return resolve({ status: "interrupted", error: null, threadId, usage, progressItems, finalAnswer: answer, postedDuringTurn: false });
      }
      const ok = !spawnErr && code === 0 && !terminalError && Boolean(answer.trim());
      if (ok) {
        return resolve({ status: "completed", error: null, threadId, usage, progressItems, finalAnswer: answer, postedDuringTurn: false });
      }
      const errMsg = spawnErr?.message || terminalError || errors.at(-1) ||
        cleanDiagnosticText(stderrTail).split(/\r?\n/).at(-1) ||
        `Pure codex exec exited with code ${code ?? -1}`;
      resolve({ status: "failed", error: { message: errMsg }, threadId, usage, progressItems, finalAnswer: answer, postedDuringTurn: false });
    });
  });
}

export class AppServerClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.onToolCall = opts.onToolCall ?? null;
    this.codexBin = opts.codexBin ?? null;
    this.codexHome = opts.codexHome ?? null;
    this.disableApps = opts.disableApps ?? true;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.proc = null; this._rl = null; this.ready = false;
    this.loadedThreads = new Set(); this.stderrTail = [];
    this._starting = null; this._closed = false; this._nextId = 1; this._pending = new Map();
  }

  _detachProc(proc = this.proc) {
    if (proc && this.proc !== proc) return null;
    const prev = { proc: this.proc, rl: this._rl };
    this.proc = null; this._rl = null; this.ready = false; this.loadedThreads.clear();
    return prev;
  }

  _cleanupProc(proc, rl) {
    try { rl?.close(); } catch {}
    try { proc?.stdin?.end(); proc?.kill("SIGTERM"); } catch {}
    try { proc?.stdout?.destroy?.(); proc?.stderr?.destroy?.(); proc?.unref?.(); } catch {}
  }

  async ensureReady() {
    if (this._closed) throw new Error("AppServerClient is closed");
    if (this.ready && this.proc) return;
    if (this._starting) return this._starting;
    this._starting = (async () => {
      try {
        await this._spawnAndHandshake(this.disableApps);
      } catch (err) {
        if (this._closed || !this.disableApps || !/--disable|unexpected argument|unknown option/i.test(`${err.message} ${this.stderrTail.join(" ")}`)) throw err;
        this.disableApps = false;
        await this._spawnAndHandshake(false);
      }
    })().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _spawnAndHandshake(disableApps) {
    if (this._closed) throw new Error("AppServerClient is closed");
    const args = ["app-server", "--stdio", ...(disableApps ? ["--disable", "apps"] : [])];
    const proc = spawn(this.codexBin || resolveCodexBin(), args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv() });
    const rl = readline.createInterface({ input: proc.stdout });
    this.proc = proc;
    this._rl = rl;
    this.stderrTail = [];
    proc.stdin.on("error", () => {});
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) { this.stderrTail.push(line.trim()); if (this.stderrTail.length > 30) this.stderrTail.shift(); }
      }
    });
    rl.on("line", (line) => { if (line.trim()) { try { this._handleMessage(JSON.parse(line)); } catch {} } });
    const onDisconnect = (reason) => {
      if (!this._detachProc(proc)) return;
      try { rl.close(); } catch {}
      const tail = this.stderrTail.slice(-3).join(" | ");
      const err = new Error(`codex app-server exited (${reason})${tail ? `: ${tail}` : ""}`);
      for (const p of this._pending.values()) p.reject(err);
      this._pending.clear();
      if (!this._closed) this.emit("exit", { reason, stderrTail: [...this.stderrTail] });
    };
    proc.on("error", (err) => onDisconnect(err.message));
    proc.on("exit", (code, signal) => onDisconnect(signal ? `signal=${signal}` : `code=${code}`));
    try {
      await this._rawRequest("initialize", {
        clientInfo: { name: "codex-swarm", version: "0.6.0" },
        capabilities: { experimentalApi: true, optOutNotificationMethods: OPT_OUT_NOTIFICATIONS },
      }, 15_000);
      if (this._closed || this.proc !== proc) throw new Error("AppServerClient closed during startup");
      this._send({ jsonrpc: "2.0", method: "initialized", params: {} });
      this.ready = true;
    } catch (err) {
      this._detachProc(proc);
      this._cleanupProc(proc, rl);
      throw err;
    }
  }

  _send(obj) {
    if (!this.proc?.stdin?.writable) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + "\n"); return true; } catch { return false; }
  }

  _rawRequest(method, params, timeoutMs) {
    if (this._closed) return Promise.reject(new Error("AppServerClient is closed"));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._pending.delete(id); reject(new Error(`RPC timeout (${timeoutMs}ms) on ${method}`)); }, timeoutMs);
      this._pending.set(id, { method, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      if (!this._send({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(new Error(`codex app-server stdin is not writable for ${method}`));
      }
    });
  }

  async _handleToolCall(id, params) {
    try {
      const res = this.onToolCall ? await this.onToolCall(params) : { text: "No tool handler", success: false };
      const contentItems = Array.isArray(res?.contentItems)
        ? res.contentItems
        : [{ type: "inputText", text: typeof res === "string" ? res : String(res?.text ?? JSON.stringify(res ?? {})) }];
      this._send({ jsonrpc: "2.0", id, result: { contentItems, success: res?.success !== false } });
    } catch (err) {
      this._send({ jsonrpc: "2.0", id, result: { contentItems: [{ type: "inputText", text: `Error: ${err?.message || String(err)}` }], success: false } });
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id != null && typeof msg.method === "string") {
      if (msg.method === "item/tool/call") void this._handleToolCall(msg.id, msg.params);
      else this._send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported server request: ${msg.method}` } });
      return;
    }
    if (msg.id != null) {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      if (!msg.error) return p.resolve(msg.result);
      const err = Object.assign(new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`), { rpcError: msg.error, code: msg.error.code });
      return p.reject(err);
    }
    if (typeof msg.method === "string") {
      this.emit("notification", msg);
      if (msg.method !== "error" || this.listenerCount("error") > 0) this.emit(msg.method, msg.params);
    }
  }

  async request(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    await this.ensureReady();
    return this._rawRequest(method, params, timeoutMs);
  }

  async _openThread(method, params) {
    const res = await this.request(method, omitEmpty(params));
    const threadId = res.thread?.id || res.threadId;
    this.loadedThreads.add(threadId);
    return { threadId, model: res.model || params.model || null, reasoningEffort: res.reasoningEffort ?? null, sandbox: res.sandbox, raw: res };
  }

  startThread({ cwd, sandbox = "read-only", model = null, developerInstructions = null, dynamicTools = null, approvalPolicy = "never", config = null, ephemeral = false } = {}) {
    return this._openThread("thread/start", { cwd, sandbox, approvalPolicy, model, developerInstructions, dynamicTools, config, ...(ephemeral ? { ephemeral: true } : {}) });
  }
  forkThread({ threadId, cwd = null, sandbox = null, model = null, developerInstructions = null, approvalPolicy = "never" }) {
    return this._openThread("thread/fork", { threadId, cwd, sandbox, model, developerInstructions, approvalPolicy });
  }
  async resumeThread({ threadId, cwd = null, sandbox = null, model = null, developerInstructions = null, approvalPolicy = "never", forceModelSwap = false }) {
    if (this.loadedThreads.has(threadId) && !forceModelSwap) return { threadId, reused: true };
    return { ...(await this._openThread("thread/resume", { threadId, cwd, sandbox, model, developerInstructions, approvalPolicy })), reused: false };
  }
  async deleteThread(threadId) {
    const res = await this.request("thread/delete", { threadId }, 15_000);
    this.loadedThreads.delete(threadId);
    return res;
  }
  async startTurn({ threadId, text, input = null, model = null, effort = null, sandboxPolicy = null, approvalPolicy = null }) {
    const resolvedEffort = effort ? resolveCodexEffort(effort, model, { codexHome: this.codexHome }) : effort;
    const res = await this.request("turn/start", omitEmpty({ threadId, input: input || [{ type: "text", text }], model, effort: resolvedEffort, sandboxPolicy, approvalPolicy }));
    return { turnId: res.turn?.id, turn: res.turn };
  }
  steerTurn({ threadId, expectedTurnId, text, input = null }) {
    return this.request("turn/steer", { threadId, expectedTurnId, input: input || [{ type: "text", text }] });
  }
  interruptTurn({ threadId, turnId }) {
    return this.request("turn/interrupt", { threadId, turnId }, 15_000);
  }

  async listModels({ all = false, codexHome = this.codexHome } = {}) {
    const local = listLocalModels({ codexHome });
    const bySlug = new Map(local.models.map((m) => [m.slug, { ...m }]));
    try {
      const live = await this.request("model/list", { includeHidden: Boolean(all), limit: 50 }, 10_000);
      for (const m of live?.data || []) {
        const slug = m.model || m.id;
        if (!slug) continue;
        const levels = (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort).filter(Boolean);
        const cur = bySlug.get(slug);
        bySlug.set(slug, {
          slug, displayName: cur?.displayName || m.displayName || slug, description: cur?.description || m.description || "",
          isGroup: cur?.isGroup ?? /^(?:auto|group)\//.test(slug),
          isDefault: local.defaultModel ? local.defaultModel === slug : Boolean(m.isDefault),
          reasoningLevels: levels.length ? levels : (cur?.reasoningLevels || []),
        });
      }
    } catch { /* fall back to local catalog */ }
    let rateLimits = null;
    let quotaNote = null;
    try { rateLimits = (await this.request("account/rateLimits/read", {}, 3_000))?.rateLimits ?? null; }
    catch (err) {
      const firstLine = String(err.message || "unavailable").split(/\r?\n/)[0].slice(0, 120);
      quotaNote = `rateLimits unavailable (${firstLine})`;
    }
    return { defaultModel: local.defaultModel, models: [...bySlug.values()], rateLimits, quotaNote };
  }

  async close() {
    this._closed = true;
    const prev = this._detachProc();
    for (const p of this._pending.values()) p.reject(new Error("AppServerClient closed"));
    this._pending.clear();
    if (prev) this._cleanupProc(prev.proc, prev.rl);
  }
}
