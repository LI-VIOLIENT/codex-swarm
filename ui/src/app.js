import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

let app = null;
const seqs = { connect: 0, state: 0, detail: 0 };
const timers = { poll: null, countdown: null, toast: null };
const lastHtml = new WeakMap();
const blankInspector = () => ({ worker: null, tab: "output", raw: false, detail: null, sig: "", loading: false, error: null });

const state = {
  connected: false, connecting: false, canCallServer: true,
  data: null, swarm: null, models: [], selectedSwarmId: null,
  activeTab: "overview", selectedChannel: "*", expandedPosts: new Set(),
  inspector: blankInspector(), autoRefresh: true, busyAction: false,
  confirmKill: null, composerChannel: "main", error: null, lastUpdated: "",
};

const $ = (id) => document.getElementById(id);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const badge = (text, cls = "b-muted") => `<span class="badge ${cls}">${esc(text)}</span>`;
const workerLink = (name, tab = "output") => `<button class="btn-link" type="button" data-inspect="${esc(name)}" data-inspect-tab="${esc(tab)}">@${esc(name)}</button>`;
const retryLeft = (ms) => `${Math.max(0, Math.ceil((ms - Date.now()) / 1000))}s`;
const fmtNum = (n) => (!Number.isFinite(n) ? "0" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const fmtTime = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleTimeString([], { hour12: false }) : "");
const emptyBox = (title, sub = "", btn = "") => `<div class="empty">${title ? `<div class="empty-title">${title}</div>` : ""}${sub ? `<div class="muted">${sub}</div>` : ""}${btn}</div>`;
const cardBox = (left, right, body = "") => `<div class="card"><div class="row between">${left}${right}</div>${body}</div>`;
const closeInst = (inst) => Promise.resolve(inst?.close?.()).catch(() => {});

function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(timers.toast);
  timers.toast = setTimeout(() => el.classList.remove("show"), 2800);
}

function updateSlot(el, html, keepScroll = false) {
  if (!el || lastHtml.get(el) === html) return false;
  const prevY = keepScroll ? el.scrollTop : 0;
  const prevX = keepScroll ? el.querySelector(".table-wrap")?.scrollLeft || 0 : 0;
  lastHtml.set(el, html);
  el.innerHTML = html;
  if (keepScroll) {
    el.scrollTop = prevY;
    if (el.querySelector(".table-wrap")) el.querySelector(".table-wrap").scrollLeft = prevX;
  }
  return true;
}

function formatPostText(text) {
  const re = /(?<![A-Za-z0-9_.-])(@#[a-z0-9][a-z0-9_-]{0,23}|@[a-z0-9][a-z0-9_-]{0,23})\b|\[(done|stall)\]/gi;
  return esc(text).replace(re, (_, m, tag) =>
    m ? `<span class="${m.startsWith("@#") ? "tok-ch" : "tok-at"}">${m}</span>` : `<span class="${tag.toLowerCase() === "done" ? "tok-done" : "tok-stall"}">[${tag}]</span>`
  );
}

function renderMarkdown(md) {
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const out = [];
  String(md || "").replace(/\r\n/g, "\n").split(/```[^\n]*\n?/).forEach((seg, idx) => {
    if (idx % 2 === 1) return out.push(`<pre><code>${esc(seg.replace(/\n$/, ""))}</code></pre>`);
    let inList = false;
    const endList = () => { if (inList) out.push("</ul>"); inList = false; };
    for (const line of seg.split("\n")) {
      const h = line.match(/^(#{1,3})\s+(.+)$/);
      if (h) { endList(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
      else if (/^\s*[-*]\s+/.test(line)) { if (!inList) out.push("<ul>"); inList = true; out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`); }
      else { endList(); if (line.trim()) out.push(`<p>${inline(line)}</p>`); }
    }
    endList();
  });
  return out.join("") || `<p class="muted">No output yet.</p>`;
}

function normalizeSwarm(raw) {
  if (!raw?.meta) return null;
  const toList = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);
  const posts = Array.isArray(raw.board) ? raw.board : toList(raw.board?.posts);
  const rank = (m) => (m.name === "coordinator" ? -1 : m.killed || m.state === "killed" ? 3 : m.state === "working" ? 0 : m.retrying ? 1 : 2);
  const members = toList(raw.members).sort((a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name)));
  const counts = new Map();
  for (const p of posts) counts.set(p.channel || "main", (counts.get(p.channel || "main") || 0) + 1);
  const chMap = new Map(toList(raw.channels).filter((c) => c?.name).map((c) => [c.name, { ...c, postCount: c.postCount ?? counts.get(c.name) ?? 0 }]));
  if (!chMap.has("main")) chMap.set("main", { name: "main", topic: "Main swarm board", archived: false, postCount: counts.get("main") || 0 });
  const channels = [...chMap.values()].sort((a, b) =>
    a.name === "main" ? -1 : b.name === "main" ? 1 : Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.name.localeCompare(b.name)
  );
  return { meta: raw.meta, channels, members, memberByName: new Map(members.map((m) => [m.name, m])), posts, plan: raw.plan || null, worktreeOverview: raw.worktreeOverview || null };
}

function stateBadge(m) {
  const st = m.killed ? "killed" : m.state || "waiting";
  if (m.retrying) {
    const ms = Date.parse(m.nextRetryAt);
    const cd = Number.isFinite(ms) ? ` · <span data-retry-at="${ms}">${retryLeft(ms)}</span>` : "";
    return `<span class="badge b-warn">retrying #${esc(m.retryCount || 1)}${cd}</span>`;
  }
  return badge(st, st === "working" ? "b-info" : st === "waiting" ? "b-ok" : st === "stopped" ? "b-warn" : "b-muted");
}

