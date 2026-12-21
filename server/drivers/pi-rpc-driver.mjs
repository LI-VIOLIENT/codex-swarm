import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeEffortForHarness, resolveBinary } from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PI_BOARD_EXT_PATH = path.resolve(__dirname, "pi-board-ext.mjs");

function normalizePiUsage(u) {
  if (!u || typeof u !== "object") return null;
  const rawInput = Number(u.input || u.inputTokens || 0);
  const cacheRead = Number(u.cacheRead || u.cachedInputTokens || 0);
  const cacheWrite = Number(u.cacheWrite || 0);
  const inputTokens = rawInput + cacheRead + cacheWrite;
  const outputTokens = Number(u.output || u.outputTokens || 0);
  const totalTokens = Number(u.totalTokens || (inputTokens + outputTokens));
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return null;
  return {
    inputTokens,
    cachedInputTokens: cacheRead,
    outputTokens,
    reasoningOutputTokens: Number(u.reasoningOutputTokens || 0),
    totalTokens,
  };
}

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function buildPiRpcArgs({
  harness,
  sessionDir,
  sandbox,
  model,
  effort,
  pure,
  resumeSession,
  forkSession,
  instructions,
  hasBridge,
}) {
  const isOmp = harness === "omp";
  const args = isOmp ? ["--mode=rpc", "--no-ui"] : ["--mode", "rpc"];

  // Sandbox / tool restriction
  if (sandbox === "read-only") {
    if (isOmp) args.push("--tools=read,grep,glob");
    else args.push("--tools", "read,grep,find,ls");
  }

  // Model & thinking level
  if (model) {
    if (isOmp) args.push(`--model=${model}`);
    else args.push("--model", String(model));
  }
  const thinking = normalizeEffortForHarness(harness, effort);
  if (thinking) {
    if (isOmp) args.push(`--thinking=${thinking}`);
    else args.push("--thinking", thinking);
  }

  // Pure zero-memory mode vs persistent collaborative session
  if (pure) {
    if (isOmp) {
      args.push("--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-pty");
    } else {
      args.push("--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-approve");
    }
  } else {
    if (sessionDir) {
      fs.mkdirSync(sessionDir, { recursive: true });
      if (isOmp) args.push(`--session-dir=${sessionDir}`);
      else args.push("--session-dir", sessionDir);
    }
    if (hasBridge) {
      // Load ONLY our board bridge extension to avoid noisy interactive extensions in headless RPC mode.
      args.push("--no-extensions", "-e", PI_BOARD_EXT_PATH);
    } else {
      args.push("--no-extensions");
    }
    if (resumeSession) {
      if (isOmp) {
        args.push(`--resume=${resumeSession}`);
      } else if (forkSession) {
        args.push("--fork", resumeSession);
      } else {
        args.push("--session", resumeSession);
      }
    }
  }

  if (instructions) {
    if (isOmp) args.push(`--append-system-prompt=${instructions}`);
    else args.push("--append-system-prompt", instructions);
  }

  return args;
}

