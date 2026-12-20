#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

if (process.env.MOCK_REJECT_DISABLE_APPS === "1" && process.argv.includes("--disable")) {
  process.stderr.write("error: unexpected argument '--disable' found\n");
  process.exit(2);
}

const STATE_FILE = process.env.MOCK_STATE_FILE || null;
const DEFAULT_MODEL = process.env.MOCK_DEFAULT_MODEL || "gpt-6.3-astra";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"].map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort }));
const threads = new Map(), failOnceSeen = new Set(), activeTurns = new Map(), pendingReqs = new Map();
let experimentalApi = false, nextServerId = 0;

if (STATE_FILE && fs.existsSync(STATE_FILE)) {
  const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  for (const t of data.threads || []) threads.set(t.id, { ...t, children: new Set(t.children || []) });
  for (const tag of data.failOnceSeen || []) failOnceSeen.add(tag);
}
const saveState = () => STATE_FILE && fs.writeFileSync(STATE_FILE, JSON.stringify({
  threads: [...threads.values()].map((t) => ({ ...t, children: [...t.children] })), failOnceSeen: [...failOnceSeen],
}));

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
const ok = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const sandboxObj = (m) => m === "danger-full-access" ? { type: "dangerFullAccess" } : m === "workspace-write" ? { type: "workspaceWrite", writableRoots: [], networkAccess: false } : { type: "readOnly", networkAccess: false };
const makeTurn = (id, status, extra = {}) => ({ id, items: [], itemsView: "notLoaded", status, error: null, startedAt: null, completedAt: null, durationMs: null, ...extra });
const makeModel = (id, isDefault) => ({ id, model: id, displayName: id, isDefault, hidden: false, defaultReasoningEffort: "low", supportedReasoningEfforts: EFFORTS });
const joinInput = (input) => (input || []).map((x) => x.text || "").join("\n");
const threadReply = (t, extra = {}) => ({ thread: { id: t.id }, model: t.model, sandbox: sandboxObj(t.sandbox), ...extra });
const buildError = (code) => /^\d{3}$/.test(code)
  ? { message: `unexpected status ${code}`, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: Number(code) } }, additionalDetails: null, misalignment: null }
  : { message: `mock error: ${code}`, codexErrorInfo: code, additionalDetails: null, misalignment: null };
const emitPair = (threadId, turnId, started, completed = started, mid = null) => {
  notify("item/started", { threadId, turnId, startedAtMs: Date.now(), item: started });
  if (mid) mid();
  notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), contentTokenCount: null, item: completed });
};
const emitUser = (threadId, turnId, text) =>
  emitPair(threadId, turnId, { type: "userMessage", id: randomUUID(), clientId: null, content: [{ type: "text", text, text_elements: [] }] });

function callClientTool(threadId, turnId, tool, args, ctx) {
  const id = nextServerId++;
  const callId = `exec-${randomUUID().slice(0, 8)}`;
  const t0 = Date.now();
  const base = { type: "dynamicToolCall", id: callId, namespace: null, tool, arguments: args };
  notify("item/started", { threadId, turnId, startedAtMs: t0, item: { ...base, status: "inProgress", contentItems: null, success: null, durationMs: null } });
  return new Promise((resolve) => {
    pendingReqs.set(id, (res) => {
      const t1 = Date.now();
      notify("item/completed", { threadId, turnId, completedAtMs: t1, contentTokenCount: null, item: { ...base, status: res?.success === false ? "failed" : "completed", contentItems: res?.contentItems || null, success: res?.success !== false, durationMs: t1 - t0 } });
      resolve(res);
    });
    ctx.cancelTool = () => { pendingReqs.delete(id); resolve({ aborted: true }); };
    send({ jsonrpc: "2.0", id, method: "item/tool/call", params: { threadId, turnId, callId, tool, arguments: args, supportedResultFormat: "structuredContent" } });
  });
}