function hasActiveWork() {
  return (state.data?.slots?.active || 0) > 0 || (state.data?.slots?.queued || 0) > 0 ||
    Boolean(state.swarm?.members.some((m) => !m.killed && (m.state === "working" || m.retrying || m.queued)));
}
const workerSig = (m) => (m ? [m.state, m.retrying, m.turns, m.last_post_seq, m.lastActivity, m.lastError?.at].join("|") : "");

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) { applyDocumentTheme(ctx.theme); document.documentElement.setAttribute("data-theme", ctx.theme); }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

async function callAppTool(name, args = {}) {
  if (!app || !state.connected) throw new Error("Not connected to MCP host");
  if (!state.canCallServer) throw new Error("Server tools unavailable in this view");
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) throw new Error(res?.content?.[0]?.text || `Tool ${name} failed`);
  if (res?.structuredContent) return res.structuredContent;
  const text = res?.content?.[0]?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { text }; }
}

function ingestState(payload) {
  if (!payload || typeof payload !== "object") return;
  const prevId = state.swarm?.meta?.swarmId || null;
  state.data = payload;
  state.swarm = normalizeSwarm(payload.currentSwarm);
  const rawModels = Array.isArray(payload.models) ? payload.models : payload.models?.models || [];
  state.models = rawModels.map((m) => {
    const id = typeof m === "string" ? m : m?.id || m?.slug || m?.model || "";
    return id ? { id, label: m?.displayName && m.displayName !== id ? `${m.displayName} (${id})` : id } : null;
  }).filter(Boolean);
  state.error = null;
  state.lastUpdated = fmtTime(payload.generatedAt || new Date().toISOString());
  const nextId = state.swarm?.meta?.swarmId || null;
  state.selectedSwarmId = nextId || payload.selectedSwarmId || payload.swarms?.[0]?.swarmId || null;
  if (prevId !== nextId) {
    Object.assign(state, { selectedChannel: "*", confirmKill: null, composerChannel: "main", inspector: blankInspector() });
    state.expandedPosts.clear();
    if ($("composer-channel")) $("composer-channel").dataset.sig = "";
  }
}

async function loadWorkerDetail(force = false) {
  const ins = state.inspector;
  const member = state.swarm?.memberByName.get(ins.worker);
  if (!state.swarm || !ins.worker || !state.connected || !state.canCallServer) return;
  if (!member) { ins.worker = null; return render(); }
  const sig = workerSig(member);
  const same = ins.detail?.swarmId === state.swarm.meta.swarmId && ins.detail?.member?.name === ins.worker;
  if (!force && same && sig === ins.sig && member.state !== "working") return;
  const seq = ++seqs.detail;
  ins.loading = true;
  ins.error = null;
  if (!same) { ins.detail = null; render(); }
  try {
    const detail = await callAppTool("app_read_worker", { swarmId: state.swarm.meta.swarmId, name: ins.worker });
    if (seq === seqs.detail) Object.assign(ins, { detail, sig });
  } catch (err) {
    if (seq === seqs.detail) ins.error = err.message;
  } finally {
    if (seq === seqs.detail) { ins.loading = false; render(); }
  }
}

async function refreshState({ silent = false } = {}) {
  if (!state.connected) return boot();
  if (!state.canCallServer) return;
  clearTimeout(timers.poll);
  const reqId = state.selectedSwarmId;
  const seq = ++seqs.state;
  try {
    const payload = await callAppTool("app_get_state", reqId ? { swarmId: reqId } : {});
    if (seq !== seqs.state || state.selectedSwarmId !== reqId) return;
    ingestState(payload);
    render({ silent });
    const m = state.inspector.worker && state.swarm?.memberByName.get(state.inspector.worker);
    if (m && (workerSig(m) !== state.inspector.sig || m.state === "working" || !silent)) await loadWorkerDetail(!silent);
  } catch (err) {
    if (seq === seqs.state) {
      state.error = err.message;
      if (!silent) showToast(`Refresh failed: ${err.message}`);
      render({ silent });
    }
  } finally {
    if (seq === seqs.state) schedulePoll();
  }
}

function schedulePoll() {
  clearTimeout(timers.poll);
  if (!document.hidden && state.autoRefresh && state.connected && state.canCallServer) {
    timers.poll = setTimeout(() => void refreshState({ silent: true }), hasActiveWork() ? 1500 : 8000);
  }
}

function updateCountdowns() {
  clearInterval(timers.countdown);
  const tick = () => {
    const nodes = document.querySelectorAll("[data-retry-at]");
    if (!nodes.length || document.hidden) return clearInterval(timers.countdown);
    for (const el of nodes) el.textContent = retryLeft(Number(el.dataset.retryAt));
  };
  tick();
  if (!document.hidden && document.querySelector("[data-retry-at]")) timers.countdown = setInterval(tick, 1000);
}

async function runBusy(fn, errLabel, afterRender = render) {
  if (state.busyAction || !state.connected || !state.canCallServer) return;
  state.busyAction = true;
  afterRender();
  try { await fn(); await refreshState({ silent: true }); }
  catch (err) { showToast(`${errLabel}: ${err.message}`); }
  finally { state.busyAction = false; afterRender(); }
}

function changeQuotaTier(tier) {
  const choice = state.data?.quotaTiers?.find((t) => t.id === tier);
  if (!choice) return;
  void runBusy(async () => {
    const res = await callAppTool("app_set_tier", { tier });
    if (res?.quotaTier && state.data) state.data.quotaTier = res.quotaTier;
    if (res?.maxConcurrent != null && state.data?.slots) state.data.slots.max = res.maxConcurrent;
    const locked = state.data?.quotaTier?.source === "env";
    showToast(locked ? `Saved ${choice.shortLabel} (CODEX_SWARM_TIER env active)` : `Quota tier: ${choice.shortLabel || choice.id}`);
  }, "Set tier failed");
}

