import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeEffortForHarness, resolveBinary } from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_MCP_PATH = path.resolve(__dirname, "..", "bridge-mcp.mjs");

const CLAUDE_MEM_READ_TOOLS = Object.freeze([
  "mcp__plugin_claude-mem_mcp-search__search",
  "mcp__plugin_claude-mem_mcp-search__timeline",
  "mcp__plugin_claude-mem_mcp-search__get_observations",
  "mcp__plugin_claude-mem_mcp-search__smart_search",
  "mcp__plugin_claude-mem_mcp-search__smart_outline",
  "mcp__plugin_claude-mem_mcp-search__smart_unfold",
  "mcp__plugin_claude-mem_mcp-search__work_state_read",
  "mcp__claude-mem__search",
  "mcp__claude-mem__timeline",
  "mcp__claude-mem__get_observations",
  "mcp__claude-mem__smart_search",
  "mcp__claude-mem__smart_outline",
  "mcp__claude-mem__smart_unfold",
  "mcp__claude-mem__work_state_read",
]);

function readLocalClaudeSettings() {
  try {
    const p = path.join(os.homedir(), ".claude", "settings.json");
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

const CLAUDE_MODELS = Object.freeze([
  { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isDefault: true, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isDefault: false, reasoningLevels: ["low", "medium", "high"] },
  { slug: "sonnet", name: "Sonnet alias", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "opus", name: "Opus alias", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "haiku", name: "Haiku alias", isDefault: false, reasoningLevels: ["low", "medium", "high"] },
]);

function normalizeClaudeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const rawInput = Number(u.input_tokens || 0);
  const cacheRead = Number(u.cache_read_input_tokens || 0);
  const cacheCreate = Number(u.cache_creation_input_tokens || 0);
  const inputTokens = rawInput + cacheRead + cacheCreate;
  const outputTokens = Number(u.output_tokens || 0);
  const reasoningOutputTokens = Number(u.output_tokens_details?.thinking_tokens || 0);
  return {
    inputTokens,
    cachedInputTokens: cacheRead,
    outputTokens,
    reasoningOutputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function writeBridgeMcpConfig({ sessionDir, workerName, socketPath, token }) {
  const dir = path.join(sessionDir, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, `${workerName}.mcp.json`);
  const payload = {
    mcpServers: {
      swarm: {
        command: process.execPath,
        args: [BRIDGE_MCP_PATH],
        env: {
          SWARM_BRIDGE_SOCK: socketPath,
          SWARM_BRIDGE_TOKEN: token,
        },
      },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return cfgPath;
}

function buildClaudeArgs({
  sandbox,
  model,
  effort,
  pure,
  resumeSessionId,
  forkSession,
  instructions,
  mcpConfigPath,
}) {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];

  // Sandbox / permission mapping
  if (sandbox === "read-only") {
    // Use dontAsk + explicit read-only allowlist (plan mode blocks MCP board tools in Claude Code 2.1+).
    const allowed = ["Read", "Glob", "Grep", "LS"];
    if (!pure && mcpConfigPath) {
      allowed.push("mcp__swarm__post_message", "mcp__swarm__read_board", "mcp__swarm__swarm");
    }
    if (!pure) {
      allowed.push(...CLAUDE_MEM_READ_TOOLS);
    }
    args.push(
      "--permission-mode", "dontAsk",
      "--disallowedTools", "Edit,Write,NotebookEdit,MultiEdit,Bash",
      "--allowedTools", allowed.join(",")
    );
  } else if (sandbox === "danger-full-access") {
    args.push("--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions");
  } else {
    // workspace-write: allow edits + shell test/build execution without blocking headless -p runs.
    const allowed = ["Bash", "Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS"];
    if (!pure && mcpConfigPath) {
      allowed.push("mcp__swarm__post_message", "mcp__swarm__read_board", "mcp__swarm__swarm");
    }
    if (!pure) {
      allowed.push(...CLAUDE_MEM_READ_TOOLS);
    }
    args.push("--permission-mode", "acceptEdits", "--allowedTools", allowed.join(","));
  }

  // Model & reasoning effort
  if (model) args.push("--model", String(model));
  const normEffort = normalizeEffortForHarness("claude", effort);
  if (normEffort) args.push("--effort", normEffort);

  // Pure zero-memory mode vs persistent collaborative session
  if (pure) {
    args.push("--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands");
    // --bare skips OAuth/keychain and requires ANTHROPIC_API_KEY; only add when API key is present.
    if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()) {
      args.push("--bare");
    }
  } else {
    if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
    if (resumeSessionId) {
      args.push("--resume", resumeSessionId);
      if (forkSession) args.push("--fork-session");
    }
  }

  if (instructions) {
    args.push("--append-system-prompt", instructions);
  }
  return args;
}

export class ClaudeDriver {
  constructor(opts = {}) {
    this.harness = "claude";
    this.bin = resolveBinary("claude", { explicit: opts.claudeBin, envVar: "CLAUDE_BIN" });
    this.activeProcs = new Map(); // workerKey -> { child, settled }
  }

  listModels({ all = false } = {}) {
    const cfg = readLocalClaudeSettings();
    const configuredDefault = typeof cfg?.model === "string" && cfg.model.trim() ? cfg.model.trim() : null;
    const seen = new Set();
    const models = [];
    const pushModel = (m) => {
      if (!m?.slug || seen.has(m.slug)) return;
      seen.add(m.slug);
      models.push(m);
    };
    if (configuredDefault) {
      pushModel({
        slug: configuredDefault,
        name: configuredDefault,
        isDefault: true,
        reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
      });
    }
    const pickerOpts = Array.isArray(cfg?.modelPicker?.options) ? cfg.modelPicker.options : [];
    const pickerCap = all ? pickerOpts.length : 8;
    for (const opt of pickerOpts.slice(0, pickerCap)) {
      const slug = typeof opt?.model === "string" ? opt.model.trim() : "";
      if (!slug || ["opus", "sonnet", "haiku"].includes(slug)) continue;
      pushModel({
        slug,
        name: opt.label || slug,
        isDefault: configuredDefault === slug,
        reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
      });
    }
    for (const m of CLAUDE_MODELS) {
      pushModel({ ...m, isDefault: configuredDefault ? m.slug === configuredDefault : m.isDefault });
    }
    return {
      harness: "claude",
      defaultModel: configuredDefault || "claude-sonnet-4-6",
      models,
    };
  }

  steer(workerKey, text) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry || entry.settled || !entry.child?.stdin?.writable) return false;
    try {
      const frame = JSON.stringify({
        type: "user",
        message: { role: "user", content: String(text || "") },
      });
      entry.child.stdin.write(frame + "\n");
      return true;
    } catch {
      return false;
    }
  }

  interrupt(workerKey) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry || entry.settled) return false;
    entry.interrupted = true;
    try { entry.child.kill("SIGINT"); } catch {}
    const t = setTimeout(() => {
      try { if (!entry.settled) entry.child.kill("SIGKILL"); } catch {}
    }, 1500);
    t.unref?.();
    return true;
  }

  cleanupWorker(workerKey, { sessionDir, workerName } = {}) {
    this.interrupt(workerKey);
    if (sessionDir && workerName) {
      try { fs.unlinkSync(path.join(sessionDir, "bridge", `${workerName}.mcp.json`)); } catch {}
    }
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
    bridgeSocketPath,
    bridgeToken,
    signal,
    onEvent,
  }) {
    const isFork = !pure && !threadId && Boolean(forkParentThreadId);
    const resumeSessionId = pure ? null : (threadId || forkParentThreadId || null);
    const mcpConfigPath = !pure && bridgeSocketPath && bridgeToken
      ? writeBridgeMcpConfig({ sessionDir, workerName, socketPath: bridgeSocketPath, token: bridgeToken })
      : null;

    const args = buildClaudeArgs({
      sandbox,
      model,
      effort,
      pure,
      resumeSessionId,
      forkSession: isFork,
      instructions: (!resumeSessionId || isFork || pure) ? instructions : null,
      mcpConfigPath,
    });

    const child = spawn(this.bin, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // Keep the 3 lightweight swarm MCP tools eagerly loaded so Claude never
        // invokes ToolSearch mid-session and busts prompt cache at high context.
        ENABLE_TOOL_SEARCH: "false",
      },
    });

    const entry = { child, settled: false, interrupted: false };
    this.activeProcs.set(workerKey, entry);

    let buf = "";
    let stderr = "";
    let finalSessionId = threadId || null;
    let resolvedModel = model || null;
    let finalAnswer = "";
    let lastAssistantText = "";
    let usage = null;
    let resultError = null;
    let sawResult = false;
    const toolCalls = new Map(); // tool_use id -> { name, input }

    const emit = (ev) => {
      try { onEvent?.(ev); } catch {}
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }

      if (msg.session_id && msg.session_id !== finalSessionId) {
        finalSessionId = msg.session_id;
        emit({ type: "threadStarted", threadId: finalSessionId, model: msg.model || resolvedModel });
      }

      if (msg.type === "system" && msg.subtype === "init") {
        if (msg.model) {
          resolvedModel = msg.model;
          emit({ type: "resolvedModel", model: resolvedModel });
        }
        return;
      }

      if (msg.type === "stream_event" && msg.event) {
        const ev = msg.event;
        if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
          emit({ type: "delta", itemId: `cb-${ev.index ?? 0}`, delta: ev.delta.text });
        }
        return;
      }

      if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
        if (msg.message.model && !resolvedModel) {
          resolvedModel = msg.message.model;
          emit({ type: "resolvedModel", model: resolvedModel });
        }
        for (const block of msg.message.content) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            lastAssistantText = block.text;
            emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: block.text, phase: "commentary" } });
          } else if (block.type === "tool_use") {
            toolCalls.set(block.id, { name: block.name, input: block.input || {} });
            const tname = String(block.name || "");
            if (tname === "Bash") {
              emit({
                type: "item",
                phase: "started",
                item: { type: "commandExecution", command: String(block.input?.command || "") },
              });
            } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tname)) {
              const fp = block.input?.file_path || block.input?.notebook_path || "";
              emit({
                type: "item",
                phase: "started",
                item: { type: "fileChange", status: "in_progress", changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: "" }] : [] },
              });
            } else {
              const displayTool = tname.startsWith("mcp__swarm__") ? tname.slice("mcp__swarm__".length) : tname;
              emit({
                type: "item",
                phase: "started",
                item: { type: "dynamicToolCall", tool: displayTool, arguments: block.input || {} },
              });
            }
          }
        }
        return;
      }

      if (msg.type === "user" && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          if (block.type !== "tool_result") continue;
          const call = toolCalls.get(block.tool_use_id);
          if (!call) continue;
          const textOut = typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c) => c?.text || "").join("\n")
              : "";
          const tname = String(call.name || "");
          if (tname === "Bash") {
            emit({
              type: "item",
              phase: "completed",
              item: {
                type: "commandExecution",
                command: String(call.input?.command || ""),
                status: block.is_error ? "failed" : "completed",
                exitCode: block.is_error ? 1 : 0,
                aggregatedOutput: textOut,
              },
            });
          } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tname)) {
            const fp = call.input?.file_path || call.input?.notebook_path || "";
            emit({
              type: "item",
              phase: "completed",
              item: {
                type: "fileChange",
                status: block.is_error ? "failed" : "completed",
                changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: textOut.slice(0, 2000) }] : [],
              },
            });
          } else if (tname.startsWith("mcp__swarm__")) {
            emit({
              type: "item",
              phase: "completed",
              item: {
                type: "dynamicToolCall",
                tool: tname.slice("mcp__swarm__".length),
                arguments: call.input,
                status: block.is_error ? "failed" : "completed",
                success: !block.is_error,
                contentItems: [{ type: "text", text: textOut.slice(0, 1000) }],
              },
            });
          } else {
            emit({
              type: "item",
              phase: "completed",
              item: {
                type: "dynamicToolCall",
                tool: tname,
                arguments: call.input,
                status: block.is_error ? "failed" : "completed",
                success: !block.is_error,
                contentItems: [{ type: "text", text: textOut.slice(0, 400) }],
              },
            });
          }
        }
        return;
      }

      if (msg.type === "result") {
        sawResult = true;
        if (msg.session_id) {
          finalSessionId = msg.session_id;
          emit({ type: "threadStarted", threadId: finalSessionId, model: resolvedModel });
        }
        const normUsage = normalizeClaudeUsage(msg.usage);
        if (normUsage) {
          usage = normUsage;
          emit({ type: "usage", usage: normUsage });
        }
        if (typeof msg.result === "string" && msg.result.trim()) {
          finalAnswer = msg.result;
          emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.result, phase: "final_answer" } });
        }
        if (msg.is_error || (msg.subtype && msg.subtype !== "success")) {
          const errMsg = (Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join("; ") : null)
            || (typeof msg.result === "string" && msg.result)
            || `Claude turn ended with subtype=${msg.subtype || "error"}`;
          resultError = { message: errMsg, code: msg.subtype || "claude_error" };
        }
        // Close stdin so persistent stream-json process exits cleanly once the turn finishes.
        try { child.stdin.end(); } catch {}
      }
    };

    const onAbort = () => this.interrupt(workerKey);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      for (let nl; (nl = buf.indexOf("\n")) !== -1; ) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    // Send the initial user turn via stream-json stdin (keep stdin open until result for live steering!).
    try {
      child.stdin.write(JSON.stringify({
        type: "user",
        message: { role: "user", content: String(prompt || "") },
      }) + "\n");
    } catch {}

    return await new Promise((resolve) => {
      const finish = (res) => {
        if (entry.settled) return;
        entry.settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
        if (buf.trim()) handleLine(buf);
        resolve(res);
      };
      child.on("error", (err) => {
        finish({
          status: entry.interrupted || signal?.aborted ? "interrupted" : "failed",
          error: { message: `Failed to spawn claude (${this.bin}): ${err.message}` },
          finalAnswer: finalAnswer || lastAssistantText,
          threadId: finalSessionId,
          resolvedModel,
          usage,
        });
      });
      child.on("close", (code, sig) => {
        if (entry.interrupted || signal?.aborted) {
          finish({
            status: "interrupted",
            error: null,
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
          return;
        }
        if (resultError) {
          finish({
            status: "failed",
            error: resultError,
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
          return;
        }
        if (sawResult && (code === 0 || code === null)) {
          finish({
            status: "completed",
            error: null,
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
          return;
        }
        const msg = stderr.trim() || `claude exited with code ${code}${sig ? ` (${sig})` : ""}`;
        finish({
          status: "failed",
          error: { message: msg },
          finalAnswer: finalAnswer || lastAssistantText,
          threadId: finalSessionId,
          resolvedModel,
          usage,
        });
      });
    });
  }

  async close() {
    for (const key of [...this.activeProcs.keys()]) {
      this.interrupt(key);
    }
    this.activeProcs.clear();
  }
}
