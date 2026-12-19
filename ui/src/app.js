import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

let app = null;
const seqs = { connect: 0, state: 0, detail: 0 };
const timers = { poll: null, countdown: null, toast: null };
const lastHtml = new WeakMap();
const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const blankInspector = () => ({ worker: null, tab: "stream", raw: false, detail: null, sig: "", loading: false, error: null, openFolds: new Set() });

const state = {
  connected: false, connecting: false, canCallServer: true,
  data: null, swarm: null, models: [], selectedSwarmId: null,
  activeTab: "overview", selectedChannel: "*", boardQuery: "", expandedPosts: new Set(),
  inspector: blankInspector(), autoRefresh: true, busyAction: false,
  confirmKill: null, confirmDeleteSwarm: null, composerChannel: "main", error: null, lastUpdated: "",
};

const $ = (id) => document.getElementById(id);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const badge = (text, cls = "b-muted") => `<span class="badge ${cls}">${esc(text)}</span>`;
const workerLink = (name, tab = "stream") => `<button class="btn-link" type="button" data-inspect="${esc(name)}" data-inspect-tab="${esc(tab)}">@${esc(name)}</button>`;
const retryLeft = (ms) => `${Math.max(0, Math.ceil((ms - Date.now()) / 1000))}s`;
const fmtNum = (n) => (!Number.isFinite(n) ? "0" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const fmtTime = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleTimeString([], { hour12: false }) : "");
const emptyBox = (title, sub = "", btn = "") => `<div class="empty">${title ? `<div class="empty-title">${title}</div>` : ""}${sub ? `<div class="muted">${sub}</div>` : ""}${btn}</div>`;
const closeInst = (inst) => Promise.resolve(inst?.close?.()).catch(() => {});
const clipText = (s, max = 14000) => { const t = String(s || ""); return t.length > max ? `${t.slice(0, max)}\n… [truncated ${t.length - max} chars]` : t; };

const ICONS = {
  trash: `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/></svg>`,
  refresh: `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.8h-2.8"/></svg>`,
  stop: `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>`,
  chev: `<svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`,
};

function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(timers.toast);
  timers.toast = setTimeout(() => el.classList.remove("show"), 2600);
}