function postComposerMessage() {
  const input = $("composer-input");
  const swarmId = state.swarm?.meta?.swarmId;
  const text = input?.value.trim();
  const channel = $("composer-channel")?.value || state.composerChannel || "main";
  if (!text || !swarmId) return;
  void runBusy(async () => {
    await callAppTool("app_post_message", { swarmId, channel, text });
    input.value = "";
    showToast(`Posted to #${channel}`);
  }, "Post failed", syncComposer);
}

function runWorkerAction(action, name, extra = {}) {
  const swarmId = state.swarm?.meta?.swarmId;
  if (!swarmId || !name) return;
  if (action === "kill") {
    if (state.confirmKill?.name !== name || Date.now() > state.confirmKill.until) {
      state.confirmKill = { name, until: Date.now() + 4500 };
      render();
      showToast(`Click Kill again to terminate @${name} and delete its worktree`);
      setTimeout(() => { if (state.confirmKill?.name === name && Date.now() >= state.confirmKill.until) { state.confirmKill = null; render(); } }, 4600);
      return;
    }
    state.confirmKill = null;
  }
  void runBusy(async () => {
    await callAppTool("app_worker_action", { swarmId, action, name, ...extra });
    showToast(action === "kill" ? `Killed @${name}` : action === "interrupt" ? `Interrupted @${name}` : `Model @${name}: ${extra.model || "default"}`);
  }, `${action} @${name} failed`);
}

function openInspector(name, tab = "output") {
  if (!state.swarm?.memberByName.has(name) || name === "coordinator") return;
  const changed = state.inspector.worker !== name;
  state.inspector = changed ? { ...blankInspector(), worker: name, tab } : { ...state.inspector, tab };
  render();
  void loadWorkerDetail(changed);
}

function workerActionBtns(m, live, showInspect = false) {
  const confirming = state.confirmKill?.name === m.name && Date.now() <= state.confirmKill.until;
  const dis = state.busyAction ? " disabled" : "";
  return [
    showInspect ? `<button class="btn btn-xs" type="button" data-inspect="${esc(m.name)}">Inspect</button>` : "",
    live && m.state === "working" ? `<button class="btn btn-xs b-warn" type="button" data-interrupt="${esc(m.name)}"${dis}>Interrupt</button>` : "",
    live ? `<button class="btn btn-xs b-err" type="button" data-kill="${esc(m.name)}"${dis}>${confirming ? "Confirm Kill" : "Kill"}</button>` : "",
  ].join("");
}

function renderTopbar(data) {
  const { active = 0, max = data?.quotaTier?.maxConcurrent || 24, queued = 0 } = data?.slots || {};
  const working = active > 0 || Boolean(state.swarm?.members.some((m) => !m.killed && m.state === "working"));
  const pending = queued > 0 || Boolean(state.swarm?.members.some((m) => !m.killed && m.retrying));
  const pillCls = active >= max ? "b-err" : active >= Math.ceil(max * 0.75) ? "b-warn" : "";
  const swarms = data?.swarms || [];
  const swarmOpts = swarms.length
    ? swarms.map((s) => {
        const live = s.liveCount ?? s.workerCount ?? s.memberCount ?? 0;
        const busy = s.workingCount ?? s.runningCount ?? 0;
        const label = `${s.title || s.swarmId} [${busy > 0 ? `${busy}/${live}` : live}]${s.doneAt ? " ✓" : ""}`;
        return `<option value="${esc(s.swarmId)}"${s.swarmId === state.selectedSwarmId ? " selected" : ""}>${esc(label)}</option>`;
      }).join("")
    : `<option value="">No swarms yet</option>`;
  const tiers = data?.quotaTiers || [];
  const tierDis = state.busyAction || !state.connected || !state.canCallServer ? " disabled" : "";
  const tierTitle = data?.quotaTier?.source === "env" ? "CODEX_SWARM_TIER env active; saves to settings.json" : "Global quota tier";
  const tierHtml = tiers.length
    ? `<select id="tier-select" class="ctrl-select" aria-label="Quota tier" title="${esc(tierTitle)}"${tierDis}>${tiers.map((t) => `<option value="${esc(t.id)}"${t.id === data?.quotaTier?.id ? " selected" : ""}>${esc(t.shortLabel || t.label || t.id)}</option>`).join("")}</select>`
    : "";
  return `<div class="topbar">
    <div class="brand"><span class="dot ${working ? "d-working pulse" : pending ? "d-stopped pulse" : "d-waiting"}"></span><span>Codex Swarm</span></div>
    <select id="swarm-select" class="ctrl-select" aria-label="Select swarm">${swarmOpts}</select>
    <div class="grow"></div>
    <span class="slot-pill ${pillCls}" title="Global concurrency slots">${esc(active)}/${esc(max)}${queued > 0 ? ` +${esc(queued)} queued` : ""}</span>
    ${tierHtml}
    <button id="btn-live" class="btn btn-xs" type="button" aria-pressed="${state.autoRefresh}"><span class="dot ${state.autoRefresh ? "d-waiting" : "d-killed"}"></span>${state.autoRefresh ? "Live" : "Paused"}</button>
    <button id="btn-refresh" class="btn btn-xs" type="button">Refresh</button>
  </div>${state.error ? `<div class="error-bar" role="status">Sync error: ${esc(state.error)}</div>` : ""}`;
}