async function runTurn(thread, turnId, promptText) {
  const startedAt = Math.floor(Date.now() / 1000), startMs = Date.now();
  const ctx = { id: turnId, interrupted: false, steered: [], cancelSleep: null, cancelTool: null };
  activeTurns.set(thread.id, ctx);
  notify("thread/status/changed", { threadId: thread.id, status: { type: "active", activeFlags: [] } });
  notify("turn/started", { threadId: thread.id, turn: makeTurn(turnId, "inProgress", { startedAt }) });
  emitUser(thread.id, turnId, promptText);

  const cmd = /\[\[CMD:([^\]]+)\]\]/.exec(promptText)?.[1];
  if (cmd && !ctx.interrupted) {
    const base = { type: "commandExecution", id: `cmd-${randomUUID().slice(0, 6)}`, command: cmd, cwd: thread.cwd, commandActions: [] };
    emitPair(thread.id, turnId, { ...base, status: "inProgress" }, { ...base, status: "completed", exitCode: 0, durationMs: 5, aggregatedOutput: `ran ${cmd}\n` },
      () => notify("item/commandExecution/outputDelta", { threadId: thread.id, turnId, itemId: base.id, delta: `ran ${cmd}\n` }));
  }

  let toolCount = 0;
  for (const m of promptText.matchAll(/\[\[TOOL:([^:\]]+):([\s\S]*?)\]\]/g)) {
    if (ctx.interrupted || !thread.dynamicTools.some((t) => t.name === m[1])) continue;
    let args = {};
    try { args = JSON.parse(m[2]); } catch {}
    if (!(await callClientTool(thread.id, turnId, m[1], args, ctx))?.aborted) toolCount++;
  }
  const delayMs = Number(/\[\[DELAY:(\d+)\]\]/.exec(promptText)?.[1] ?? 10);
  if (delayMs > 0 && !ctx.interrupted) await new Promise((r) => { const t = setTimeout(r, delayMs); ctx.cancelSleep = () => { clearTimeout(t); r(); }; });

  const finish = (status, statusObj, extra = {}) => {
    activeTurns.delete(thread.id);
    notify("thread/status/changed", { threadId: thread.id, status: statusObj });
    notify("turn/completed", { threadId: thread.id, turn: makeTurn(turnId, status, { startedAt, completedAt: Math.floor(Date.now() / 1000), durationMs: Date.now() - startMs, ...extra }) });
  };
  if (ctx.interrupted) return finish("interrupted", { type: "idle" });

  const failM = /\[\[FAIL:([^:\]]+)(?::(\d+))?\]\]/.exec(promptText);
  const onceM = /\[\[FAIL_ONCE:([^:\]]+):([^\]]+)\]\]/.exec(promptText);
  let failCode = failM?.[1] || null;
  if (!failCode && onceM && !failOnceSeen.has(onceM[1])) { failOnceSeen.add(onceM[1]); saveState(); failCode = onceM[2]; }
  if (failCode) {
    const errObj = buildError(failCode);
    for (let i = 1; i <= Number(failM?.[2] || 0); i++) {
      notify("error", { threadId: thread.id, turnId, willRetry: true, error: { message: `Reconnecting... ${i}/${failM[2]}`, codexErrorInfo: errObj.codexErrorInfo, additionalDetails: errObj.message, misalignment: null } });
    }
    notify("error", { threadId: thread.id, turnId, willRetry: false, error: errObj });
    return finish("failed", { type: "systemError" }, { error: errObj });
  }

  thread.history.push(promptText, ...ctx.steered);
  saveState();
  const explicit = /\[\[REPLY:([\s\S]*?)\]\]/.exec(promptText)?.[1] ?? null;
  const replyText = promptText.includes("[[ECHO_HISTORY]]")
    ? `HISTORY[model=${thread.model}|tools=${thread.dynamicTools.map((t) => t.name).join(",")}]: ${thread.history.join(" || ")}`
    : explicit !== null ? (ctx.steered.length ? `${explicit} ${ctx.steered.join(" ")}` : explicit)
    : `OK model=${thread.model}${toolCount ? ` TOOLS=${toolCount}` : ""}${ctx.steered.length ? ` STEERED=[${ctx.steered.join("; ")}]` : ""}`;

  const msgItem = { type: "agentMessage", id: `msg-${randomUUID().slice(0, 8)}`, text: replyText, phase: "final_answer" };
  emitPair(thread.id, turnId, { ...msgItem, text: "" }, msgItem, () => notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgItem.id, delta: replyText }));
  const tok = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0 };
  notify("thread/tokenUsage/updated", { threadId: thread.id, turnId, tokenUsage: { total: tok, last: tok, modelContextWindow: 258400 } });
  finish("completed", { type: "idle" }, { items: [msgItem], itemsView: "summary" });
}

const createThread = (base) => {
  const t = { id: randomUUID(), history: [], forkParent: null, children: new Set(), ...base };
  threads.set(t.id, t); saveState(); notify("thread/started", { thread: { id: t.id } });
  return t;
};
const getThread = (id, tid) => threads.get(tid) || (fail(id, -32600, `thread not found: ${tid}`), null);
const steerExisting = (threadId, existing, input) => { const text = joinInput(input); existing.steered.push(text); emitUser(threadId, existing.id, text); };