class RpcWorkerProc {
  constructor({ harness, bin, args, cwd, env }) {
    this.harness = harness;
    this.bin = bin;
    this.args = args;
    this.cwd = cwd;
    this.child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.stderr = "";
    this.reqSeq = 0;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.onNotification = null;
    this.closed = false;
    this.readyPromise = harness === "omp"
      ? new Promise((resolve) => {
          this._resolveReady = resolve;
          const t = setTimeout(resolve, 8000);
          t.unref?.();
        })
      : Promise.resolve();

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) !== -1; ) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        this.#handleMessage(msg);
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
      if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000);
    });
    this.child.on("close", (code, sig) => {
      this.closed = true;
      this._resolveReady?.();
      const err = new Error(`${this.harness} rpc exited (${code ?? sig ?? "closed"})${this.stderr.trim() ? `: ${this.stderr.trim().slice(0, 300)}` : ""}`);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      try { this.onNotification?.({ type: "_exit", code, signal: sig, stderr: this.stderr }); } catch {}
    });
    this.child.on("error", (err) => {
      this.closed = true;
      this._resolveReady?.();
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      try { this.onNotification?.({ type: "_exit", error: err }); } catch {}
    });
  }

  #handleMessage(msg) {
    if (msg.type === "ready") {
      this._resolveReady?.();
      return;
    }
    if (msg.type === "response" && msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg);
      return;
    }
    try { this.onNotification?.(msg); } catch {}
  }

  request(payload, timeoutMs = 15_000) {
    if (this.closed || !this.child.stdin?.writable) {
      const detail = this.stderr.trim().slice(0, 300);
      return Promise.reject(new Error(`${this.harness} rpc process is closed${detail ? `: ${detail}` : "."}`));
    }
    const id = `r${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.harness} rpc "${payload.type}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.child.stdin.end(); } catch {}
    try { this.child.kill("SIGTERM"); } catch {}
    const t = setTimeout(() => {
      try { this.child.kill("SIGKILL"); } catch {}
    }, 1500);
    t.unref?.();
  }
}

/**
 * Shared JSONL RPC driver powering BOTH Pi (`pi --mode rpc`) and
 * Oh My Pi (`omp --mode=rpc --no-ui`) workers.
 */
export class PiRpcDriver {
  constructor(harness, opts = {}) {
    if (harness !== "pi" && harness !== "omp") throw new Error(`Unsupported PiRpcDriver harness "${harness}".`);
    this.harness = harness;
    const explicit = harness === "omp" ? opts.ompBin : opts.piBin;
    const envVar = harness === "omp" ? "OMP_BIN" : "PI_BIN";
    this.bin = resolveBinary(harness, { explicit, envVar });
    this.procs = new Map(); // workerKey -> RpcWorkerProc
    this.activeTurns = new Map(); // workerKey -> { proc, finish, aborted }
  }

  async listModels({ all = false } = {}) {
    const args = this.harness === "omp"
      ? ["--mode=rpc", "--no-ui", "--no-session", "--no-extensions"]
      : ["--mode", "rpc", "--no-session", "--no-extensions"];
    const proc = new RpcWorkerProc({ harness: this.harness, bin: this.bin, args, cwd: process.cwd(), env: { ...process.env } });
    try {
      await proc.readyPromise;
      const [stateRes, modelsRes] = await Promise.all([
        proc.request({ type: "get_state" }, 8_000).catch(() => null),
        proc.request({ type: "get_available_models" }, 8_000).catch(() => null),
      ]);
      const defModelObj = stateRes?.data?.model || null;
      const defModel = defModelObj?.provider && defModelObj?.id
        ? `${defModelObj.provider}/${defModelObj.id}`
        : (defModelObj?.id || null);
      const rawModels = Array.isArray(modelsRes?.data?.models) ? modelsRes.data.models : [];
      const allModels = rawModels.map((m) => {
        const slug = m.provider ? `${m.provider}/${m.id}` : m.id;
        return {
          slug,
          id: m.id,
          provider: m.provider || null,
          name: m.name || m.id,
          isDefault: Boolean(defModel && (m.id === defModel || slug === defModel || m.id === defModelObj?.id)),
          reasoningLevels: m.reasoning ? ["low", "medium", "high", "xhigh", "max"] : [],
        };
      });
      let models = allModels;
      if (!all && allModels.length > 25) {
        const defProv = defModelObj?.provider || null;
        const prioritized = [
          ...allModels.filter((m) => m.isDefault),
          ...allModels.filter((m) => !m.isDefault && defProv && m.provider === defProv),
          ...allModels.filter((m) => !m.isDefault && (!defProv || m.provider !== defProv) && /claude|gpt|gemini|deepseek|o3|o4/i.test(m.slug)),
        ];
        const seen = new Set();
        models = [];
        for (const m of prioritized) {
          if (seen.has(m.slug)) continue;
          seen.add(m.slug);
          models.push(m);
          if (models.length >= 20) break;
        }
      }
      return { harness: this.harness, defaultModel: defModel, models, totalAvailable: allModels.length };
    } catch (err) {
      return { harness: this.harness, defaultModel: null, models: [], error: err.message };
    } finally {
      proc.close();
    }
  }

  async steer(workerKey, text) {
    const active = this.activeTurns.get(workerKey);
    if (!active || active.proc.closed) return false;
    try {
      const res = await active.proc.request({ type: "steer", message: String(text || "") }, 5_000);
      return Boolean(res?.success);
    } catch {
      return false;
    }
  }

  async interrupt(workerKey) {
    const active = this.activeTurns.get(workerKey);
    const proc = active?.proc || this.procs.get(workerKey);
    if (!proc || proc.closed) return false;
    if (active) active.aborted = true;
    try {
      await proc.request({ type: "abort" }, 3_000).catch(() => {});
    } catch {}
    if (active) {
      const t = setTimeout(() => {
        if (this.activeTurns.get(workerKey) === active) {
          proc.close();
          active.finish({ status: "interrupted", error: null });
        }
      }, 1500);
      t.unref?.();
    }
    return true;
  }

  resetWorkerProcess(workerKey) {
    const proc = this.procs.get(workerKey);
    if (proc) {
      this.procs.delete(workerKey);
      proc.close();
    }
  }

  cleanupWorker(workerKey) {
    const active = this.activeTurns.get(workerKey);
    if (active) {
      active.aborted = true;
      active.finish({ status: "interrupted", error: null });
    }
    this.resetWorkerProcess(workerKey);
  }

  async _ensureProc({
    workerKey,
    sessionDir,
    workerName,
    cwd,
    sandbox,
    model,
    effort,
    pure,
    threadId,
    forkParentThreadId,
    modelReset,
    instructions,
    bridgeSocketPath,
    bridgeToken,
  }) {
    if (pure || modelReset) this.resetWorkerProcess(workerKey);
    const existing = this.procs.get(workerKey);
    if (existing && !existing.closed) return { proc: existing, fresh: false };

    let resumeSession = null;
    let forkSession = false;
    if (!pure) {
      if (threadId) {
        resumeSession = threadId;
      } else if (forkParentThreadId) {
        if (this.harness === "omp" && fs.existsSync(forkParentThreadId)) {
          // Clone parent's OMP session file so forking never mutates parent history.
          fs.mkdirSync(sessionDir, { recursive: true });
          const forkedFile = path.join(sessionDir, `fork-${workerName}-${crypto.randomBytes(4).toString("hex")}.jsonl`);
          fs.copyFileSync(forkParentThreadId, forkedFile);
          resumeSession = forkedFile;
        } else {
          resumeSession = forkParentThreadId;
          forkSession = this.harness === "pi";
        }
      }
    }

    const env = { ...process.env };
    const hasBridge = !pure && Boolean(bridgeSocketPath && bridgeToken);
    if (hasBridge) {
      env.SWARM_BRIDGE_SOCK = bridgeSocketPath;
      env.SWARM_BRIDGE_TOKEN = bridgeToken;
    }

    const args = buildPiRpcArgs({
      harness: this.harness,
      sessionDir: pure ? null : sessionDir,
      sandbox,
      model,
      effort,
      pure,
      resumeSession,
      forkSession,
      instructions,
      hasBridge,
    });

    const proc = new RpcWorkerProc({ harness: this.harness, bin: this.bin, args, cwd, env });
    if (!pure) this.procs.set(workerKey, proc);
    await proc.readyPromise;
    return { proc, fresh: true };
  }

  async runTurn({
    workerKey,
    sessionDir,
    workerName,
    cwd,
    sandbox,
    model,
    effort,
    pure,
    prompt,
    instructions,
    threadId,
    forkParentThreadId,
    modelReset,
    bridgeSocketPath,
    bridgeToken,
    signal,
    onEvent,
  }) {
    const harnessSessionDir = path.join(sessionDir, `sessions-${this.harness}`);
    const { proc } = await this._ensureProc({
      workerKey,
      sessionDir: harnessSessionDir,
      workerName,
      cwd,
      sandbox,
      model,
      effort,
      pure,
      threadId,
      forkParentThreadId,
      modelReset,
      instructions,
      bridgeSocketPath,
      bridgeToken,
    });

    const emit = (ev) => {
      try { onEvent?.(ev); } catch {}
    };

    let finalSessionRef = threadId || null;
    let resolvedModel = model || null;

    // Fetch live state to capture sessionFile / sessionId & active model.
    try {
      const st = await proc.request({ type: "get_state" }, 8_000);
      if (st?.success && st.data) {
        const ref = st.data.sessionFile || st.data.sessionId || null;
        if (ref && ref !== finalSessionRef) {
          finalSessionRef = ref;
          emit({ type: "threadStarted", threadId: finalSessionRef });
        }
        const mObj = st.data.model;
        if (mObj?.id) {
          resolvedModel = mObj.provider ? `${mObj.provider}/${mObj.id}` : mObj.id;
          emit({ type: "resolvedModel", model: resolvedModel });
        }
      }
    } catch {}

    let finalAnswer = "";
    let lastAssistantText = "";
    let usage = null;
    let stepUsageCounted = false;
    let turnError = null;
    const activeTools = new Map();

    const addUsage = (delta) => {
      if (!delta) return;
      if (!usage) {
        usage = { ...delta };
      } else {
        usage = {
          inputTokens: usage.inputTokens + delta.inputTokens,
          cachedInputTokens: usage.cachedInputTokens + delta.cachedInputTokens,
          outputTokens: usage.outputTokens + delta.outputTokens,
          reasoningOutputTokens: usage.reasoningOutputTokens + delta.reasoningOutputTokens,
          totalTokens: usage.totalTokens + delta.totalTokens,
        };
      }
      emit({ type: "usage", usage });
    };

    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    let finished = false;
    const active = {
      proc,
      aborted: false,
      finish: (res) => {
        if (finished) return;
        finished = true;
        resolveDone(res);
      },
    };
    this.activeTurns.set(workerKey, active);

    const onAbort = () => { void this.interrupt(workerKey); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    proc.onNotification = (msg) => {
      if (finished) return;

      if (msg.type === "_exit") {
        if (this.procs.get(workerKey) === proc) this.procs.delete(workerKey);
        if (active.aborted || signal?.aborted) {
          active.finish({ status: "interrupted", error: null });
        } else {
          const detail = msg.error?.message || msg.stderr?.trim() || `${this.harness} rpc disconnected (code=${msg.code ?? "null"})`;
          active.finish({ status: "failed", error: { message: detail } });
        }
        return;
      }

      if (msg.type === "message_update" && msg.assistantMessageEvent) {
        const ae = msg.assistantMessageEvent;
        if (ae.type === "text_delta" && typeof ae.delta === "string") {
          emit({ type: "delta", itemId: `pi-${ae.contentIndex ?? 0}`, delta: ae.delta });
        } else if (ae.type === "text_end" && typeof ae.content === "string" && ae.content.trim()) {
          lastAssistantText = ae.content;
        }
        return;
      }

      if (msg.type === "turn_start") {
        stepUsageCounted = false;
        return;
      }

      if (msg.type === "tool_execution_start") {
        const toolName = String(msg.toolName || msg.name || "");
        const args = msg.args || msg.arguments || {};
        activeTools.set(msg.toolCallId || toolName, { toolName, args });
        if (toolName === "bash") {
          emit({ type: "item", phase: "started", item: { type: "commandExecution", command: String(args.command || "") } });
        } else if (/^(edit|write|ast_edit)$/i.test(toolName)) {
          const fp = args.path || args.file || "";
          emit({
            type: "item",
            phase: "started",
            item: { type: "fileChange", status: "in_progress", changes: fp ? [{ path: fp, kind: toolName.toLowerCase(), diff: "" }] : [] },
          });
        } else {
          emit({ type: "item", phase: "started", item: { type: "dynamicToolCall", tool: toolName, arguments: args } });
        }
        return;
      }

      if (msg.type === "tool_execution_end") {
        const key = msg.toolCallId || String(msg.toolName || msg.name || "");
        const call = activeTools.get(key) || { toolName: String(msg.toolName || msg.name || ""), args: {} };
        activeTools.delete(key);
        const toolName = call.toolName;
        const isErr = Boolean(msg.isError);
        const outText = typeof msg.result === "string"
          ? msg.result
          : Array.isArray(msg.result?.content)
            ? msg.result.content.map((c) => c?.text || "").join("\n")
            : JSON.stringify(msg.result ?? "");
        if (toolName === "bash") {
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "commandExecution",
              command: String(call.args?.command || ""),
              status: isErr ? "failed" : "completed",
              exitCode: isErr ? 1 : 0,
              aggregatedOutput: outText,
            },
          });
        } else if (/^(edit|write|ast_edit)$/i.test(toolName)) {
          const fp = call.args?.path || call.args?.file || "";
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "fileChange",
              status: isErr ? "failed" : "completed",
              changes: fp ? [{ path: fp, kind: toolName.toLowerCase(), diff: outText.slice(0, 2000) }] : [],
            },
          });
        } else if (["post_message", "read_board", "swarm"].includes(toolName)) {
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "dynamicToolCall",
              tool: toolName,
              arguments: call.args,
              status: isErr ? "failed" : "completed",
              success: !isErr,
              contentItems: [{ type: "text", text: outText.slice(0, 1000) }],
            },
          });
        } else {
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "dynamicToolCall",
              tool: toolName,
              arguments: call.args,
              status: isErr ? "failed" : "completed",
              success: !isErr,
              contentItems: [{ type: "text", text: outText.slice(0, 400) }],
            },
          });
        }
        return;
      }

      if ((msg.type === "message_end" || msg.type === "turn_end") && msg.message?.role === "assistant") {
        const m = msg.message;
        const normUsage = normalizePiUsage(m.usage);
        if (msg.type === "message_end") {
          if (normUsage) {
            addUsage(normUsage);
            stepUsageCounted = true;
          }
        } else {
          if (normUsage && !stepUsageCounted) addUsage(normUsage);
          stepUsageCounted = false;
        }
        const txt = extractMessageText(m);
        if (txt.trim()) {
          lastAssistantText = txt;
          finalAnswer = txt;
          if (msg.type === "message_end") {
            emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: txt, phase: "final_answer" } });
          }
        }
        if (m.stopReason === "error") {
          turnError = { message: String(m.errorMessage || `${this.harness} model error`), code: `${this.harness}_error` };
        } else if (m.stopReason === "aborted") {
          active.aborted = true;
        }
        return;
      }

      if (msg.type === "agent_end") {
        if (!finalAnswer && Array.isArray(msg.messages)) {
          const lastAsst = [...msg.messages].reverse().find((m) => m?.role === "assistant");
          if (lastAsst) {
            const txt = extractMessageText(lastAsst);
            if (txt.trim()) finalAnswer = txt;
            if (lastAsst.stopReason === "error" && !turnError) {
              turnError = { message: String(lastAsst.errorMessage || `${this.harness} model error`), code: `${this.harness}_error` };
            }
            const u = normalizePiUsage(lastAsst.usage);
            if (u && !usage) {
              usage = u;
              emit({ type: "usage", usage: u });
            }
          }
        }
        if (active.aborted || signal?.aborted) {
          active.finish({ status: "interrupted", error: null });
        } else if (turnError) {
          active.finish({ status: "failed", error: turnError });
        } else {
          active.finish({ status: "completed", error: null });
        }
        return;
      }

      if (msg.type === "prompt_result" && msg.status && msg.status !== "completed" && msg.status !== "ok") {
        if (active.aborted || signal?.aborted) active.finish({ status: "interrupted", error: null });
        else active.finish({ status: "failed", error: turnError || { message: `${this.harness} prompt_result status=${msg.status}` } });
      }
    };

    try {
      const promptRes = await proc.request({ type: "prompt", message: String(prompt || "") }, 15_000);
      if (!promptRes?.success) {
        active.finish({
          status: "failed",
          error: { message: promptRes?.error || `${this.harness} prompt rejected` },
        });
      }
    } catch (err) {
      active.finish({
        status: active.aborted || signal?.aborted ? "interrupted" : "failed",
        error: { message: err.message },
      });
    }

    const completed = await donePromise;
    signal?.removeEventListener("abort", onAbort);
    if (this.activeTurns.get(workerKey) === active) this.activeTurns.delete(workerKey);
    proc.onNotification = null;

    if (pure) {
      proc.close();
    } else if (!proc.closed && !finalSessionRef) {
      try {
        const st = await proc.request({ type: "get_state" }, 4_000);
        const ref = st?.data?.sessionFile || st?.data?.sessionId || null;
        if (ref) {
          finalSessionRef = ref;
          emit({ type: "threadStarted", threadId: finalSessionRef });
        }
      } catch {}
    }

    return {
      status: completed.status || "failed",
      error: completed.error || null,
      finalAnswer: finalAnswer || lastAssistantText,
      threadId: finalSessionRef,
      resolvedModel,
      usage,
    };
  }

  async close() {
    for (const key of [...this.activeTurns.keys()]) {
      const a = this.activeTurns.get(key);
      a.aborted = true;
      a.finish({ status: "interrupted", error: null });
    }
    this.activeTurns.clear();
    for (const proc of this.procs.values()) proc.close();
    this.procs.clear();
  }
}