function renderTabs(swarm) {
  if (!swarm) return "";
  const live = swarm.members.filter((m) => m.name !== "coordinator" && !m.killed);
  const working = live.filter((m) => m.state === "working").length;
  const alerts = live.filter((m) => m.lastError || m.retrying).length + (swarm.worktreeOverview?.status && swarm.worktreeOverview.status !== "clean" ? 1 : 0);
  const tabs = [["overview", "Overview", alerts > 0 ? badge(alerts, "b-warn") : ""], ["board", "Board", badge(swarm.posts.length)], ["members", "Members", badge(`${working}/${live.length}`, working > 0 ? "b-info" : "b-muted")]];
  const cwdBase = swarm.meta.cwd ? swarm.meta.cwd.split("/").filter(Boolean).pop() : "";
  const buttons = tabs.map(([id, label, b]) => `<button class="tab-btn ${state.activeTab === id ? "active" : ""}" type="button" role="tab" aria-selected="${state.activeTab === id}" data-tab="${id}">${label}${b}</button>`).join("");
  const meta = `${swarm.meta.doneAt ? badge("Done", "b-ok") : ""}${cwdBase ? `<span class="mono" title="${esc(swarm.meta.cwd)}">${esc(cwdBase)}</span>` : ""}${state.lastUpdated ? `<span>${esc(state.lastUpdated)}</span>` : ""}`;
  return `<div class="tab-bar" role="tablist">${buttons}<div class="tab-meta">${meta}</div></div>`;
}

function deriveThreadStatus(names, swarm) {
  const members = names.map((n) => swarm.memberByName.get(n)).filter(Boolean);
  if (!members.length) return ["pending", "b-muted"];
  if (members.some((m) => !m.killed && m.state === "working")) return ["working", "b-info"];
  if (members.some((m) => !m.killed && m.retrying)) return ["retrying", "b-warn"];
  if (members.some((m) => !m.killed && m.lastError)) return ["error", "b-err"];
  const stalls = swarm.posts.filter((p) => p.kind === "stall" || /\[stall\]/i.test(p.text || ""));
  if (members.some((m) => !m.killed && stalls.some((p) => p.seq > (m.last_post_seq || 0) && (p.mentions?.members?.includes(m.name) || (p.text || "").includes(`@${m.name}`))))) return ["stalled", "b-warn"];
  const live = members.filter((m) => !m.killed);
  const isDone = (n) => swarm.posts.some((p) => p.agent === n && /\[done\]/i.test(p.text || ""));
  if (swarm.meta.doneAt || !live.length || live.every((m) => isDone(m.name))) return ["done", "b-ok"];
  return live.some((m) => m.state === "stopped") ? ["stopped", "b-warn"] : ["waiting", "b-ok"];
}

function renderOverview(swarm) {
  const parts = [];
  const wt = swarm.worktreeOverview;
  if (wt?.status && wt.status !== "clean") {
    const items = (wt.overlaps || []).slice(0, 6).map((ov) =>
      ov?.a && ov?.b
        ? `<div class="mono">${workerLink(ov.a, "git")} ↔ ${workerLink(ov.b, "git")}: ${esc((ov.paths || []).slice(0, 4).join(", "))}</div>`
        : `<div class="mono">${esc(typeof ov === "string" ? ov : ov.path || "")}${(ov?.workers || []).length ? ` (${ov.workers.map((w) => workerLink(w, "git")).join(", ")})` : ""}</div>`
    ).join("");
    const manual = Array.isArray(wt.manualReviewRequired) ? wt.manualReviewRequired.length > 0 : Boolean(wt.manualReviewRequired);
    parts.push(`<div class="banner ${wt.status === "overlap" ? "danger" : ""}"><div class="banner-title">Worktree ${esc(wt.status)}${manual ? " · manual review required" : ""}</div>${items || `<div class="muted">Inspect worker Git tabs before integrating.</div>`}</div>`);
  }
  const live = swarm.members.filter((m) => m.name !== "coordinator" && !m.killed);
  const taskRow = (name, m, desc, done = false, tab = "output") =>
    `<div class="task-row"><div class="grow"><div class="row"><span class="dot d-${esc(m?.killed ? "killed" : m?.state || "waiting")}"></span>${workerLink(name, tab)}${done ? badge("done", "b-ok") : ""}</div>${desc ? `<div class="muted trunc">${esc(desc)}</div>` : ""}</div>${m ? stateBadge(m) : badge("unspawned")}</div>`;
  const errWorkers = live.filter((m) => m.lastError || m.retrying);
  const stalls = swarm.posts.filter((p) => p.kind === "stall" || /\[stall\]/i.test(p.text || "")).slice(-3).reverse();
  if (errWorkers.length || stalls.length) {
    const errRows = errWorkers.map((m) => taskRow(m.name, m, m.lastError?.message || m.lastActivity || "Retrying turn", false, "activity")).join("");
    const stallRows = stalls.map((p) => `<div class="task-row"><div class="grow"><span class="mono">#${esc(p.seq)}</span> <span class="muted">${esc(fmtTime(p.ts))}</span><div class="post-body">${formatPostText(p.text)}</div></div><button class="btn btn-xs" type="button" data-jump-channel="${esc(p.channel || "main")}">Board</button></div>`).join("");
    parts.push(`<div class="banner"><div class="banner-title">Stalls &amp; Errors</div>${errRows}${stallRows}</div>`);
  }
  if (swarm.plan) {
    const goal = typeof swarm.plan.goal === "string" ? { title: swarm.plan.goal, line: "" } : swarm.plan.goal || {};
    const tasks = swarm.plan.tasks || {}, covered = new Set();
    const working = live.filter((m) => m.state === "working").length;
    parts.push(cardBox(`<strong>${esc(goal.title || swarm.meta.title)}</strong>`, badge(swarm.meta.doneAt ? "Completed" : `${working} working · ${live.length} live`, swarm.meta.doneAt ? "b-ok" : "b-info"), goal.line ? `<div class="muted mt">${esc(goal.line)}</div>` : ""));
    const cards = (swarm.plan.threads || []).map((th) => {
      const names = Array.isArray(th.tasks) ? th.tasks : [];
      names.forEach((n) => covered.add(n));
      const [stLabel, stCls] = deriveThreadStatus(names, swarm);
      const rows = names.map((n) => taskRow(n, swarm.memberByName.get(n), tasks[n] || swarm.memberByName.get(n)?.lastActivity || "", swarm.posts.some((p) => p.agent === n && /\[done\]/i.test(p.text || "")))).join("");
      return cardBox(`<strong>${esc(th.title || th.id)}</strong>`, badge(stLabel, stCls), `${th.goal ? `<div class="muted">${esc(th.goal)}</div>` : ""}${rows}`);
    });
    const extras = live.filter((m) => !covered.has(m.name));
    if (extras.length) cards.push(cardBox("<strong>Additional Workers</strong>", badge(extras.length), extras.map((m) => taskRow(m.name, m, m.lastActivity || "")).join("")));
    parts.push(`<div class="section-label">Outcome Threads</div><div class="thread-grid">${cards.join("")}</div>`);
  } else {
    const cnt = (st) => live.filter((m) => m.state === st).length;
    parts.push(cardBox(`<strong>${esc(swarm.meta.title || swarm.meta.swarmId)}</strong>`, `<div class="row">${badge(`${cnt("working")} working`, "b-info")}${badge(`${cnt("waiting")} waiting`, "b-ok")}${cnt("stopped") ? badge(`${cnt("stopped")} stopped`, "b-warn") : ""}</div>`, swarm.meta.cwd ? `<div class="mono muted mt">${esc(swarm.meta.cwd)}</div>` : ""));
    const chCards = swarm.channels.map((ch) => {
      const subs = live.filter((m) => (m.channels || ["main"]).includes(ch.name));
      const latest = [...swarm.posts].reverse().find((p) => (p.channel || "main") === ch.name);
      const subBtns = subs.length ? subs.map((m) => `<button class="btn btn-xs" type="button" data-inspect="${esc(m.name)}"><span class="dot d-${esc(m.state)}"></span>@${esc(m.name)}</button>`).join("") : `<span class="muted">No active workers</span>`;
      const body = `${ch.topic ? `<div class="muted">${esc(ch.topic)}</div>` : ""}<div class="row mt">${subBtns}</div>${latest ? `<div class="muted trunc mt">#${esc(latest.seq)} @${esc(latest.agent)}: ${esc(latest.text)}</div>` : ""}`;
      return cardBox(`<button class="btn-link" type="button" data-jump-channel="${esc(ch.name)}">#${esc(ch.name)}</button>`, `<div class="row">${ch.archived ? badge("archived") : ""}${badge(`${ch.postCount || 0} posts`)}</div>`, body);
    }).join("");
    parts.push(`<div class="section-label">Channels &amp; Workstreams</div><div class="thread-grid">${chCards}</div>`);
  }
  return `<div class="stack">${parts.join("")}</div>`;
}