function updateSlot(el, html, keepScroll = false) {
  if (!el || lastHtml.get(el) === html) return false;
  const prevY = keepScroll ? el.scrollTop : 0;
  lastHtml.set(el, html);
  el.innerHTML = html;
  if (keepScroll) el.scrollTop = prevY;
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
    const lines = seg.split("\n");
    let listTag = null;
    const endList = () => { if (listTag) out.push(`</${listTag}>`); listTag = null; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i], trimmed = line.trim();
      // Markdown pipe tables
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|?[\s:-]+\|/.test(lines[i + 1].trim())) {
        endList();
        const parseRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) { rows.push(parseRow(lines[i])); i++; }
        i--;
        out.push(`<div class="md-table-wrap"><table><thead><tr>${headers.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.+)$/);
      if (h) { endList(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
      else if (/^---+$/.test(trimmed)) { endList(); out.push("<hr />"); }
      else if (/^>\s?/.test(trimmed)) { endList(); out.push(`<blockquote>${inline(trimmed.replace(/^>\s?/, ""))}</blockquote>`); }
      else if (/^\s*[-*]\s+/.test(line)) {
        if (listTag !== "ul") { endList(); out.push("<ul>"); listTag = "ul"; }
        out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      } else if (/^\s*\d+\.\s+/.test(line)) {
        if (listTag !== "ol") { endList(); out.push("<ol>"); listTag = "ol"; }
        out.push(`<li>${inline(line.replace(/^\s*\d+\.\s+/, ""))}</li>`);
      } else { endList(); if (trimmed) out.push(`<p>${inline(line)}</p>`); }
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
  const workers = members.filter((m) => m.name !== "coordinator" && m.role !== "coordinator");
  const counts = new Map();
  for (const p of posts) counts.set(p.channel || "main", (counts.get(p.channel || "main") || 0) + 1);
  const chMap = new Map(toList(raw.channels).filter((c) => c?.name).map((c) => [c.name, { ...c, postCount: c.postCount ?? counts.get(c.name) ?? 0 }]));
  if (!chMap.has("main")) chMap.set("main", { name: "main", topic: "Main swarm board", archived: false, postCount: counts.get("main") || 0 });
  const channels = [...chMap.values()].sort((a, b) =>
    a.name === "main" ? -1 : b.name === "main" ? 1 : Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.name.localeCompare(b.name)
  );
  return { meta: raw.meta, channels, members, workers, memberByName: new Map(members.map((m) => [m.name, m])), posts, plan: raw.plan || null, worktreeOverview: raw.worktreeOverview || null };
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
    Boolean(state.swarm?.workers.some((m) => !m.killed && (m.state === "working" || m.retrying || m.queued)));
}
const workerSig = (m) => (m ? [m.state, m.retrying, m.turns, m.model, m.effort, m.last_post_seq, m.lastActivity, m.lastError?.at].join("|") : "");

function getEffortOptions(modelId, resolvedModel, currentEffort) {
  const target = modelId || resolvedModel || "";
  const found = state.models.find((m) => m.id === target) || state.models.find((m) => m.isDefault);
  const levels = Array.isArray(found?.reasoningLevels) && found.reasoningLevels.length ? found.reasoningLevels : DEFAULT_EFFORTS;
  return currentEffort && !levels.includes(currentEffort) ? [...levels, currentEffort] : levels;
}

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
    const id = typeof m === "string" ? m : m?.slug || m?.id || m?.model || "";
    const levels = Array.isArray(m?.reasoningLevels) ? m.reasoningLevels : [];
    return id ? { id, label: m?.displayName && m.displayName !== id ? `${m.displayName} (${id})` : id, reasoningLevels: levels, isDefault: Boolean(m?.isDefault) } : null;
  }).filter(Boolean);
  state.error = null;
  state.lastUpdated = fmtTime(payload.generatedAt || new Date().toISOString());
  const nextId = state.swarm?.meta?.swarmId || null;
  state.selectedSwarmId = nextId || payload.selectedSwarmId || payload.swarms?.[0]?.swarmId || null;
  if (prevId !== nextId) {
    Object.assign(state, { selectedChannel: "*", boardQuery: "", confirmKill: null, confirmDeleteSwarm: null, composerChannel: "main", inspector: blankInspector() });
    state.expandedPosts.clear();
    if ($("composer-channel")) $("composer-channel").dataset.sig = "";
  }
  if (state.swarm && (!state.inspector.worker || !state.swarm.memberByName.has(state.inspector.worker))) {
    state.inspector.worker = state.swarm.workers[0]?.name || null;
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
  if (!same) { ins.detail = null; ins.openFolds.clear(); render(); }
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
    const m = state.activeTab === "agents" && state.inspector.worker && state.swarm?.memberByName.get(state.inspector.worker);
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
    timers.poll = setTimeout(() => void refreshState({ silent: true }), hasActiveWork() ? 1800 : 8000);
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

function deleteSwarmAction(swarmId) {
  if (!swarmId) return;
  if (state.confirmDeleteSwarm?.id !== swarmId || Date.now() > state.confirmDeleteSwarm.until) {
    state.confirmDeleteSwarm = { id: swarmId, until: Date.now() + 4500 };
    render();
    showToast("Click Delete again to remove this swarm");
    setTimeout(() => { if (state.confirmDeleteSwarm?.id === swarmId && Date.now() >= state.confirmDeleteSwarm.until) { state.confirmDeleteSwarm = null; render(); } }, 4600);
    return;
  }
  state.confirmDeleteSwarm = null;
  void runBusy(async () => {
    const res = await callAppTool("app_delete_swarm", { swarmId });
    if (state.selectedSwarmId === swarmId) state.selectedSwarmId = res?.nextActiveSwarmId || null;
    showToast(`Deleted swarm ${swarmId}`);
  }, "Delete swarm failed");
}

function postComposerMessage() {
  const input = $("composer-input");
  const swarmId = state.swarm?.meta?.swarmId;
  const raw = input?.value.trim();
  if (!raw || !swarmId) return;
  const isAgentMode = state.activeTab === "agents" && state.inspector.worker;
  const worker = isAgentMode ? state.swarm.memberByName.get(state.inspector.worker) : null;
  const defaultCh = worker ? (worker.channels?.find((c) => c !== "main") || "main") : ($("composer-channel")?.value || state.composerChannel || "main");
  const text = worker && !raw.startsWith("@") ? `@${worker.name} ${raw}` : raw;
  void runBusy(async () => {
    await callAppTool("app_post_message", { swarmId, channel: defaultCh, text });
    input.value = "";
    showToast(worker ? `Sent to @${worker.name}` : `Posted to #${defaultCh}`);
  }, "Post failed", syncComposer);
}

function runWorkerAction(action, name, extra = {}) {
  const swarmId = state.swarm?.meta?.swarmId;
  if (!swarmId || !name) return;
  if (action === "kill") {
    if (state.confirmKill?.name !== name || Date.now() > state.confirmKill.until) {
      state.confirmKill = { name, until: Date.now() + 4500 };
      render();
      showToast(`Click Kill again to terminate @${name}`);
      setTimeout(() => { if (state.confirmKill?.name === name && Date.now() >= state.confirmKill.until) { state.confirmKill = null; render(); } }, 4600);
      return;
    }
    state.confirmKill = null;
  }
  void runBusy(async () => {
    await callAppTool("app_worker_action", { swarmId, action, name, ...extra });
    const label = action === "kill" ? `Killed @${name}` : action === "interrupt" ? `Stopped @${name}` :
      extra.effort !== undefined && extra.model === undefined ? `Reasoning @${name}: ${extra.effort || "default"}` : `Model @${name}: ${extra.model || "default"}`;
    showToast(label);
  }, `${action} @${name} failed`);
}

function openAgent(name, tab = "stream") {
  if (!state.swarm?.memberByName.has(name) || name === "coordinator") return;
  const changed = state.inspector.worker !== name;
  state.activeTab = "agents";
  state.inspector = changed ? { ...blankInspector(), worker: name, tab } : { ...state.inspector, tab };
  render();
  void loadWorkerDetail(changed || !state.inspector.detail);
}

