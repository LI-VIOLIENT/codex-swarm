import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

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

const QUOTA_CODES = new Set(["rateLimitExceeded", "usageLimitExceeded"]);
const TRANSIENT_CODES = new Set(["serverOverloaded", "flexUnavailable", "internalServerError", "policyCapacityUnavailable"]);
const HTTP_KEYS = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"]);
const OPT_OUT_NOTIFICATIONS = [
  "mcpServer/startupStatus/updated", "hook/started", "hook/completed",
  "turn/moderationMetadata", "thread/readState/changed", "deprecationNotice", "remoteControl/status/changed",
];

const omitEmpty = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && v !== ""));
const childEnv = () => ({ ...process.env, PATH: [...new Set([...BIN_DIRS, "/usr/bin", "/bin", ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean))].join(path.delimiter) });

export function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const hit = BIN_DIRS.map((d) => path.join(d, "codex")).find((c) => fs.existsSync(c));
  if (hit) return hit;
  const which = spawnSync("which", ["codex"], { encoding: "utf8", env: childEnv() });
  return which.status === 0 && which.stdout.trim() ? which.stdout.trim().split(/\r?\n/)[0] : "codex";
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
      models.push({ slug, displayName, description, isGroup: /^(?:auto|group)\//.test(slug) || /routing group/i.test(`${displayName} ${description}`), isDefault: defaultModel === slug, reasoningLevels });
    }
  } catch { /* missing or malformed catalog */ }
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ slug: defaultModel, displayName: defaultModel, description: "Default Codex model", isGroup: /^(?:auto|group)\//.test(defaultModel), isDefault: true, reasoningLevels: [] });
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

export function classifyTurnError(turnError) {
  const message = typeof turnError === "string" ? turnError : String(turnError?.message || turnError?.additionalDetails || "Turn failed");
  const info = turnError && typeof turnError === "object" ? turnError.codexErrorInfo : null;

  if (typeof info === "string" && info !== "other") {
    if (QUOTA_CODES.has(info)) return { retryable: true, kind: "quota", code: info, message };
    if (TRANSIENT_CODES.has(info)) return { retryable: true, kind: "transient", code: info, message };
    return { retryable: false, kind: "permanent", code: info, message };
  }
  if (info && typeof info === "object") {
    const key = Object.keys(info)[0] || "unknown";
    if (!HTTP_KEYS.has(key)) return { retryable: false, kind: "permanent", code: key, message };
    const status = info[key]?.httpStatusCode ?? null;
    const code = status != null ? `${key}:${status}` : key;
    if (status === 429) return { retryable: true, kind: "quota", code, message };
    if (status == null || status === 408 || status >= 500) return { retryable: true, kind: "transient", code, message };
    return { retryable: false, kind: "permanent", code, message };
  }
  const hay = `${message} ${turnError?.additionalDetails || ""}`;
  if (/rate\s*limit|usage\s*limit|too\s*many\s*requests|\b429\b/i.test(hay)) return { retryable: true, kind: "quota", code: "rate_limit", message };
  if (/overloaded|temporar(?:y|ily)|timeout|timed\s*out|econnreset|etimedout|socket\s*hang\s*up|stream\s*disconnected|\beof\b|\b50[0234]\b/i.test(hay)) {
    return { retryable: true, kind: "transient", code: "transient_network", message };
  }
  return { retryable: false, kind: "permanent", code: "other", message };
}

export function toSandboxPolicy(sandboxMode, cwd = null) {
  if (sandboxMode === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandboxMode === "workspace-write") return { type: "workspaceWrite", writableRoots: cwd ? [path.resolve(cwd)] : [], networkAccess: false };
  return { type: "readOnly", networkAccess: false };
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
        clientInfo: { name: "codex-swarm", version: "0.5.0" },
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

  startThread({ cwd, sandbox = "read-only", model = null, developerInstructions = null, dynamicTools = null, approvalPolicy = "never", config = null } = {}) {
    return this._openThread("thread/start", { cwd, sandbox, approvalPolicy, model, developerInstructions, dynamicTools, config });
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
    const res = await this.request("turn/start", omitEmpty({ threadId, input: input || [{ type: "text", text }], model, effort, sandboxPolicy, approvalPolicy }));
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
    catch (err) { quotaNote = `rateLimits unavailable (${err.message})`; }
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