function renderBoard(swarm) {
  const pills = [
    `<button class="pill ${state.selectedChannel === "*" ? "active" : ""}" type="button" data-channel="*">* All (${swarm.posts.length})</button>`,
    ...swarm.channels.map((ch) => `<button class="pill ${state.selectedChannel === ch.name ? "active" : ""}" type="button" data-channel="${esc(ch.name)}">#${esc(ch.name)} (${esc(ch.postCount || 0)})${ch.archived ? ` ${badge("archived")}` : ""}</button>`),
  ].join("");
  const posts = state.selectedChannel === "*" ? swarm.posts : swarm.posts.filter((p) => (p.channel || "main") === state.selectedChannel);
  const feed = posts.length ? posts.map((p) => {
    const text = String(p.text || ""), isLong = text.length > 360 || text.split("\n").length > 6, expanded = state.expandedPosts.has(p.seq);
    const agent = swarm.memberByName.has(p.agent) && p.agent !== "coordinator" ? workerLink(p.agent) : `<strong>@${esc(p.agent)}</strong>`;
    const kindTag = p.kind && p.kind !== "post" ? badge(p.kind, p.kind === "stall" ? "b-warn" : "b-info") : "";
    const head = `<span class="mono">#${esc(p.seq)}</span>${agent}${badge(`#${p.channel || "main"}`)}${kindTag}${p.autoPosted ? badge("auto") : ""}<span class="muted">${esc(fmtTime(p.ts))}</span>`;
    const toggle = isLong ? `<button class="btn btn-xs mt" type="button" data-expand-post="${esc(p.seq)}">${expanded ? "Collapse" : "Expand"}</button>` : "";
    return `<article class="post ${p.kind === "stall" ? "is-stall" : p.kind === "brief" ? "is-brief" : ""}"><div class="post-head">${head}</div><div class="post-body">${formatPostText(isLong && !expanded ? `${text.slice(0, 360)}…` : text)}</div>${toggle}</article>`;
  }).join("") : emptyBox(`No posts in ${esc(state.selectedChannel === "*" ? "this swarm" : `#${state.selectedChannel}`)}`);
  return `<div class="pill-bar">${pills}</div><div class="stack">${feed}</div>`;
}

function renderModelSelect(m) {
  const cur = m.model || "";
  const opts = [`<option value=""${cur === "" ? " selected" : ""}>${esc(m.resolvedModel ? `default (${m.resolvedModel})` : "default")}</option>`];
  const seen = new Set(state.models.map((mod) => (opts.push(`<option value="${esc(mod.id)}"${cur === mod.id ? " selected" : ""}>${esc(mod.label)}</option>`), mod.id)));
  if (cur && !seen.has(cur)) opts.push(`<option value="${esc(cur)}" selected>${esc(cur)}</option>`);
  return `<select class="ctrl-select inline-select" data-model-swap="${esc(m.name)}" aria-label="Model for ${esc(m.name)}"${state.busyAction ? " disabled" : ""}>${opts.join("")}</select>`;
}

function renderMembers(swarm) {
  const rows = swarm.members.map((m) => {
    const isCoord = m.name === "coordinator" || m.role === "coordinator", live = !m.killed && m.state !== "killed";
    const canSwap = !isCoord && live && (m.state === "waiting" || m.state === "stopped");
    const modelCell = canSwap ? `<div class="row">${renderModelSelect(m)}${m.effort ? badge(m.effort) : ""}</div>` : `<span class="mono">${esc(m.resolvedModel || m.model || "default")}</span>${m.effort ? ` ${badge(m.effort)}` : ""}`;
    const ws = m.workspace?.mode === "worktree" ? `<span class="mono" title="${esc(m.workspace.worktreeRoot || "")}">${esc(m.workspace.branch || "worktree")}</span>` : `<span class="muted">inherit</span>`;
    const act = m.lastError?.message || m.lastActivity || "", sub = m.forkParent ? `<div class="muted">fork of @${esc(m.forkParent)}</div>` : m.label ? `<div class="muted">${esc(m.label)}</div>` : "";
    const cursor = `r#${esc(m.read_seq || 0)} / p#${esc(m.last_post_seq || 0)}<span class="muted">${esc(m.parked_on?.mode ? ` · ${m.parked_on.mode}` : "")}</span>`;
    return `<tr class="${!live ? "is-killed" : ""} ${state.inspector.worker === m.name ? "is-selected" : ""}"><td><div class="row"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span>${isCoord ? "<strong>@coordinator</strong>" : workerLink(m.name)}</div>${sub}</td><td>${stateBadge(m)}</td><td>${modelCell}</td><td><div class="row">${(m.channels || ["main"]).map((c) => badge(`#${c}`)).join("")}</div></td><td>${ws}</td><td class="mono">${cursor}</td><td style="max-width:230px"><div class="trunc ${m.lastError ? "stat-del" : "muted"}" title="${esc(act)}">${esc(act || "-")}</div></td><td><div class="row">${isCoord ? "" : workerActionBtns(m, live, true)}</div></td></tr>`;
  }).join("");
  const ths = ["Member", "State", "Model / Effort", "Channels", "Workspace", "Cursor", "Activity", "Actions"].map((h) => `<th>${h}</th>`).join("");
  return `<div class="table-wrap"><table class="cursor-table"><thead><tr>${ths}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderTranscriptItem(entry) {
  const item = entry?.item || entry || {};
  const type = item.type || entry?.type || entry?.kind || "system";
  const ts = entry?.ts ? `<span class="muted">${esc(fmtTime(entry.ts))}</span>` : "";
  const row = (tag, cls, head, body = "", foldLabel = "", foldText = "") =>
    `<div class="tl-row"><span class="tl-tag ${cls}">${esc(tag)}</span><div class="grow"><div class="row">${head}</div>${body}${foldText ? `<details class="fold"><summary>${esc(foldLabel)}</summary><pre>${esc(foldText)}</pre></details>` : ""}</div></div>`;
  if (type === "commandExecution" || type === "command") {
    const exit = item.exitCode != null ? `exit ${item.exitCode}` : item.status || "";
    return row("cmd", "b-info", `<span class="mono">${esc(item.command || item.label || "")}</span>${exit ? badge(exit) : ""}${ts}`, "", "Output", item.aggregatedOutput || item.output || "");
  }
  if (type === "fileChange" || type === "file") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const summary = changes.map((c) => `${c.kind || "edit"} ${c.path || ""}`).join(", ") || item.path || "File changes";
    return row("file", "b-warn", `<span class="mono">${esc(summary)}</span>${ts}`, "", "Diff", changes.map((c) => c.diff).filter(Boolean).join("\n\n"));
  }
  if (type === "dynamicToolCall" || type === "tool") {
    const out = item.contentItems?.map((c) => c.text).filter(Boolean).join("\n") || item.result || "";
    const payload = [item.arguments ? JSON.stringify(item.arguments) : "", out].filter(Boolean).join("\n---\n");
    return row("tool", "b-ok", `<span class="mono">${esc(item.tool || item.name || "tool")}</span>${badge(item.status || (item.success === false ? "failed" : "ok"), item.success === false ? "b-err" : "b-muted")}${ts}`, "", "Payload", payload);
  }
  if (type === "error" || type === "retry") {
    return row(type, type === "error" ? "b-err" : "b-warn", `<strong>${esc(item.code || type)}</strong>${ts}`, `<div class="muted">${esc(item.message || item.error?.message || item.detail || "")}</div>`);
  }
  const text = item.text || item.detail || item.message || (Array.isArray(item.summary) ? item.summary.join(" ") : "");
  return row(type === "agentMessage" ? "msg" : type, "b-muted", ts, `<div class="post-body">${esc(text.length > 320 ? `${text.slice(0, 320)}…` : text)}</div>`);
}

function renderGitTab(g) {
  if (!g?.isGit) return emptyBox("", "No Git worktree changes available for this worker.");
  const c = g.counts || {}, files = Array.isArray(g.files) ? g.files : [];
  const ahead = g.commitsAhead === true ? "<span>ahead of base</span>" : g.commitsAhead ? `<span>+${esc(g.commitsAhead)} commits</span>` : "";
  const meta = `<div class="row muted mt"><span>base <code class="mono">${esc(String(g.baseCommit || "-").slice(0, 8))}</code></span><span>head <code class="mono">${esc(String(g.headCommit || "-").slice(0, 8))}</code></span>${ahead}</div>`;
  const counts = `<div class="row mt"><span class="stat-add">+${esc(c.insertions || 0)}</span><span class="stat-del">-${esc(c.deletions || 0)}</span>${badge(`${c.totalFiles ?? files.length} files`)}${c.untracked ? badge(`${c.untracked} untracked`) : ""}${c.conflicted ? badge(`${c.conflicted} conflicted`, "b-err") : ""}</div>`;
  const summary = cardBox(`<strong class="mono">${esc(g.branch || (g.detached ? "detached" : "-"))}</strong>`, badge(g.dirty ? "dirty" : "clean", g.dirty ? "b-warn" : "b-ok"), meta + counts);
  const fileRows = files.length
    ? files.map((f) => {
        const fp = typeof f === "string" ? f : f.oldPath ? `${f.oldPath} → ${f.path}` : f.path || "";
        const st = typeof f === "string" ? "M" : f.status || f.xy || f.code || (f.untracked ? "?" : "M");
        const ins = f?.insertions ?? f?.added, del = f?.deletions ?? f?.removed;
        return `<div class="git-file">${badge(st)}<span class="mono trunc grow" title="${esc(fp)}">${esc(fp)}</span>${ins != null ? `<span class="stat-add">+${esc(ins)}</span>` : ""}${del != null ? `<span class="stat-del">-${esc(del)}</span>` : ""}</div>`;
      }).join("")
    : `<div class="muted">No modified files.</div>`;
  return `<div class="stack">${summary}${fileRows}</div>`;
}

function renderDrawer(swarm) {
  const ins = state.inspector, m = swarm?.memberByName.get(ins.worker);
  if (!swarm || !m) return "";
  const detail = ins.detail?.member?.name === m.name ? ins.detail : null;
  const live = !m.killed && m.state !== "killed", tokens = m.usage?.totalTokens || 0;
  let body = "";
  if (ins.error) body = `<div class="banner danger"><div class="banner-title">Failed to load worker detail</div><div>${esc(ins.error)}</div></div>`;
  else if (!detail && ins.loading) body = emptyBox("", `Loading @${esc(m.name)}…`);
  else if (ins.tab === "output") {
    const lastMsg = [...(detail?.transcript || [])].reverse().find((e) => (e?.item?.type || e?.type) === "agentMessage");
    const text = detail?.liveText || lastMsg?.item?.text || lastMsg?.text || "";
    const hdr = `<div class="row between" style="margin-bottom:8px"><div class="row"><span class="section-label">Latest Output</span>${m.state === "working" && detail?.liveText ? badge("LIVE", "b-info") : ""}</div><button id="btn-toggle-raw" class="btn btn-xs" type="button">${ins.raw ? "Markdown" : "Raw"}</button></div>`;
    body = hdr + (ins.raw ? `<pre class="raw-box">${esc(text || "No output yet.")}</pre>` : `<div class="md-box">${renderMarkdown(text)}</div>`);
  } else if (ins.tab === "activity") {
    const items = detail?.transcript || [];
    body = items.length ? `<div class="stack">${items.map(renderTranscriptItem).join("")}</div>` : emptyBox("", "No activity recorded yet.");
  } else body = renderGitTab(detail?.git);
  const headTop = `<div class="row"><strong>@${esc(m.name)}</strong>${stateBadge(m)}</div><div class="row">${workerActionBtns(m, live)}<button id="btn-close-drawer" class="btn btn-xs" type="button" aria-label="Close inspector">✕</button></div>`;
  const headSub = `<span class="mono">${esc(m.resolvedModel || m.model || "default")}${m.effort ? `/${esc(m.effort)}` : ""}</span><span>${esc(m.sandbox || "read-only")}</span><span>${esc(m.turns || 0)} turns</span>${tokens ? `<span>${esc(fmtNum(tokens))} tok</span>` : ""}`;
  const tabBtns = [["output", "Output"], ["activity", "Activity"], ["git", "Git"]].map(([id, label]) => `<button class="tab-btn ${ins.tab === id ? "active" : ""}" type="button" data-inspect-tab-btn="${id}">${label}</button>`).join("");
  return `<div class="drawer-head"><div class="row between">${headTop}</div><div class="row muted mt">${headSub}</div></div><div class="drawer-tabs">${tabBtns}</div><div id="drawer-body" class="drawer-body">${body}</div>`;
}

function syncComposer() {
  const bar = $("composer-bar"), select = $("composer-channel"), input = $("composer-input"), btn = $("composer-send");
  if (!bar || !select || !input || !btn) return;
  const visible = Boolean(state.swarm && state.activeTab === "board");
  bar.classList.toggle("hidden", !visible);
  if (!visible) return;
  const writable = state.swarm.channels.filter((c) => !c.archived);
  const sig = writable.map((c) => c.name).join(",");
  if (select.dataset.sig !== sig) {
    select.dataset.sig = sig;
    if (!writable.some((c) => c.name === state.composerChannel)) state.composerChannel = writable[0]?.name || "main";
    select.innerHTML = writable.map((c) => `<option value="${esc(c.name)}">#${esc(c.name)}</option>`).join("");
  }
  if (writable.some((c) => c.name === state.composerChannel)) select.value = state.composerChannel;
  select.disabled = input.disabled = btn.disabled = state.busyAction || !state.connected || !state.canCallServer;
}