function renderTopbar(data) {
  const { active = 0, max = data?.quotaTier?.maxConcurrent || 24, queued = 0 } = data?.slots || {};
  const working = active > 0 || Boolean(state.swarm?.workers.some((m) => !m.killed && m.state === "working"));
  const pending = queued > 0 || Boolean(state.swarm?.workers.some((m) => !m.killed && m.retrying));
  const pillCls = active >= max ? "b-err" : active >= Math.ceil(max * 0.75) ? "b-warn" : "";
  const swarms = data?.swarms || [], curId = state.selectedSwarmId;
  const delConfirm = curId && state.confirmDeleteSwarm?.id === curId && Date.now() <= state.confirmDeleteSwarm.until;
  const swarmOpts = swarms.length
    ? swarms.map((s) => {
        const live = s.liveCount ?? s.memberCount ?? 0, busy = s.workingCount ?? 0;
        const label = `${s.title || s.swarmId} (${busy > 0 ? `${busy}/${live}` : live})${s.doneAt ? " ✓" : ""}`;
        return `<option value="${esc(s.swarmId)}"${s.swarmId === curId ? " selected" : ""}>${esc(label)}</option>`;
      }).join("")
    : `<option value="">No swarms</option>`;
  const tiers = data?.quotaTiers || [];
  const dis = state.busyAction || !state.connected || !state.canCallServer ? " disabled" : "";
  const tierHtml = tiers.length
    ? `<select id="tier-select" class="ctrl-select xs" aria-label="Quota tier"${dis}>${tiers.map((t) => `<option value="${esc(t.id)}"${t.id === data?.quotaTier?.id ? " selected" : ""}>${esc(t.shortLabel || t.id)}</option>`).join("")}</select>`
    : "";
  const delBtn = curId ? `<button class="btn btn-xs ${delConfirm ? "btn-danger" : "btn-ghost btn-icon"}" type="button" data-delete-swarm="${esc(curId)}" title="Delete current swarm"${dis}>${ICONS.trash}${delConfirm ? "Delete?" : ""}</button>` : "";
  return `<div class="topbar">
    <div class="brand"><span class="dot ${working ? "d-working pulse" : pending ? "d-stopped pulse" : "d-waiting"}"></span><span>Codex Swarm</span></div>
    <div class="swarm-picker"><select id="swarm-select" class="ctrl-select" aria-label="Select swarm">${swarmOpts}</select>${delBtn}</div>
    <div class="grow"></div>
    <span class="slot-pill ${pillCls}" title="Concurrency slots">${esc(active)}/${esc(max)}${queued > 0 ? ` +${esc(queued)}` : ""}</span>
    ${tierHtml}
    <button id="btn-live" class="btn btn-xs" type="button" aria-pressed="${state.autoRefresh}"><span class="dot ${state.autoRefresh ? "d-waiting" : "d-killed"}"></span>${state.autoRefresh ? "Live" : "Paused"}</button>
    <button id="btn-refresh" class="btn btn-xs btn-icon" type="button" title="Refresh">${ICONS.refresh}</button>
  </div>${state.error ? `<div class="error-bar" role="status">Sync error: ${esc(state.error)}</div>` : ""}`;
}

function renderTabs(swarm) {
  if (!swarm) return "";
  const live = swarm.workers.filter((m) => !m.killed);
  const working = live.filter((m) => m.state === "working").length;
  const alerts = live.filter((m) => m.lastError || m.retrying).length + (swarm.worktreeOverview?.status && swarm.worktreeOverview.status !== "clean" ? 1 : 0);
  const tabs = [
    ["overview", "Overview", alerts > 0 ? badge(alerts, "b-warn") : ""],
    ["agents", "Agents", badge(`${working}/${live.length}`, working > 0 ? "b-info" : "b-muted")],
    ["board", "Board", badge(swarm.posts.length)],
  ];
  const cwdBase = swarm.meta.cwd ? swarm.meta.cwd.split("/").filter(Boolean).pop() : "";
  const btns = tabs.map(([id, label, b]) => `<button class="seg-btn ${state.activeTab === id ? "active" : ""}" type="button" role="tab" aria-selected="${state.activeTab === id}" data-tab="${id}">${label}${b}</button>`).join("");
  const meta = `${swarm.meta.doneAt ? badge("Done", "b-ok") : ""}${cwdBase ? `<span class="mono" title="${esc(swarm.meta.cwd)}">${esc(cwdBase)}</span>` : ""}${state.lastUpdated ? `<span>${esc(state.lastUpdated)}</span>` : ""}`;
  return `<div class="nav-bar" role="tablist"><div class="seg">${btns}</div><div class="nav-meta">${meta}</div></div>`;
}

