#!/usr/bin/env node
/**
 * Deterministic mock Claude Code CLI (`claude -p --input-format stream-json --output-format stream-json`)
 * for testing ClaudeDriver, bridge-mcp.mjs, steering, forking, pure flags, and Git worktree writes.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const mcpConfigPath = argVal("--mcp-config");
const resumeId = argVal("--resume");
const isFork = argv.includes("--fork-session");
const model = argVal("--model") || "claude-sonnet-4-6";
const effort = argVal("--effort") || "medium";
const sessionId = (!resumeId || isFork) ? `claude-sess-${crypto.randomBytes(4).toString("hex")}` : resumeId;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

if (process.env.MOCK_CLAUDE_LOG) {
  fs.appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd(), sessionId, resumeId, isFork, model, effort }) + "\n");
}

async function callMcpTool(tool, args) {
  if (!mcpConfigPath || !fs.existsSync(mcpConfigPath)) throw new Error("No --mcp-config provided");
  const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  const srv = cfg.mcpServers?.swarm;
  if (!srv) throw new Error("No swarm MCP server in config");
  return new Promise((resolve, reject) => {
    const child = spawn(srv.command, srv.args || [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(srv.env || {}) },
    });
    let out = "";
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (l) => {
      if (!l.trim()) return;
      try {
        const m = JSON.parse(l);
        if (m.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }) + "\n");
        } else if (m.id === 2) {
          out = m.result?.content?.[0]?.text || "";
          child.stdin.end();
          resolve({ isError: Boolean(m.result?.isError), text: out });
        }
      } catch {}
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mock-claude", version: "1.0" } } }) + "\n");
  });
}

let steered = [];
let busy = false;
let finishSlow = null;

emit({ type: "system", subtype: "init", session_id: sessionId, model, cwd: process.cwd() });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  const text = String(frame?.message?.content || "");

  if (busy) {
    steered.push(text);
    if (finishSlow) finishSlow();
    return;
  }
  busy = true;

  // Directive: [[WRITE:relpath=content]]
  for (const m of text.matchAll(/\[\[WRITE:([^=\]]+)=([^\]]*)\]\]/g)) {
    const target = path.resolve(process.cwd(), m[1].trim());
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, m[2], "utf8");
    const tid = `tu-${crypto.randomBytes(3).toString("hex")}`;
    emit({ type: "assistant", message: { model, content: [{ type: "tool_use", id: tid, name: "Write", input: { file_path: target } }] } });
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: tid, content: `Wrote ${m[1]}` }] } });
  }

  // Directive: [[SLOW:ms]]
  const slowMatch = text.match(/\[\[SLOW:(\d+)\]\]/);
  if (slowMatch) {
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "working..." } } });
    await new Promise((resolve) => {
      const t = setTimeout(resolve, Number(slowMatch[1]));
      finishSlow = () => { clearTimeout(t); resolve(); };
    });
  }

  // Directive: [[POST:message]]
  for (const m of text.matchAll(/\[\[POST:([^\]]+)\]\]/g)) {
    const tid = `tu-${crypto.randomBytes(3).toString("hex")}`;
    emit({ type: "assistant", message: { model, content: [{ type: "tool_use", id: tid, name: "mcp__swarm__post_message", input: { text: m[1] } }] } });
    const res = await callMcpTool("post_message", { text: m[1] });
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: tid, is_error: res.isError, content: res.text }] } });
  }

  const replyMatch = text.match(/\[\[REPLY:([^\]]+)\]\]/);
  const baseReply = replyMatch ? replyMatch[1] : `CLAUDE_DONE(${model}/${effort})`;
  const finalText = steered.length ? `${baseReply} [steered:${steered.join("|")}]` : baseReply;

  emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: finalText } } });
  emit({ type: "assistant", message: { model, content: [{ type: "text", text: finalText }] } });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: finalText,
    usage: { input_tokens: 120, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 35 },
  });
  busy = false;
});