function render({ silent = false } = {}) {
  const topSlot = $("topbar-slot"), tabsSlot = $("tabs-slot"), contentSlot = $("content-slot"), drawerSlot = $("drawer-slot");
  if (!topSlot || !tabsSlot || !contentSlot || !drawerSlot) return;
  const swarm = state.swarm;
  const topFocused = document.activeElement?.tagName === "SELECT" && topSlot.contains(document.activeElement);
  if (!(silent && topFocused)) updateSlot(topSlot, state.data ? renderTopbar(state.data) : "");
  updateSlot(tabsSlot, renderTabs(swarm));

  if (!(silent && document.activeElement?.matches?.("[data-model-swap]"))) {
    const html = !state.data
      ? emptyBox(
          state.error ? "Connection failed" : state.connecting ? "Connecting to Codex Swarm…" : "Loading…",
          esc(state.error || "Syncing swarm board and roster."),
          `<button id="btn-retry" class="btn btn-primary" type="button"${state.connecting ? " disabled" : ""}>${state.connecting ? "Connecting…" : "Retry"}</button>`
        )
      : !swarm
        ? emptyBox("No active Codex Swarm", "Spawn workers to monitor threads, board posts, and live activity.", `<button id="btn-empty-refresh" class="btn btn-primary" type="button">Refresh</button>`)
        : state.activeTab === "board" ? renderBoard(swarm) : state.activeTab === "members" ? renderMembers(swarm) : renderOverview(swarm);
    updateSlot(contentSlot, html, true);
  }

  const showDrawer = Boolean(swarm && state.inspector.worker && swarm.memberByName.has(state.inspector.worker));
  drawerSlot.classList.toggle("hidden", !showDrawer);
  if (showDrawer) {
    const prevY = $("drawer-body")?.scrollTop || 0;
    if (updateSlot(drawerSlot, renderDrawer(swarm)) && $("drawer-body")) $("drawer-body").scrollTop = prevY;
  }
  syncComposer();
  updateCountdowns();
}