function renderOverview(swarm) {
  const parts = [];
  const wt = swarm.worktreeOverview;
  if (wt?.status && wt.status !== "clean") {
    const items = (wt.overlaps || []).slice(0, 5).map((ov) =>
      `<div class="mono">${workerLink(ov.a, "git")} ↔ ${workerLink(ov.b, "git")}: ${esc((ov.paths || []).slice(0, 4).join(", "))}</div>`
    ).join("");
    parts.push(`<div class="banner ${wt.status === "overlap" ? "danger" : ""}"><div class="banner-title">Worktree ${esc(wt.status)}</div>${items || `<div class="muted">Inspect agent Git tabs before integrating.</div>`}</div>`);
  }
  const live = swarm.workers.filter((m) => !m.killed);
  const cnt = (st) => live.filter((m) => m.state === st).length;
  const goalTitle = swarm.plan?.goal?.title || (typeof swarm.plan?.goal === "string" ? swarm.plan.goal : "") || swarm.meta.title || swarm.meta.swarmId;
  const goalLine = swarm.plan?.goal?.line || swarm.meta.cwd || "";
  parts.push(`<div class="card"><div class="row between"><strong>${esc(goalTitle)}</strong><div class="row">${cnt("working") ? badge(`${cnt("working")} working`, "b-info") : ""}${badge(`${cnt("waiting")} waiting`, "b-ok")}${cnt("stopped") ? badge(`${cnt("stopped")} stopped`, "b-warn") : ""}${swarm.meta.doneAt ? badge("Completed", "b-ok") : ""}</div></div>${goalLine ? `<div class="muted mono trunc mt" title="${esc(goalLine)}">${esc(goalLine)}</div>` : ""}</div>`);

  const errWorkers = live.filter((m) => m.lastError || m.retrying);
  const stalls = swarm.posts.filter((p) => p.kind === "stall" || /\[stall\]/i.test(p.text || "")).slice(-3).reverse();
  if (errWorkers.length || stalls.length) {
    const rows = [
      ...errWorkers.map((m) => `<div class="list-row"><div class="grow"><div class="row">${workerLink(m.name, "stream")}${stateBadge(m)}</div><div class="muted trunc">${esc(m.lastError?.message || m.lastActivity || "Retrying")}</div></div></div>`),
      ...stalls.map((p) => `<div class="list-row"><div class="grow"><span class="mono">#${esc(p.seq)}</span> <span class="muted">${esc(fmtTime(p.ts))}</span><div class="post-body">${formatPostText(p.text)}</div></div><button class="btn btn-xs" type="button" data-jump-channel="${esc(p.channel || "main")}">Board</button></div>`),
    ].join("");
    parts.push(`<div class="banner"><div class="banner-title">Needs Attention</div><div class="stack-sm">${rows}</div></div>`);
  }

  if (swarm.workers.length) {
    const cards = swarm.workers.map((m) => {
      const mdl = `${m.resolvedModel || m.model || "default"}${m.effort ? ` · ${m.effort}` : ""}`;
      const act = m.lastError?.message || m.lastActivity || (m.killed ? "Terminated" : "Idle on board");
      const ws = m.workspace?.mode === "worktree" ? badge(m.workspace.branch || "worktree") : "";
      return `<button class="agent-card" type="button" data-inspect="${esc(m.name)}"><div class="row between"><div class="row nowrap"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span><strong class="trunc">@${esc(m.name)}</strong></div>${stateBadge(m)}</div><div class="row"><span class="mono muted trunc">${esc(mdl)}</span>${ws}</div><div class="sub trunc">${esc(act)}</div></button>`;
    }).join("");
    parts.push(`<div class="section-label">Agents</div><div class="grid">${cards}</div>`);
  } else parts.push(`<div class="card"><div class="muted">No Codex workers in this swarm yet.</div></div>`);

  const swarms = state.data?.swarms || [];
  if (swarms.length > 1) {
    const rows = swarms.map((s) => {
      const cur = s.swarmId === swarm.meta.swarmId;
      const confirming = state.confirmDeleteSwarm?.id === s.swarmId && Date.now() <= state.confirmDeleteSwarm.until;
      return `<div class="list-row"><div class="grow"><div class="row"><strong>${esc(s.title || s.swarmId)}</strong>${cur ? badge("active", "b-info") : ""}${s.doneAt ? badge("done", "b-ok") : ""}</div><div class="muted mono">${esc(s.swarmId)} · ${esc(s.liveCount ?? 0)} live · #${esc(s.head || 0)}</div></div><div class="row">${!cur ? `<button class="btn btn-xs" type="button" data-select-swarm="${esc(s.swarmId)}">Open</button>` : ""}<button class="btn btn-xs ${confirming ? "btn-danger" : "btn-ghost"}" type="button" data-delete-swarm="${esc(s.swarmId)}">${ICONS.trash}${confirming ? "Confirm" : "Delete"}</button></div></div>`;
    }).join("");
    parts.push(`<div class="section-label">Swarm History (${swarms.length})</div><div class="stack-sm">${rows}</div>`);
  }
  return `<div class="scroll-pane"><div class="stack">${parts.join("")}</div></div>`;
}

