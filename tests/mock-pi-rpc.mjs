#!/usr/bin/env node
/**
 * Deterministic mock Pi / OMP JSONL RPC CLI (`pi --mode rpc` / `omp --mode=rpc --no-ui`)
 * that genuinely loads `-e <ext>` (pi-board-ext.mjs), executes registered board tools,
 * writes workspace files, and supports get_state, get_available_models, prompt, steer, abort.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const isOmp = argv.includes("--mode=rpc") || argv.includes("--no-ui");
const getOpt = (flag) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return null;
};

const sessionDir = getOpt("--session-dir");
const resumeArg = getOpt("--resume") || getOpt("--session") || getOpt("--fork");
const modelArg = getOpt("--model") || (isOmp ? "mock-omp/primary-model" : "mock-pi/primary-model");
const thinkingArg = getOpt("--thinking") || "medium";
const extPath = getOpt("-e");

let sessionFile = null;
const sessionId = crypto.randomBytes(6).toString("hex");
if (sessionDir && !argv.includes("--no-session")) {
  fs.mkdirSync(sessionDir, { recursive: true });
  sessionFile = (resumeArg && !argv.includes("--fork") && fs.existsSync(resumeArg))
    ? resumeArg
    : path.join(sessionDir, `sess-${sessionId}.jsonl`);
  if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, `{"sessionId":"${sessionId}"}\n`, "utf8");
}

if (process.env.MOCK_PI_RPC_LOG) {
  fs.appendFileSync(process.env.MOCK_PI_RPC_LOG, JSON.stringify({ isOmp, argv, cwd: process.cwd(), sessionFile, resumeArg, modelArg, thinkingArg }) + "\n");
}

const registeredTools = new Map();
if (extPath && fs.existsSync(extPath)) {
  const mod = await import(pathToFileURL(path.resolve(extPath)).href);
  if (typeof mod.default === "function") {
    mod.default({
      registerTool(def) { registeredTools.set(def.name, def); },
    });
  }
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
if (isOmp) emit({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });

let activeSteers = [];
let activeFinish = null;
let activeAborted = false;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try { cmd = JSON.parse(trimmed); } catch { return; }

  if (cmd.type === "get_state") {
    const [provider, id] = modelArg.includes("/") ? modelArg.split("/", 2) : [isOmp ? "mock-omp" : "mock-pi", modelArg];
    emit({
      id: cmd.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        model: { id, provider, name: id, reasoning: true },
        thinkingLevel: thinkingArg,
        sessionId,
        sessionFile,
      },
    });
    return;
  }

  if (cmd.type === "get_available_models") {
    emit({
      id: cmd.id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { id: "primary-model", provider: isOmp ? "mock-omp" : "mock-pi", name: "Primary", reasoning: true },
          { id: "fast-1", provider: isOmp ? "mock-omp" : "mock-pi", name: "Fast", reasoning: false },
        ],
      },
    });
    return;
  }

  if (cmd.type === "steer") {
    activeSteers.push(String(cmd.message || ""));
    emit({ id: cmd.id, type: "response", command: "steer", success: true });
    if (activeFinish) activeFinish();
    return;
  }

  if (cmd.type === "abort") {
    activeAborted = true;
    emit({ id: cmd.id, type: "response", command: "abort", success: true });
    if (activeFinish) activeFinish();
    return;
  }

  if (cmd.type === "prompt") {
    activeSteers = [];
    activeAborted = false;
    emit({ id: cmd.id, type: "response", command: "prompt", success: true });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });

    const text = String(cmd.message || "");

    for (const m of text.matchAll(/\[\[WRITE:([^=\]]+)=([^\]]*)\]\]/g)) {
      const target = path.resolve(process.cwd(), m[1].trim());
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, m[2], "utf8");
      emit({ type: "tool_execution_start", toolCallId: "tc-w", toolName: "write", args: { path: target } });
      emit({ type: "tool_execution_end", toolCallId: "tc-w", toolName: "write", isError: false, result: `Wrote ${m[1]}` });
    }

    const slowMatch = text.match(/\[\[SLOW:(\d+)\]\]/);
    if (slowMatch) {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "thinking..." } });
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Number(slowMatch[1]));
        activeFinish = () => { clearTimeout(t); resolve(); };
      });
      activeFinish = null;
    }

    if (activeAborted) {
      const msg = { role: "assistant", content: [], stopReason: "aborted", usage: { input: 10, output: 0, totalTokens: 10 } };
      emit({ type: "message_end", message: msg });
      emit({ type: "turn_end", message: msg });
      emit({ type: "agent_end", messages: [msg] });
      return;
    }

    for (const m of text.matchAll(/\[\[POST:([^\]]+)\]\]/g)) {
      const tool = registeredTools.get("post_message");
      emit({ type: "tool_execution_start", toolCallId: "tc-p", toolName: "post_message", args: { text: m[1] } });
      const res = tool
        ? await tool.execute("tc-p", { text: m[1] })
        : { content: [{ type: "text", text: "Error: post_message tool not registered" }], isError: true };
      emit({ type: "tool_execution_end", toolCallId: "tc-p", toolName: "post_message", isError: Boolean(res.isError), result: res });
    }

    const replyMatch = text.match(/\[\[REPLY:([^\]]+)\]\]/);
    const baseReply = replyMatch ? replyMatch[1] : `${isOmp ? "OMP" : "PI"}_DONE(${modelArg}/${thinkingArg})`;
    const finalText = activeSteers.length ? `${baseReply} [steered:${activeSteers.join("|")}]` : baseReply;

    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: finalText } });
    const usage = { input: 90, cacheRead: 30, cacheWrite: 0, output: 25, totalTokens: 145 };
    const msg = { role: "assistant", content: [{ type: "text", text: finalText }], stopReason: "stop", usage };
    emit({ type: "message_end", message: msg });
    emit({ type: "turn_end", message: msg });
    emit({ type: "agent_end", messages: [msg] });
    if (isOmp) emit({ type: "prompt_result", id: cmd.id, status: "completed" });
    else emit({ type: "agent_settled", aborted: false });
  }
});