const shell = $("app-shell");
shell.addEventListener("change", (e) => {
  const el = e.target;
  if (el.id === "swarm-select") { state.selectedSwarmId = el.value || null; void refreshState(); }
  else if (el.id === "tier-select") changeQuotaTier(el.value);
  else if (el.id === "composer-channel") state.composerChannel = el.value || "main";
  else if (el.dataset?.modelSwap) runWorkerAction("model", el.dataset.modelSwap, { model: el.value || null });
});

shell.addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn || btn.disabled) return;
  const d = btn.dataset;
  if (["btn-refresh", "btn-retry", "btn-empty-refresh"].includes(btn.id)) return void refreshState();
  if (btn.id === "btn-live") { state.autoRefresh = !state.autoRefresh; render(); return schedulePoll(); }
  if (btn.id === "btn-close-drawer") { state.inspector.worker = null; return render(); }
  if (btn.id === "btn-toggle-raw") { state.inspector.raw = !state.inspector.raw; return render(); }
  if (btn.id === "composer-send") return postComposerMessage();
  if (d.tab) state.activeTab = d.tab;
  else if (d.channel) {
    state.selectedChannel = d.channel;
    const ch = state.swarm?.channels.find((c) => c.name === d.channel && !c.archived);
    if (ch) state.composerChannel = ch.name;
  } else if (d.jumpChannel) { state.activeTab = "board"; state.selectedChannel = state.composerChannel = d.jumpChannel; }
  else if (d.expandPost) { const s = Number(d.expandPost); state.expandedPosts.has(s) ? state.expandedPosts.delete(s) : state.expandedPosts.add(s); }
  else if (d.inspect) return openInspector(d.inspect, d.inspectTab || "output");
  else if (d.inspectTabBtn) state.inspector.tab = d.inspectTabBtn;
  else if (d.interrupt) return runWorkerAction("interrupt", d.interrupt);
  else if (d.kill) return runWorkerAction("kill", d.kill);
  else return;
  render();
});