function renderModelControls(m, live) {
  const canSwap = live && (m.state === "waiting" || m.state === "stopped");
  const dis = !canSwap || state.busyAction ? " disabled" : "";
  const title = canSwap ? "" : ` title="Switchable when agent is waiting or stopped"`;
  const curModel = m.model || "";
  const mOpts = [`<option value=""${curModel === "" ? " selected" : ""}>${esc(m.resolvedModel ? `default (${m.resolvedModel})` : "default")}</option>`];
  const seen = new Set(state.models.map((mod) => (mOpts.push(`<option value="${esc(mod.id)}"${curModel === mod.id ? " selected" : ""}>${esc(mod.label)}</option>`), mod.id)));
  if (curModel && !seen.has(curModel)) mOpts.push(`<option value="${esc(curModel)}" selected>${esc(curModel)}</option>`);
  const curEffort = m.effort || "";
  const efforts = getEffortOptions(curModel, m.resolvedModel, curEffort);
  const eOpts = [`<option value=""${curEffort === "" ? " selected" : ""}>Effort: default</option>`, ...efforts.map((lv) => `<option value="${esc(lv)}"${curEffort === lv ? " selected" : ""}>Effort: ${esc(lv)}</option>`)];
  return `<div class="row">
    <select class="ctrl-select sm" data-model-swap="${esc(m.name)}" aria-label="Model"${dis}${title}>${mOpts.join("")}</select>
    <select class="ctrl-select xs" data-effort-swap="${esc(m.name)}" aria-label="Reasoning effort"${dis}${title}>${eOpts.join("")}</select>
    ${badge(m.sandbox || "read-only")}
    ${m.workspace?.mode === "worktree" ? badge(m.workspace.branch || "worktree", "b-info") : ""}
  </div>`;
}

function renderStreamEntry(entry, idx, openFolds) {
  const item = entry?.item || entry || {}, type = item.type || entry?.type || entry?.kind || "system";
  const ts = entry?.ts ? fmtTime(entry.ts) : "";
  const foldKey = `${type}:${idx}:${entry?.ts || ""}`;
  const isOpen = openFolds.has(foldKey);

  if (type === "agentMessage") {
    const text = item.text || entry?.text || "";
    return `<article class="msg-card"><div class="msg-card-head"><span>Response</span><span>${esc(ts)}</span></div><div class="md-box">${renderMarkdown(text)}</div></article>`;
  }
  const stepCard = (tag, cls, summary, detailText) => {
    const hasDetail = Boolean(detailText && String(detailText).trim());
    const headAttr = hasDetail ? `data-fold="${esc(foldKey)}" aria-expanded="${isOpen}"` : `class="step-head no-fold" disabled`;
    return `<div class="step-card ${isOpen ? "open" : ""}">
      <button ${hasDetail ? `class="step-head" type="button" ${headAttr}` : `type="button" ${headAttr}`}>
        ${hasDetail ? ICONS.chev : ""}${badge(tag, cls)}<span class="mono trunc grow">${esc(summary)}</span>${ts ? `<span class="muted">${esc(ts)}</span>` : ""}
      </button>
      ${isOpen && hasDetail ? `<div class="step-body">${esc(clipText(detailText))}</div>` : ""}
    </div>`;
  };
  if (type === "commandExecution" || type === "command") {
    const exit = item.exitCode != null ? `exit ${item.exitCode}` : item.status || "";
    const out = item.aggregatedOutput || item.output || "";
    return stepCard(exit || "cmd", item.exitCode ? "b-err" : "b-info", item.command || item.label || "command", out || "(no output)");
  }
  if (type === "fileChange" || type === "file") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const summary = changes.map((c) => `${c.kind || "edit"} ${c.path || ""}`).join(", ") || item.path || "File change";
    return stepCard("file", "b-warn", summary, changes.map((c) => c.diff).filter(Boolean).join("\n\n"));
  }
  if (type === "dynamicToolCall" || type === "tool") {
    const out = item.contentItems?.map((c) => c.text).filter(Boolean).join("\n") || item.result || "";
    const payload = [item.arguments ? `args: ${JSON.stringify(item.arguments, null, 2)}` : "", out ? `result: ${out}` : ""].filter(Boolean).join("\n\n");
    return stepCard(item.tool || item.name || "tool", item.success === false ? "b-err" : "b-ok", item.arguments?.text ? item.arguments.text.slice(0, 80) : (item.status || "called"), payload);
  }
  if (type === "error" || type === "retry") {
    return stepCard(type, type === "error" ? "b-err" : "b-warn", item.code || type, item.message || item.error?.message || item.detail || "");
  }
  return stepCard(type, "b-muted", (item.text || item.message || "").slice(0, 90), item.text || item.message || "");
}