const HANDLERS = {
  initialize: (id, p) => { experimentalApi = Boolean(p?.capabilities?.experimentalApi); ok(id, { userAgent: "mock-codex-app-server/0.177.4", platformFamily: "unix", platformOs: "macos" }); },
  "model/list": (id) => ok(id, { data: [makeModel("gpt-6.2-sol", true), makeModel("gpt-6.3-astra", false)], nextCursor: null }),
  "account/rateLimits/read": (id) => process.env.MOCK_FAIL_RATE_LIMITS === "1" ? fail(id, -32000, "rateLimits proxy error") : ok(id, { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 12 }, secondary: { usedPercent: 5 } } }),
  "thread/start": (id, p) => {
    if (p.dynamicTools && !experimentalApi) return fail(id, -32600, "dynamicTools requires experimentalApi");
    const t = createThread({ cwd: p.cwd || process.cwd(), sandbox: p.sandbox || "read-only", model: p.model || DEFAULT_MODEL, dynamicTools: p.dynamicTools || [] });
    ok(id, threadReply(t, { modelProvider: "mock", approvalPolicy: p.approvalPolicy || "never", approvalsReviewer: "user", cwd: t.cwd, reasoningEffort: "low" }));
  },
  "thread/fork": (id, p) => {
    const parent = getThread(id, p.threadId);
    if (!parent) return;
    const child = createThread({ cwd: p.cwd || parent.cwd, sandbox: p.sandbox || parent.sandbox, model: p.model || parent.model, dynamicTools: [...parent.dynamicTools], history: [...parent.history], forkParent: parent.id });
    parent.children.add(child.id);
    saveState();
    ok(id, threadReply(child));
  },
  "thread/resume": (id, p) => {
    const t = getThread(id, p.threadId);
    if (!t) return;
    Object.assign(t, { ...(p.model && { model: p.model }), ...(p.cwd && { cwd: p.cwd }), ...(p.sandbox && { sandbox: p.sandbox }) });
    saveState();
    ok(id, threadReply(t));
  },
  "thread/delete": (id, p) => {
    const t = getThread(id, p.threadId);
    if (!t) return;
    if (t.children.size > 0) return fail(id, -32600, `cannot delete parent thread ${t.id} while forked children exist`);
    if (t.forkParent) threads.get(t.forkParent)?.children.delete(t.id);
    threads.delete(t.id);
    saveState();
    notify("thread/status/changed", { threadId: t.id, status: { type: "notLoaded" } });
    notify("thread/deleted", { threadId: t.id });
    ok(id, {});
  },
  "turn/start": (id, p) => {
    const t = getThread(id, p.threadId);
    if (!t) return;
    if (p.sandboxPolicy != null && typeof p.sandboxPolicy !== "object") return fail(id, -32600, `Invalid request: invalid type: string "${p.sandboxPolicy}", expected internally tagged enum SandboxPolicyDeserialize`);
    if (p.model) t.model = p.model;
    const existing = activeTurns.get(t.id);
    if (existing) { steerExisting(t.id, existing, p.input); return ok(id, { turn: makeTurn(existing.id, "inProgress") }); }
    const turnId = randomUUID();
    ok(id, { turn: makeTurn(turnId, "inProgress") });
    void runTurn(t, turnId, joinInput(p.input));
  },
  "turn/steer": (id, p) => {
    const existing = activeTurns.get(p.threadId);
    if (!existing) return fail(id, -32600, "no active turn to steer");
    if (p.expectedTurnId !== existing.id) return fail(id, -32600, `expected active turn id \`${p.expectedTurnId}\` but found \`${existing.id}\``);
    steerExisting(p.threadId, existing, p.input);
    ok(id, { turnId: existing.id });
  },
  "turn/interrupt": (id, p) => {
    const existing = activeTurns.get(p.threadId);
    if (existing && (!p.turnId || p.turnId === existing.id)) { existing.interrupted = true; existing.cancelSleep?.(); existing.cancelTool?.(); }
    ok(id, {});
  },
};

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id != null && !msg.method) { const fn = pendingReqs.get(msg.id); if (fn) { pendingReqs.delete(msg.id); fn(msg.result || { success: false }); } return; }
  if (msg.id != null) (HANDLERS[msg.method] ? HANDLERS[msg.method](msg.id, msg.params || {}) : fail(msg.id, -32601, `Method not found: ${msg.method}`));
});