$("composer-input")?.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); postComposerMessage(); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.inspector.worker) { state.inspector.worker = null; render(); } });
document.addEventListener("visibilitychange", () => {
  clearTimeout(timers.poll);
  updateCountdowns();
  if (!document.hidden && state.autoRefresh && state.connected && state.canCallServer) void refreshState({ silent: true });
});

async function boot() {
  if (state.connecting) return;
  Object.assign(state, { connecting: true, error: null });
  render();
  const gen = ++seqs.connect;
  await closeInst(app);
  app = null;

  const inst = new App({ name: "Codex Swarm", version: "0.5.0" }, {});
  // Register handlers before connect() so initial tool notifications are never dropped.
  inst.ontoolinput = ({ arguments: args }) => { if (gen === seqs.connect && args?.swarmId) { seqs.state++; state.selectedSwarmId = args.swarmId; } };
  inst.ontoolresult = (result) => {
    if (gen !== seqs.connect) return;
    seqs.state++;
    if (result?.isError) { state.error = result?.content?.[0]?.text || "Tool call failed"; render(); return schedulePoll(); }
    if (result?.structuredContent) {
      ingestState(result.structuredContent);
      render();
      if (state.inspector.worker) void loadWorkerDetail();
      schedulePoll();
    }
  };
  inst.onhostcontextchanged = (ctx) => { if (gen === seqs.connect) applyTheme(ctx); };

  let timeoutId = null;
  try {
    await Promise.race([
      inst.connect(),
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("MCP App initialization timed out")), 8000); }),
    ]);
    if (gen !== seqs.connect) return closeInst(inst);
    app = inst;
    state.connected = true;
    state.canCallServer = Boolean(app.getHostCapabilities?.()?.serverTools ?? true);
    applyTheme(app.getHostContext());
    if (!state.data && state.canCallServer) await refreshState({ silent: true });
    else render();
    schedulePoll();
  } catch (err) {
    await closeInst(inst);
    if (gen === seqs.connect) {
      Object.assign(state, { connected: false, error: err instanceof Error ? err.message : String(err) });
      app = null;
      render();
    }
  } finally {
    clearTimeout(timeoutId);
    if (gen === seqs.connect) { state.connecting = false; if (!state.connected) render(); }
  }
}

void boot();