function renderGitTab(g) {
  if (!g?.isGit) return emptyBox("", "No Git repository state for this agent.");
  const c = g.counts || {}, files = Array.isArray(g.files) ? g.files : [];
  const meta = `<div class="row muted mt"><span>base <code class="mono">${esc(String(g.baseCommit || "-").slice(0, 8))}</code></span><span>head <code class="mono">${esc(String(g.headCommit || "-").slice(0, 8))}</code></span>${g.commitsAhead ? `<span>+${esc(g.commitsAhead)} commits</span>` : ""}</div>`;
  const counts = `<div class="row mt"><span class="stat-add">+${esc(c.insertions || 0)}</span><span class="stat-del">-${esc(c.deletions || 0)}</span>${badge(`${c.totalFiles ?? files.length} files`)}${c.untracked ? badge(`${c.untracked} untracked`) : ""}${c.conflicted ? badge(`${c.conflicted} conflicted`, "b-err") : ""}</div>`;
  const summary = `<div class="card"><div class="row between"><strong class="mono">${esc(g.branch || (g.detached ? "detached" : "-"))}</strong>${badge(g.dirty ? "dirty" : "clean", g.dirty ? "b-warn" : "b-ok")}</div>${meta}${counts}</div>`;
  const rows = files.length ? files.map((f) => {
    const fp = typeof f === "string" ? f : f.oldPath ? `${f.oldPath} → ${f.path}` : f.path || "";
    const st = typeof f === "string" ? "M" : f.status || f.xy || f.code || (f.untracked ? "?" : "M");
    return `<div class="git-file">${badge(st)}<span class="mono trunc grow" title="${esc(fp)}">${esc(fp)}</span>${f?.insertions != null ? `<span class="stat-add">+${esc(f.insertions)}</span>` : ""}${f?.deletions != null ? `<span class="stat-del">-${esc(f.deletions)}</span>` : ""}</div>`;
  }).join("") : `<div class="muted">Working tree clean.</div>`;
  return `<div class="stack">${summary}${rows}</div>`;
}

function renderAgentsView(swarm) {
  if (!swarm.workers.length) return emptyBox("No Agents Yet", "Spawn Codex workers to inspect live conversations, switch reasoning effort, and review diffs.");
  const ins = state.inspector;
  const m = swarm.memberByName.get(ins.worker) || swarm.workers[0];
  if (ins.worker !== m.name) ins.worker = m.name;

  const rail = swarm.workers.map((w) => {
    const mdl = `${w.resolvedModel || w.model || "default"}${w.effort ? ` · ${w.effort}` : ""}`;
    return `<button class="rail-item ${w.name === m.name ? "active" : ""} ${w.killed ? "is-killed" : ""}" type="button" data-inspect="${esc(w.name)}">
      <div class="row between nowrap"><div class="row nowrap"><span class="dot d-${esc(w.killed ? "killed" : w.state || "waiting")}"></span><span class="rail-name trunc">@${esc(w.name)}</span></div>${w.state === "working" ? badge("run", "b-info") : w.lastError ? badge("err", "b-err") : ""}</div>
      <div class="muted mono trunc">${esc(mdl)}</div>
      <div class="muted trunc">${esc(w.lastError?.message || w.lastActivity || w.state)}</div>
    </button>`;
  }).join("");

  const detail = ins.detail?.member?.name === m.name ? ins.detail : null;
  const live = !m.killed && m.state !== "killed", tokens = m.usage?.totalTokens || 0;
  const confirming = state.confirmKill?.name === m.name && Date.now() <= state.confirmKill.until;
  const dis = state.busyAction ? " disabled" : "";
  const actions = [
    live && m.state === "working" ? `<button class="btn btn-xs btn-warn" type="button" data-interrupt="${esc(m.name)}"${dis}>${ICONS.stop}Stop</button>` : "",
    live ? `<button class="btn btn-xs btn-danger" type="button" data-kill="${esc(m.name)}"${dis}>${confirming ? "Confirm Kill" : "Kill"}</button>` : "",
  ].join("");

  let body = "";
  const items = detail?.transcript || [];
  if (ins.error) body = `<div class="banner danger"><div class="banner-title">Failed to load agent</div><div>${esc(ins.error)}</div></div>`;
  else if (!detail && ins.loading) body = emptyBox("", `Loading @${esc(m.name)}…`);
  else if (ins.tab === "stream") {
    const rows = items.map((e, i) => renderStreamEntry(e, i, ins.openFolds));
    if (detail?.liveText) rows.push(`<article class="msg-card"><div class="msg-card-head"><span>Streaming…</span>${badge("LIVE", "b-info")}</div><div class="md-box">${renderMarkdown(detail.liveText)}</div></article>`);
    body = rows.length ? `<div class="stack-sm">${rows.join("")}</div>` : emptyBox("", "No steps or messages recorded yet.");
  } else if (ins.tab === "final") {
    const lastMsg = [...items].reverse().find((e) => (e?.item?.type || e?.type) === "agentMessage");
    const text = detail?.liveText || lastMsg?.item?.text || lastMsg?.text || "";
    body = ins.raw ? `<pre class="raw-box">${esc(text || "No output yet.")}</pre>` : `<div class="msg-card"><div class="md-box">${renderMarkdown(text)}</div></div>`;
  } else body = renderGitTab(detail?.git);

  const subTabs = [["stream", `Conversation (${items.length})`], ["final", "Final Output"], ["git", "Git"]].map(([id, lbl]) =>
    `<button class="seg-btn ${ins.tab === id ? "active" : ""}" type="button" data-inspect-tab-btn="${id}">${esc(lbl)}</button>`
  ).join("");
  const rightTool = ins.tab === "final"
    ? `<button id="btn-toggle-raw" class="btn btn-xs" type="button">${ins.raw ? "Rendered" : "Raw"}</button>`
    : `<span class="muted mono">r#${esc(m.read_seq || 0)} · p#${esc(m.last_post_seq || 0)}</span>`;

  return `<div class="agents-layout">
    <aside class="agent-rail" aria-label="Agents">${rail}</aside>
    <section class="inspector-pane">
      <div class="insp-head">
        <div class="row between"><div class="row"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span><strong>@${esc(m.name)}</strong>${stateBadge(m)}<span class="muted">${esc(m.turns || 0)} turns${tokens ? ` · ${fmtNum(tokens)} tok` : ""}</span></div><div class="row">${actions}</div></div>
        ${renderModelControls(m, live)}
      </div>
      <div class="insp-subnav"><div class="seg">${subTabs}</div>${rightTool}</div>
      <div id="insp-body" class="insp-body">${body}</div>
    </section>
  </div>`;
}

