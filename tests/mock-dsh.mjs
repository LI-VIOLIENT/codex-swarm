#!/usr/bin/env node
/**
 * Deterministic mock DeepSeek Harness CLI (`dsh --profile headless --json --patch <overlay.yml> -`)
 * for testing DshDriver, bridge-mcp.mjs injection, sandbox/add-dir, resume, pure mode, interrupt, and error handling.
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
const argVals = (flag) => {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) out.push(argv[i + 1]);
  }
  return out;
};

const patchPath = argVal("--patch");
const resumeId = argVal("--session-id");
const permissionMode = argVal("--permission-mode") || "workspace-write";
const approvalPolicy = argVal("--approval-policy") || "ask";
const addDirs = argVals("--add-dir");
const patchEntries = patchPath && fs.existsSync(patchPath) ? JSON.parse(fs.readFileSync(patchPath, "utf8")) : [];

const modelEntry = patchEntries.find((e) => e.id === "agent-default-model")?.config || {};
const model = modelEntry.model || "deepseek-flash";
const effort = modelEntry.reasoningEffort || "medium";
const mcpSwarm = patchEntries.find((e) => Array.isArray(e.insert))?.insert?.find((e) => e.id === "mcp-swarm")?.config || null;
const sessionId = resumeId || `session-${crypto.randomBytes(4).toString("hex")}`;

const emit = (obj, noNewline = false) => process.stdout.write(JSON.stringify(obj) + (noNewline ? "" : "\n"));

if (process.env.MOCK_DSH_LOG) {
  fs.appendFileSync(
    process.env.MOCK_DSH_LOG,
    JSON.stringify({ argv, cwd: process.cwd(), sessionId, resumeId, permissionMode, approvalPolicy, addDirs, patchEntries }) + "\n"
  );
}

async function callMcpTool(tool, args) {
  if (!mcpSwarm) throw new Error("No mcp-swarm plugin in --patch overlay");
  return new Promise((resolve, reject) => {
    const child = spawn(mcpSwarm.command, mcpSwarm.args || [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(mcpSwarm.env || {}) },
    });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (l) => {
      if (!l.trim()) return;
      try {
        const m = JSON.parse(l);
        if (m.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }) + "\n");
        } else if (m.id === 2) {
          const out = m.result?.content?.[0]?.text || "";
          child.stdin.end();
          resolve({ isError: Boolean(m.result?.isError), text: out });
        }
      } catch {}
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mock-dsh", version: "1.0" } },
    }) + "\n");
  });
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString("utf8");

emit({ type: "session", sessionId, cwd: process.cwd() });
emit({ type: "status", phase: "turn_start", turn: 1 });
emit({ type: "status", phase: "step_start", turn: 1, step: 1 });

// Directive: [[SLOW:ms]]
const slowMatch = prompt.match(/\[\[SLOW:(\d+)\]\]/);
if (slowMatch) {
  emit({ type: "text", text: "working..." });
  await new Promise((r) => setTimeout(r, Number(slowMatch[1])));
}

// Directive: [[ERROR:code:message]]
const errMatch = prompt.match(/\[\[ERROR:([^:\]]+):([\s\S]*?)\]\]/);
if (errMatch) {
  const errObj = { code: errMatch[1], message: errMatch[2] };
  emit({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "error", error: errObj } });
  emit({ type: "final", sessionId, reason: { kind: "error", error: errObj }, text: "" });
  process.exit(1);
}

// Directive: [[WRITE:relpath=content]]
for (const m of prompt.matchAll(/\[\[WRITE:([^=\]]+)=([^\]]*)\]\]/g)) {
  const target = path.resolve(process.cwd(), m[1].trim());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, m[2], "utf8");
  const cid = `call-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "tool_call", callId: cid, tool: "write", input: { path: target } });
  emit({ type: "tool_result", callId: cid, status: "completed", result: `Wrote ${m[1]}` });
}

// Directive: [[POST:message]]
for (const m of prompt.matchAll(/\[\[POST:([\s\S]*?)\]\]/g)) {
  const cid = `call-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "tool_call", callId: cid, tool: "mcp__swarm__post_message", input: { text: m[1] } });
  const res = await callMcpTool("post_message", { text: m[1] });
  emit({ type: "tool_result", callId: cid, status: res.isError ? "error" : "completed", result: res.text });
}

const replyMatch = prompt.match(/\[\[REPLY:([\s\S]*?)\]\]/);
const finalText = replyMatch ? replyMatch[1] : `DSH_DONE(${model}/${effort})`;
const noTrailingNewline = prompt.includes("[[NO_TRAILING_NEWLINE]]");

emit({ type: "text", text: finalText });
emit({
  type: "status",
  phase: "step_end",
  turn: 1,
  step: 1,
  usage: { inputTokens: 150, cacheReadTokens: 60, outputTokens: 40, reasoningTokens: 12, totalTokens: 190 },
});
emit({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } });
emit({ type: "final", sessionId, reason: { kind: "completed" }, text: finalText }, noTrailingNewline);