function renderBoard(swarm) {
  const pills = [
    `<button class="pill ${state.selectedChannel === "*" ? "active" : ""}" type="button" data-channel="*">All (${swarm.posts.length})</button>`,
    ...swarm.channels.map((ch) => `<button class="pill ${state.selectedChannel === ch.name ? "active" : ""}" type="button" data-channel="${esc(ch.name)}">#${esc(ch.name)} (${esc(ch.postCount || 0)})${ch.archived ? ` ${badge("archived")}` : ""}</button>`),
  ].join("");
  const q = state.boardQuery.trim().toLowerCase();
  const posts = swarm.posts.filter((p) => (state.selectedChannel === "*" || (p.channel || "main") === state.selectedChannel) && (!q || `${p.agent} ${p.text}`.toLowerCase().includes(q)));
  const feed = posts.length ? posts.map((p) => {
    const text = String(p.text || ""), isLong = text.length > 360 || text.split("\n").length > 6, expanded = state.expandedPosts.has(p.seq);
    const agent = swarm.memberByName.has(p.agent) && p.agent !== "coordinator" ? workerLink(p.agent) : `<strong>@${esc(p.agent)}</strong>`;
    const kindTag = p.kind && p.kind !== "post" ? badge(p.kind, p.kind === "stall" ? "b-warn" : "b-info") : "";
    const head = `<span class="mono">#${esc(p.seq)}</span>${agent}${badge(`#${p.channel || "main"}`)}${kindTag}${p.autoPosted ? badge("auto") : ""}<span class="muted">${esc(fmtTime(p.ts))}</span>`;
    const toggle = isLong ? `<button class="btn btn-xs mt" type="button" data-expand-post="${esc(p.seq)}">${expanded ? "Collapse" : "Expand"}</button>` : "";
    return `<article class="post ${p.kind === "stall" ? "is-stall" : p.kind === "brief" ? "is-brief" : ""}"><div class="post-head">${head}</div><div class="post-body">${formatPostText(isLong && !expanded ? `${text.slice(0, 360)}…` : text)}</div>${toggle}</article>`;
  }).join("") : emptyBox("No matching posts");
  return `<div class="scroll-pane"><div class="pill-bar">${pills}<input id="board-search" class="search-box" type="text" value="${esc(state.boardQuery)}" placeholder="Filter posts…" aria-label="Filter posts" /></div><div id="board-feed" class="stack">${feed}</div></div>`;
}

function syncComposer() {
  const bar = $("composer-bar"), select = $("composer-channel"), target = $("composer-target"), input = $("composer-input"), btn = $("composer-send");
  if (!bar || !select || !input || !btn || !target) return;
  const activeWorker = state.activeTab === "agents" && state.inspector.worker ? state.swarm?.memberByName.get(state.inspector.worker) : null;
  const agentLive = Boolean(activeWorker && !activeWorker.killed);
  const visible = Boolean(state.swarm && (state.activeTab === "board" || agentLive));
  bar.classList.toggle("hidden", !visible);
  if (!visible) return;
  select.classList.toggle("hidden", agentLive);
  target.classList.toggle("hidden", !agentLive);
  if (agentLive) {
    target.textContent = `@${activeWorker.name}`;
    input.placeholder = `Message @${activeWorker.name}… (wakes or steers agent)`;
  } else {
    input.placeholder = "Post to board… (@worker, @#channel, @all)";
    const writable = state.swarm.channels.filter((c) => !c.archived);
    const sig = writable.map((c) => c.name).join(",");
    if (select.dataset.sig !== sig) {
      select.dataset.sig = sig;
      if (!writable.some((c) => c.name === state.composerChannel)) state.composerChannel = writable[0]?.name || "main";
      select.innerHTML = writable.map((c) => `<option value="${esc(c.name)}">#${esc(c.name)}</option>`).join("");
    }
    if (writable.some((c) => c.name === state.composerChannel)) select.value = state.composerChannel;
  }
  select.disabled = input.disabled = btn.disabled = state.busyAction || !state.connected || !state.canCallServer;
}

function render({ silent = false } = {}) {
  const topSlot = $("topbar-slot"), tabsSlot = $("tabs-slot"), mainSlot = $("main-slot");
  if (!topSlot || !tabsSlot || !mainSlot) return;
  const swarm = state.swarm;
  const topFocused = document.activeElement?.tagName === "SELECT" && topSlot.contains(document.activeElement);
  if (!(silent && topFocused)) updateSlot(topSlot, state.data ? renderTopbar(state.data) : "");
  updateSlot(tabsSlot, renderTabs(swarm));

  const mainFocused = silent && document.activeElement && mainSlot.contains(document.activeElement) && ["SELECT", "INPUT"].includes(document.activeElement.tagName);
  if (!mainFocused) {
    const prevScroll = mainSlot.querySelector(".scroll-pane, .insp-body")?.scrollTop || 0;
    const prevRail = mainSlot.querySelector(".agent-rail")?.scrollTop || 0;
    const html = !state.data
      ? emptyBox(state.error ? "Connection failed" : state.connecting ? "Connecting to Codex Swarm…" : "Loading…", esc(state.error || "Syncing swarm board and agents."), `<button id="btn-retry" class="btn btn-primary" type="button"${state.connecting ? " disabled" : ""}>${state.connecting ? "Connecting…" : "Retry"}</button>`)
      : !swarm
        ? emptyBox("No Active Codex Swarm", "Start a Codex swarm to inspect agent conversations, switch reasoning effort, and follow live boards.", `<button id="btn-empty-refresh" class="btn btn-primary" type="button">Refresh</button>`)
        : state.activeTab === "agents" ? renderAgentsView(swarm) : state.activeTab === "board" ? renderBoard(swarm) : renderOverview(swarm);
    if (updateSlot(mainSlot, html)) {
      const scroller = mainSlot.querySelector(".scroll-pane, .insp-body");
      if (scroller) scroller.scrollTop = prevScroll;
      const rail = mainSlot.querySelector(".agent-rail");
      if (rail) rail.scrollTop = prevRail;
    }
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
  else if (el.dataset?.effortSwap) runWorkerAction("model", el.dataset.effortSwap, { effort: el.value || null });
});

shell.addEventListener("input", (e) => {
  if (e.target.id === "board-search") {
    state.boardQuery = e.target.value;
    const feedEl = $("board-feed");
    if (feedEl && state.swarm) {
      const tmp = document.createElement("div");
      tmp.innerHTML = renderBoard(state.swarm);
      const nextFeed = tmp.querySelector("#board-feed");
      if (nextFeed) feedEl.innerHTML = nextFeed.innerHTML;
    }
  }
});

shell.addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn || btn.disabled) return;
  const d = btn.dataset;
  if (["btn-refresh", "btn-retry", "btn-empty-refresh"].includes(btn.id)) return void refreshState();
  if (btn.id === "btn-live") { state.autoRefresh = !state.autoRefresh; render(); return schedulePoll(); }
  if (btn.id === "btn-toggle-raw") { state.inspector.raw = !state.inspector.raw; return render(); }
  if (btn.id === "composer-send") return postComposerMessage();
  if (d.deleteSwarm) return deleteSwarmAction(d.deleteSwarm);
  if (d.selectSwarm) { state.selectedSwarmId = d.selectSwarm; return void refreshState(); }
  if (d.fold) {
    state.inspector.openFolds.has(d.fold) ? state.inspector.openFolds.delete(d.fold) : state.inspector.openFolds.add(d.fold);
    return render();
  }
  if (d.tab) {
    state.activeTab = d.tab;
    render();
    if (d.tab === "agents" && state.inspector.worker) void loadWorkerDetail(!state.inspector.detail);
    return;
  }
  if (d.channel) {
    state.selectedChannel = d.channel;
    const ch = state.swarm?.channels.find((c) => c.name === d.channel && !c.archived);
    if (ch) state.composerChannel = ch.name;
  } else if (d.jumpChannel) { state.activeTab = "board"; state.selectedChannel = state.composerChannel = d.jumpChannel; }
  else if (d.expandPost) { const s = Number(d.expandPost); state.expandedPosts.has(s) ? state.expandedPosts.delete(s) : state.expandedPosts.add(s); }
  else if (d.inspect) return openAgent(d.inspect, d.inspectTab || "stream");
  else if (d.inspectTabBtn) { state.inspector.tab = d.inspectTabBtn; render(); if (!state.inspector.detail) void loadWorkerDetail(true); return; }
  else if (d.interrupt) return runWorkerAction("interrupt", d.interrupt);
  else if (d.kill) return runWorkerAction("kill", d.kill);
  else return;
  render();
});

$("composer-input")?.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); postComposerMessage(); } });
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

  const inst = new App({ name: "Codex Swarm", version: "0.5.6" }, {});
  inst.ontoolinput = ({ arguments: args }) => { if (gen === seqs.connect && args?.swarmId) { seqs.state++; state.selectedSwarmId = args.swarmId; } };
  inst.ontoolresult = (result) => {
    if (gen !== seqs.connect) return;
    seqs.state++;
    if (result?.isError) { state.error = result?.content?.[0]?.text || "Tool call failed"; render(); return schedulePoll(); }
    if (result?.structuredContent) {
      ingestState(result.structuredContent);
      render();
      if (state.activeTab === "agents" && state.inspector.worker) void loadWorkerDetail();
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
