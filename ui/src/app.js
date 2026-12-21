import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

let app = null;
const seqs = { connect: 0, state: 0, detail: 0, rules: 0 };
const timers = { poll: null, countdown: null, toast: null };
const lastHtml = new WeakMap();
const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const blankInspector = () => ({ worker: null, tab: "stream", raw: false, detail: null, sig: "", loading: false, error: null, openFolds: new Set() });

const state = {
  connected: false, connecting: false, canCallServer: true,
  data: null, swarm: null, models: [],
  topView: "swarm", // "fleet" | "swarm" | "rules"
  rules: { loaded: false, loading: false, saving: false, dirty: false, confirmReset: null, data: null, draft: "", error: null },
  selectionMode: "auto", // "auto" | "pinned"
  pinnedSwarmId: null,
  confirmedSwarmId: null,
  contextId: null,
  selectionSeq: 0,
  pendingJump: null,
  activeTab: "overview", // "overview" | "agents" | "board"
  selectedChannel: "*", boardQuery: "", expandedPosts: new Set(),
  inspector: blankInspector(),
  autoRefresh: true, busyAction: false,
  pendingCap: false, editingCap: false, capDraft: null,
  composerKey: null, drafts: new Map(),
  confirmKill: null, confirmDeleteSwarm: null, composerChannel: "main", openMenu: null,
  error: null, lastUpdated: "",
};

const $ = (id) => document.getElementById(id);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const badge = (text, cls = "b-muted") => `<span class="badge ${cls}">${esc(text)}</span>`;
const HARNESS_LABELS = { codex: "Codex", claude: "Claude", pi: "Pi", omp: "OMP", dsh: "DSH" };
const harnessBadge = (h) => {
  const id = h && HARNESS_LABELS[h] ? h : "codex";
  return badge(HARNESS_LABELS[id], `b-${id}`);
};
const defaultEffortFor = (h) => (h === "omp" ? "max" : "medium");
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
  caret: `<svg class="dd-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>`,
};

function renderDropdown({ id, value, label, options, align = "left", btnCls = "", ariaLabel = "", title = "", disabled = "" }) {
  const isOpen = state.openMenu === id && !disabled;
  const menu = isOpen
    ? `<div class="dd-menu ${align === "right" ? "align-right" : ""}" role="listbox">${options.map((o) => {
        const sel = String(o.value) === String(value);
        return `<button class="dd-opt ${sel ? "selected" : ""}" type="button" role="option" aria-selected="${sel}" data-dd-pick="${esc(id)}" data-dd-val="${esc(o.value)}" title="${esc(o.label)}"><span class="dd-chk">${sel ? "✓" : ""}</span><span class="trunc">${esc(o.label)}</span></button>`;
      }).join("")}</div>`
    : "";
  return `<div class="dd ${isOpen ? "open" : ""}" data-dd="${esc(id)}"><button class="dd-btn ${btnCls}" type="button" data-dd-toggle="${esc(id)}" aria-haspopup="listbox" aria-expanded="${isOpen}" aria-label="${esc(ariaLabel)}"${title ? ` title="${esc(title)}"` : ""}${disabled}><span class="trunc">${esc(label)}</span>${ICONS.caret}</button>${menu}</div>`;
}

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
  const re = /(?<![A-Za-z0-9_.-])(@#[a-z0-9][a-z0-9_-]{0,23}|@[a-z0-9][a-z0-9_-]{0,31})\b|\[(done|stall)\]/gi;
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
  return out.join("") || `<p class="muted">暂无输出。</p>`;
}

function extractContextId(ctx) {
  if (!ctx || typeof ctx !== "object") return null;
  for (const key of ["conversationId", "contextId", "sessionId", "threadId"]) {
    if (typeof ctx[key] === "string" && ctx[key].trim()) return ctx[key].trim();
  }
  const ext = ctx.extensions || ctx.meta || ctx.metadata || ctx["com.google.antigravity/context"];
  if (ext && typeof ext === "object") {
    for (const key of ["conversationId", "contextId", "sessionId"]) {
      if (typeof ext[key] === "string" && ext[key].trim()) return ext[key].trim();
    }
  }
  return null;
}

function isUnscopedGlobalSnapshot(payload) {
  if (!state.contextId || !payload) return false;
  if (state.selectionMode === "pinned") return false;
  const src = payload.selectionSource;
  if ((src === "global_active" || src === "latest") && !payload.contextId) return true;
  return false;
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
  if (!chMap.has("main")) chMap.set("main", { name: "main", topic: "主公告板", archived: false, postCount: counts.get("main") || 0 });
  const channels = [...chMap.values()].sort((a, b) =>
    a.name === "main" ? -1 : b.name === "main" ? 1 : Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.name.localeCompare(b.name)
  );
  return {
    meta: raw.meta, channels, members, workers, memberByName: new Map(members.map((m) => [m.name, m])),
    posts, totalBoardPosts: raw.totalBoardPosts ?? posts.length, boardTruncated: Boolean(raw.boardTruncated),
    usageStatus: raw.usageStatus || "pending", reportedWorkers: raw.reportedWorkers ?? 0,
    totalWorkers: raw.totalWorkers ?? workers.length, cumulativeUsage: raw.cumulativeUsage || null,
    plan: raw.plan || null, worktreeOverview: raw.worktreeOverview || null,
  };
}

function stateBadge(m) {
  const st = m.killed ? "killed" : m.state || "waiting";
  if (m.retrying) {
    const ms = Date.parse(m.nextRetryAt);
    const cd = Number.isFinite(ms) ? ` · <span data-retry-at="${ms}">${retryLeft(ms)}</span>` : "";
    return `<span class="badge b-warn">重试 #${esc(m.retryCount || 1)}${cd}</span>`;
  }
  if (m.queued && st !== "working") return badge(m.queueReason === "serialized_non_git_writer" ? "串行排队" : "排队中", "b-warn");
  const labels = { working: "运行中", waiting: "待命", stopped: "已停止", killed: "已终止" };
  return badge(labels[st] || st, st === "working" ? "b-info" : st === "waiting" ? "b-ok" : st === "stopped" ? "b-warn" : "b-muted");
}

function hasActiveWork() {
  return (state.data?.slots?.active || 0) > 0 || (state.data?.slots?.queued || 0) > 0 ||
    (state.data?.fleet?.length || 0) > 0 ||
    Boolean(state.swarm?.workers.some((m) => !m.killed && (m.state === "working" || m.retrying || m.queued)));
}
const workerSig = (m) => (m ? [m.state, m.retrying, m.turns, m.model, m.effort, m.last_post_seq, m.lastActivity, m.lastError?.at].join("|") : "");

function getEffortOptions(modelId, resolvedModel, currentEffort) {
  const target = modelId || resolvedModel || "";
  const found = state.models.find((m) => m.id === target) || state.models.find((m) => m.isDefault);
  const levels = Array.isArray(found?.reasoningLevels) && found.reasoningLevels.length ? found.reasoningLevels : DEFAULT_EFFORTS;
  return currentEffort && !levels.includes(currentEffort) ? [...levels, currentEffort] : levels;
}

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) { applyDocumentTheme(ctx.theme); document.documentElement.setAttribute("data-theme", ctx.theme); }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  const nextCtx = extractContextId(ctx);
  if (nextCtx && nextCtx !== state.contextId) {
    state.contextId = nextCtx;
    if (state.selectionMode === "auto") {
      state.selectionSeq++;
      seqs.state++;
      state.swarm = null;
      state.confirmedSwarmId = null;
      if (state.connected && state.canCallServer) void refreshState({ silent: true });
    }
  }
}

async function callAppTool(name, args = {}) {
  if (!app || !state.connected) throw new Error("未连接到 MCP 宿主服务");
  if (!state.canCallServer) throw new Error("当前视图不支持直接调用 MCP 工具");
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) throw new Error(res?.content?.[0]?.text || `Tool ${name} failed`);
  if (res?.structuredContent) return res.structuredContent;
  const text = res?.content?.[0]?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { text }; }
}

function actionSwarmId() {
  const id = state.confirmedSwarmId;
  if (!id || state.pendingJump || id !== state.swarm?.meta?.swarmId ||
      (state.selectionMode === "pinned" && state.pinnedSwarmId !== id)) return null;
  return id;
}

function followContext() {
  state.selectionSeq++;
  seqs.state++;
  state.selectionMode = "auto";
  state.pinnedSwarmId = null;
  state.pendingJump = null;
  state.swarm = null;
  state.confirmedSwarmId = null;
  render();
  if (state.connected) void refreshState();
}

function requestPin(swarmId, target = {}) {
  if (!swarmId || !state.connected || !state.canCallServer) return;
  state.selectionSeq++;
  seqs.state++;
  state.pendingJump = { swarmId, ...target };
  render();
  void refreshState();
}

function ingestState(payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.selectionSource === "context_unbound" || payload.selectionError === "SWARM_NOT_FOUND") {
    payload = { ...payload, currentSwarm: null };
  }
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
  state.confirmedSwarmId = nextId;
  if (prevId !== nextId) {
    Object.assign(state, { selectedChannel: "*", boardQuery: "", confirmKill: null, confirmDeleteSwarm: null, composerChannel: "main", inspector: blankInspector() });
    state.expandedPosts.clear();
    if ($("composer-channel")) $("composer-channel").dataset.sig = "";
  }
  const jump = state.pendingJump;
  if (jump) {
    state.pendingJump = null;
    if (nextId !== jump.swarmId || (jump.worker && !state.swarm?.memberByName.has(jump.worker))) {
      showToast("目标蜂群或成员暂不可用");
      return;
    }
    state.topView = "swarm";
    state.selectionMode = "pinned";
    state.pinnedSwarmId = nextId;
    if (jump.worker) {
      state.activeTab = "agents";
      state.inspector = { ...blankInspector(), worker: jump.worker, tab: jump.tab || "stream" };
    }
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
    const wantGit = ins.tab === "git";
    const detail = await callAppTool("app_read_worker", { swarmId: state.swarm.meta.swarmId, name: ins.worker, includeGit: wantGit });
    if (seq === seqs.detail) {
      if (!wantGit && same && ins.detail?.git && !detail.git) detail.git = ins.detail.git;
      Object.assign(ins, { detail, sig });
    }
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
  const reqSwarmId = state.pendingJump?.swarmId ?? (state.selectionMode === "pinned" ? state.pinnedSwarmId : null);
  const args = reqSwarmId ? { swarmId: reqSwarmId } : state.contextId ? { contextId: state.contextId } : {};
  const selSeq = state.selectionSeq;
  const seq = ++seqs.state;
  try {
    let payload = await callAppTool("app_get_state", args);
    if (seq !== seqs.state || selSeq !== state.selectionSeq) return;
    if (!payload || payload.selectionError === "SWARM_NOT_FOUND" ||
        (reqSwarmId && payload.currentSwarm?.meta?.swarmId !== reqSwarmId)) {
      if (state.pendingJump || !payload) throw new Error("目标蜂群不存在");
      payload = { ...payload, currentSwarm: null, selectionError: "SWARM_NOT_FOUND" };
    }
    ingestState(payload);
    render({ silent });
    const m = state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker && state.swarm?.memberByName.get(state.inspector.worker);
    if (m && (workerSig(m) !== state.inspector.sig || m.state === "working" || !silent)) await loadWorkerDetail(!silent);
  } catch (err) {
    if (seq === seqs.state) {
      state.error = err.message;
      state.pendingJump = null;
      if (!silent) showToast(`刷新失败: ${err.message}`);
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
    if (res?.maxConcurrent != null && state.data) {
      state.data.maxConcurrent = res.maxConcurrent;
      if (state.data.slots) state.data.slots.max = res.maxConcurrent;
    }
    if (res?.maxConcurrentConfig && state.data) state.data.maxConcurrentConfig = res.maxConcurrentConfig;
    const locked = state.data?.quotaTier?.source === "env";
    showToast(locked ? `已保存 ${choice.shortLabel}（CODEX_SWARM_TIER 锁定中）` : `额度档位已切换至 ${choice.shortLabel}`);
  }, "切换档位失败");
}

async function changeConcurrencyCap(rawValue) {
  if (state.pendingCap || !state.connected || !state.canCallServer) return;
  const reset = rawValue === null;
  const maxLimit = state.data?.maxConcurrentConfig?.limit ?? 64;
  let maxConcurrent = null;
  if (!reset) {
    const parsed = Number.parseInt(String(rawValue).trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) {
      showToast(`并发上限必须为 1–${maxLimit} 的整数`);
      render();
      return;
    }
    maxConcurrent = parsed;
    if (maxConcurrent === state.data?.maxConcurrent && state.data?.maxConcurrentConfig?.source === "settings") return;
  }
  state.pendingCap = true;
  state.editingCap = false;
  state.capDraft = null;
  render();
  try {
    const res = await callAppTool("app_set_concurrency", reset ? { reset: true } : { maxConcurrent });
    if (res?.quotaTier && state.data) state.data.quotaTier = res.quotaTier;
    if (res?.maxConcurrent != null && state.data) {
      state.data.maxConcurrent = res.maxConcurrent;
      if (state.data.slots) state.data.slots.max = res.maxConcurrent;
    }
    if (res?.maxConcurrentConfig && state.data) state.data.maxConcurrentConfig = res.maxConcurrentConfig;
    showToast(reset ? `已恢复跟随档位默认并发 (${state.data?.maxConcurrent})` : `全局并发上限已设为 ${state.data?.maxConcurrent}`);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(`设置并发上限失败: ${err.message}`);
  } finally {
    state.pendingCap = false;
    render();
  }
}

function deleteSwarmAction(swarmId) {
  if (!swarmId) return;
  if (state.confirmDeleteSwarm?.id !== swarmId || Date.now() > state.confirmDeleteSwarm.until) {
    state.confirmDeleteSwarm = { id: swarmId, until: Date.now() + 4500 };
    render();
    showToast("再次点击确认删除该蜂群及其 worktree");
    setTimeout(() => { if (state.confirmDeleteSwarm?.id === swarmId && Date.now() >= state.confirmDeleteSwarm.until) { state.confirmDeleteSwarm = null; render(); } }, 4600);
    return;
  }
  state.confirmDeleteSwarm = null;
  void runBusy(async () => {
    await callAppTool("app_delete_swarm", { swarmId });
    if (state.pinnedSwarmId === swarmId) {
      state.selectionMode = "auto";
      state.pinnedSwarmId = null;
    }
    showToast(`已删除蜂群 ${swarmId}`);
  }, "删除蜂群失败");
}

function composerKey() {
  if (!state.confirmedSwarmId || state.topView !== "swarm") return null;
  const target = state.activeTab === "agents" ? (state.inspector.worker || "none") : (state.composerChannel || "main");
  return `${state.confirmedSwarmId}::${state.activeTab}::${target}`;
}

function postComposerMessage() {
  const input = $("composer-input");
  const swarmId = actionSwarmId();
  const raw = input?.value.trim();
  if (!raw || !swarmId) return;
  const key = state.composerKey;
  const isAgentMode = state.activeTab === "agents" && state.inspector.worker;
  const worker = isAgentMode ? state.swarm.memberByName.get(state.inspector.worker) : null;
  if (worker?.pure) {
    showToast(`@${worker.name} 运行在纯净零记忆模式，不支持追问`);
    return;
  }
  const defaultCh = worker ? (worker.channels?.find((c) => c !== "main") || "main") : ($("composer-channel")?.value || state.composerChannel || "main");
  const text = worker && !raw.startsWith("@") ? `@${worker.name} ${raw}` : raw;
  void runBusy(async () => {
    await callAppTool("app_post_message", { swarmId, channel: defaultCh, text });
    if (state.composerKey === key) input.value = "";
    state.drafts.delete(key);
    showToast(worker ? `已发送给 @${worker.name}` : `已发布到 #${defaultCh}`);
  }, "发送失败", syncComposer);
}

function runWorkerAction(action, name, extra = {}) {
  const swarmId = actionSwarmId();
  if (!swarmId || !name) return;
  if (action === "kill") {
    if (state.confirmKill?.name !== name || Date.now() > state.confirmKill.until) {
      state.confirmKill = { name, until: Date.now() + 4500 };
      render();
      showToast(`再次点击确认终止 @${name}（会清理其 worktree）`);
      setTimeout(() => { if (state.confirmKill?.name === name && Date.now() >= state.confirmKill.until) { state.confirmKill = null; render(); } }, 4600);
      return;
    }
    state.confirmKill = null;
  }
  void runBusy(async () => {
    await callAppTool("app_worker_action", { swarmId, action, name, ...extra });
    const label = action === "kill" ? `已终止 @${name}` : action === "interrupt" ? `已中断 @${name}` :
      extra.effort !== undefined && extra.model === undefined ? `已切换 @${name} 推理深度: ${extra.effort || "默认"}` : `已切换 @${name} 模型: ${extra.model || "默认"}`;
    showToast(label);
  }, `${action} @${name} 失败`);
}

function openAgent(name, tab = "stream") {
  if (!state.swarm?.memberByName.has(name) || name === "coordinator") return;
  const changed = state.inspector.worker !== name;
  state.topView = "swarm";
  state.activeTab = "agents";
  state.inspector = changed ? { ...blankInspector(), worker: name, tab } : { ...state.inspector, tab };
  render();
  void loadWorkerDetail(changed || tab === "git" || !state.inspector.detail);
}

const RULES_MAX_BYTES = 24000;
const RULES_TITLE = "# Codex Swarm Personal Rules (Local Overrides)";
const RULES_COORD_HEADING_RE = /^##\s+(?:Coordinator\s+Rules|Coordinator\s*规则|个人自定义规则)\s*$/i;
const RULES_WORKER_HEADING_RE = /^##\s+(?:Worker\s+Rules|Worker\s*规则)\s*$/i;
const RULES_SECTION_BOUNDARY_RE = /^#{1,2}\s+/;
const RULES_FENCE_RE = /^(`{3,}|~{3,})/;
const utf8Encoder = new TextEncoder();

function invalidateMainSlot() {
  const slot = $("main-slot");
  if (slot) lastHtml.delete(slot);
}

function cancelRulesLoad() {
  seqs.rules++;
  if (state.rules.loading) state.rules.loading = false;
}

function nextRulesFence(line, fence) {
  const match = String(line).match(RULES_FENCE_RE);
  if (!fence) return match ? { ch: match[1][0], len: match[1].length } : null;
  if (match && match[1][0] === fence.ch && match[1].length >= fence.len && /^[ \t]*$/.test(line.slice(match[1].length))) return null;
  return fence;
}

function rulesFullText(draft) {
  const trimmed = String(draft ?? "").replace(/\r\n/g, "\n").trim();
  return trimmed ? `---\ntrigger: always_on\n---\n\n${trimmed}\n` : "";
}

function rulesByteLength(draft) {
  const full = rulesFullText(draft);
  return full ? utf8Encoder.encode(full).length : 0;
}

function focusRulesEditor() {
  const ta = $("rules-editor");
  if (!ta) return;
  ta.focus();
  ta.selectionStart = ta.selectionEnd = ta.value.length;
}

function syncRulesControls() {
  invalidateMainSlot();
  const r = state.rules;
  const max = r.data?.maxBytes || RULES_MAX_BYTES;
  const bytes = rulesByteLength(r.draft);
  const bytesEl = $("rules-bytes");
  if (bytesEl) {
    bytesEl.textContent = `${bytes.toLocaleString("en-US")} / ${max.toLocaleString("en-US")} B`;
    bytesEl.classList.toggle("warn", bytes > max * 0.8 && bytes <= max);
    bytesEl.classList.toggle("err", bytes > max);
  }
  const saveBtn = $("btn-rules-save");
  if (saveBtn) {
    saveBtn.disabled = !r.dirty || r.saving || r.loading || bytes > max || !state.connected || !state.canCallServer;
    saveBtn.textContent = r.saving ? "保存中…" : "保存规则";
  }
  const reloadBtn = $("btn-rules-reload");
  if (reloadBtn) reloadBtn.disabled = r.loading || r.saving || !state.connected || !state.canCallServer;
  const clearBtn = $("btn-rules-clear");
  if (clearBtn) {
    const confirming = Boolean(r.confirmReset && Date.now() <= r.confirmReset.until);
    clearBtn.disabled = r.saving || r.loading || !state.connected || !state.canCallServer || (!r.data?.exists && !r.draft.trim());
    clearBtn.textContent = confirming ? "确认清空?" : "清空规则";
    clearBtn.classList.toggle("btn-danger", confirming);
  }
  const dirtyBadge = $("rules-dirty-badge");
  if (dirtyBadge) dirtyBadge.classList.toggle("hidden", !r.dirty);
}

async function loadRules({ silent = false } = {}) {
  if (silent && state.rules.dirty) return;
  if (!state.connected || !state.canCallServer) {
    state.rules.error = "当前视图不支持直接调用 MCP 工具";
    invalidateMainSlot();
    return render();
  }
  const seq = ++seqs.rules;
  state.rules.loading = true;
  state.rules.error = null;
  state.rules.confirmReset = null;
  if (!silent) {
    invalidateMainSlot();
    render();
  }
  try {
    const data = await callAppTool("app_get_rules", {});
    if (seq !== seqs.rules) return;
    state.rules.data = data;
    state.rules.draft = data?.body || "";
    state.rules.dirty = false;
    state.rules.loaded = true;
  } catch (err) {
    if (seq === seqs.rules) state.rules.error = err.message;
  } finally {
    if (seq === seqs.rules) {
      state.rules.loading = false;
      invalidateMainSlot();
      render();
    }
  }
}

async function saveRules() {
  const r = state.rules;
  if (!state.connected || !state.canCallServer || r.saving || r.loading) return;
  const max = r.data?.maxBytes || RULES_MAX_BYTES;
  const bytes = rulesByteLength(r.draft);
  if (bytes > max) {
    showToast(`规则超出上限（${bytes}/${max} B），请精简内容`);
    return;
  }
  if (!r.dirty) return;
  r.saving = true;
  r.error = null;
  r.confirmReset = null;
  syncRulesControls();
  try {
    const res = await callAppTool("app_save_rules", { content: r.draft });
    r.data = res;
    r.draft = res?.body ?? "";
    r.dirty = false;
    r.loaded = true;
    showToast(res?.deleted ? "自定义规则已清空" : "自定义规则已保存并生效");
  } catch (err) {
    r.error = err.message;
    showToast(`保存规则失败: ${err.message}`);
  } finally {
    r.saving = false;
    if (state.topView === "rules") {
      invalidateMainSlot();
      render();
    }
  }
}

function clearRules() {
  const r = state.rules;
  if (!state.connected || !state.canCallServer || r.saving || r.loading) return;
  if (!r.confirmReset || Date.now() > r.confirmReset.until) {
    r.confirmReset = { until: Date.now() + 4500 };
    syncRulesControls();
    showToast("再次点击确认清空自定义规则");
    setTimeout(() => {
      if (r.confirmReset && Date.now() >= r.confirmReset.until) {
        r.confirmReset = null;
        if (state.topView === "rules") syncRulesControls();
      }
    }, 4600);
    return;
  }
  r.confirmReset = null;
  r.saving = true;
  r.error = null;
  syncRulesControls();
  void (async () => {
    try {
      const res = await callAppTool("app_save_rules", { action: "reset" });
      r.data = res;
      r.draft = res?.body ?? "";
      r.dirty = false;
      r.loaded = true;
      showToast("自定义规则已清空");
    } catch (err) {
      r.error = err.message;
      showToast(`清空规则失败: ${err.message}`);
    } finally {
      r.saving = false;
      if (state.topView === "rules") {
        invalidateMainSlot();
        render();
      }
    }
  })();
}

function normalizeRuleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function hasRuleBullet(lines, bullet) {
  const needle = normalizeRuleLine(bullet.replace(/^[-*]\s+/, ""));
  let fence = null;
  for (const line of lines) {
    const fenceLine = RULES_FENCE_RE.test(line);
    const wasInFence = fence !== null;
    fence = nextRulesFence(line, fence);
    const inCode = wasInFence || fenceLine || fence !== null;
    if (inCode) continue;
    const match = line.match(/^[-*]\s+(.*\S)\s*$/);
    if (Boolean(match) && normalizeRuleLine(match[1]) === needle) return true;
  }
  return false;
}

function insertBulletInSection(text, { heading, headingRe, bullet }) {
  let lines = String(text ?? "").replace(/\r\n/g, "\n").trim();
  lines = lines ? lines.split("\n") : [];
  if (!lines.length) lines = [RULES_TITLE, "", heading];
  let headingIdx = -1;
  {
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceLine = RULES_FENCE_RE.test(line);
      const wasInFence = fence !== null;
      fence = nextRulesFence(line, fence);
      const inCode = wasInFence || fenceLine || fence !== null;
      if (!inCode && headingRe.test(line)) { headingIdx = i; break; }
    }
  }
  if (headingIdx === -1) {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", heading);
    headingIdx = lines.length - 1;
  }
  if (hasRuleBullet(lines, bullet)) return { text: lines.join("\n").trim(), changed: false };
  let nextHeading = lines.length;
  {
    let fence = null;
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const fenceLine = RULES_FENCE_RE.test(line);
      const wasInFence = fence !== null;
      fence = nextRulesFence(line, fence);
      const inCode = wasInFence || fenceLine || fence !== null;
      if (!inCode && RULES_SECTION_BOUNDARY_RE.test(line)) { nextHeading = i; break; }
    }
  }
  let insertAt = nextHeading;
  while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === "") insertAt--;
  lines.splice(insertAt, 0, bullet);
  const afterIdx = insertAt + 1;
  if (afterIdx < lines.length && lines[afterIdx].trim() !== "") lines.splice(afterIdx, 0, "");
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), changed: true };
}

function insertRulesTemplate(kind) {
  const r = state.rules;
  if (!state.connected || !state.canCallServer || r.saving) return;
  cancelRulesLoad();
  let next = r.draft;
  let changed = false;
  let toastMsg = "";
  if (kind === "omp-review") {
    const res = insertBulletInSection(next, {
      heading: "## Coordinator Rules", headingRe: RULES_COORD_HEADING_RE,
      bullet: "- OMP 完成后须经 Self(Neon) 审核",
    });
    next = res.text; changed = res.changed;
    toastMsg = res.changed ? "已插入规则：OMP 完成后须经 Self(Neon) 审核" : "该规则已存在";
  } else if (kind === "worker-section") {
    const res = insertBulletInSection(next, {
      heading: "## Worker Rules", headingRe: RULES_WORKER_HEADING_RE,
      bullet: "- 遵循仓库 AGENTS.md 与项目约定；完成后汇报改动文件与验证结果。",
    });
    next = res.text; changed = res.changed;
    toastMsg = res.changed ? "已插入 Worker 规则区块" : "Worker 规则区块已存在";
  } else if (kind === "no-git-push") {
    const res = insertBulletInSection(next, {
      heading: "## Coordinator Rules", headingRe: RULES_COORD_HEADING_RE,
      bullet: "- 禁止自动 git push（未经用户明确允许不得推送）",
    });
    next = res.text; changed = res.changed;
    toastMsg = res.changed ? "已插入规则：禁止自动 git push" : "该规则已存在";
  }
  if (changed) {
    r.draft = next;
    r.dirty = true;
    r.confirmReset = null;
    invalidateMainSlot();
    render();
    focusRulesEditor();
    syncRulesControls();
  }
  if (toastMsg) showToast(toastMsg);
}

function renderRulesView() {
  const r = state.rules;
  if (r.loading && !r.loaded) {
    return `<div class="scroll-pane rules-pane">${emptyBox("", "正在加载自定义规则…")}</div>`;
  }
  const data = r.data;
  const max = data?.maxBytes || RULES_MAX_BYTES;
  const bytes = rulesByteLength(r.draft);
  const active = Boolean(data?.exists && data?.body);
  const itemsCount = Array.isArray(data?.items) ? data.items.length : 0;
  const confirming = Boolean(r.confirmReset && Date.now() <= r.confirmReset.until);
  const saveDisabled = !r.dirty || r.saving || r.loading || bytes > max || !state.connected || !state.canCallServer;
  const reloadDisabled = r.loading || r.saving || !state.connected || !state.canCallServer;
  const clearDisabled = r.saving || r.loading || !state.connected || !state.canCallServer || (!data?.exists && !r.draft.trim());
  const bytesCls = bytes > max ? "err" : bytes > max * 0.8 ? "warn" : "";
  const updated = data?.updatedAt ? `更新于 ${fmtTime(data.updatedAt)}` : "尚未创建，保存后自动生成";
  const errorHtml = r.error
    ? `<div class="banner danger"><div class="banner-title">自定义规则操作失败</div><div>${esc(r.error)}</div></div>`
    : "";
  return `<div class="scroll-pane rules-pane"><div class="stack">
    <div class="card rules-head">
      <div class="row between">
        <div class="row">
          <strong>自定义规则</strong>
          ${badge(active ? "已生效" : "未配置", active ? "b-ok" : "b-muted")}
          <span id="rules-dirty-badge" class="badge b-warn${r.dirty ? "" : " hidden"}">未保存</span>
          ${itemsCount ? badge(`${itemsCount} 条规则`, "b-info") : ""}
          ${r.loading ? badge("加载中…", "b-info") : ""}
          ${r.saving ? badge("保存中…", "b-info") : ""}
        </div>
        <span id="rules-bytes" class="rules-bytes ${bytesCls}">${esc(`${bytes.toLocaleString("en-US")} / ${max.toLocaleString("en-US")} B`)}</span>
      </div>
      <div class="row">
        <span class="rules-path" title="${esc(data?.path || "rules/AGENTS.local.md")}">rules/AGENTS.local.md</span>
        <span class="muted">${esc(updated)}</span>
      </div>
      <div class="rules-note">写入本地 gitignored 文件，插件更新不覆盖；新对话自动注入 <code>&lt;user_rules&gt;</code>；若包含 <code>## Worker Rules</code> / <code>## Worker 规则</code> 区块，也会自动下发给非纯净 worker。</div>
    </div>
    ${errorHtml}
    <div class="rules-editor-wrap">
      <div class="row between">
        <span class="section-label">规则内容（Markdown 正文）</span>
        <div class="rules-templates">
          <button class="btn btn-xs" type="button" data-rules-template="omp-review">+ OMP 完成后须经 Self(Neon) 审核</button>
          <button class="btn btn-xs" type="button" data-rules-template="worker-section">+ Worker 规则区块</button>
          <button class="btn btn-xs" type="button" data-rules-template="no-git-push">+ 禁止自动 git push</button>
        </div>
      </div>
      <textarea id="rules-editor" class="rules-editor" spellcheck="false" placeholder="在此编辑 Markdown 规则正文，例如：&#10;## Coordinator Rules&#10;- ...">${esc(r.draft)}</textarea>
      <div class="rules-note">仅编辑正文即可：保存时自动写入 <code>--- trigger: always_on ---</code> frontmatter，使 Antigravity 始终加载，无需手动维护。</div>
    </div>
    <div class="rules-actions">
      <button id="btn-rules-save" class="btn btn-primary" type="button"${saveDisabled ? " disabled" : ""}>${r.saving ? "保存中…" : "保存规则"}</button>
      <button id="btn-rules-reload" class="btn" type="button"${reloadDisabled ? " disabled" : ""}>重新加载</button>
      <button id="btn-rules-clear" class="btn${confirming ? " btn-danger" : ""}" type="button"${clearDisabled ? " disabled" : ""}>${confirming ? "确认清空?" : "清空规则"}</button>
      <span class="muted">快捷键: Cmd/Ctrl+S 保存</span>
    </div>
  </div></div>`;
}

function renderTopbar(data) {
  const active = data?.slots?.active ?? 0;
  const capCfg = data?.maxConcurrentConfig || {};
  const maxCap = data?.maxConcurrent ?? data?.slots?.max ?? data?.quotaTier?.maxConcurrent ?? 24;
  const capLimit = capCfg.limit ?? 64;
  const tierDefault = capCfg.tierDefault ?? data?.quotaTier?.maxConcurrent ?? 24;
  const isCustomCap = capCfg.source === "settings";
  const queued = data?.slots?.queued ?? 0;
  const working = active > 0 || Boolean(state.swarm?.workers.some((m) => !m.killed && m.state === "working"));
  const pending = queued > 0 || Boolean(state.swarm?.workers.some((m) => !m.killed && m.retrying));
  const fillCls = active >= maxCap ? "full" : active >= Math.ceil(maxCap * 0.75) ? "warn" : "";
  const swarms = data?.swarms || [];
  const curId = state.confirmedSwarmId || "";
  const pinned = state.selectionMode === "pinned";
  const binding = !state.confirmedSwarmId ? "未绑定" : pinned ? "已固定" : (data?.selectionSource === "context" || Boolean(data?.contextId)) ? "当前会话" : "全局默认";
  const delConfirm = curId && state.confirmDeleteSwarm?.id === curId && Date.now() <= state.confirmDeleteSwarm.until;
  const dis = state.busyAction || !state.connected || !state.canCallServer ? " disabled" : "";
  const capDis = state.pendingCap || !state.connected || !state.canCallServer ? " disabled" : "";
  const inputVal = state.editingCap && state.capDraft !== null ? state.capDraft : maxCap;

  const swarmItems = swarms.length
    ? swarms.map((s) => {
        const live = s.liveCount ?? s.memberCount ?? 0, busy = s.workingCount ?? 0;
        return { value: s.swarmId, label: `${s.title || s.swarmId} (${busy > 0 ? `${busy}运行/` : ""}${live}人)${s.doneAt ? " ✓" : ""}` };
      })
    : [{ value: "", label: "暂无蜂群" }];
  const curSwarmLabel = swarmItems.find((o) => o.value === curId)?.label || (swarms.length ? "选择蜂群" : "暂无蜂群");
  const swarmDrop = renderDropdown({
    id: "swarm", value: curId, label: curSwarmLabel, options: swarmItems,
    align: "left", ariaLabel: "选择蜂群", title: curSwarmLabel, disabled: dis,
  });

  const tiers = data?.quotaTiers || [];
  const selectedTier = data?.quotaTier?.id;
  const tierItems = tiers.map((t) => {
    const baseName = (t.shortLabel || t.id).split(" · ")[0];
    const text = isCustomCap && t.id === selectedTier ? `${baseName} · 自定义${maxCap}路` : (t.shortLabel || t.id);
    return { value: t.id, label: text };
  });
  const curTierLabel = tierItems.find((o) => o.value === selectedTier)?.label || selectedTier || "档位";
  const tierHtml = tiers.length
    ? renderDropdown({
        id: "tier", value: selectedTier, label: curTierLabel, options: tierItems,
        align: "right", btnCls: "xs", ariaLabel: "全局额度档位", title: "切换档位会恢复该档位默认并发上限", disabled: dis,
      })
    : "";

  const delBtn = curId && state.topView === "swarm"
    ? `<button class="btn btn-xs ${delConfirm ? "btn-danger" : "btn-ghost btn-icon"}" type="button" data-delete-swarm="${esc(curId)}" title="删除当前蜂群"${dis}>${ICONS.trash}${delConfirm ? "确认?" : ""}</button>`
    : "";

  return `<div class="topbar">
    <div class="brand"><span class="dot ${working ? "d-working pulse" : pending ? "d-stopped pulse" : "d-waiting"}"></span><span>Codex Swarm</span></div>
    <div class="seg">
      <button class="seg-btn ${state.topView === "fleet" ? "active" : ""}" type="button" data-top-view="fleet">全局舰队 (${esc(data?.fleet?.length ?? active)})</button>
      <button class="seg-btn ${state.topView === "swarm" ? "active" : ""}" type="button" data-top-view="swarm">当前蜂群</button>
      <button class="seg-btn ${state.topView === "rules" ? "active" : ""}" type="button" data-top-view="rules">自定义规则</button>
    </div>
    ${state.topView === "swarm" ? `<div class="swarm-picker">${swarmDrop}${delBtn}</div>` : ""}
    ${state.topView === "rules" ? "" : badge(binding, pinned ? "b-warn" : "b-muted")}
    ${pinned && state.topView !== "rules" ? `<button id="btn-follow" class="btn btn-xs" type="button">回到当前对话</button>` : ""}
    <div class="grow"></div>
    <div class="cap-wrap">
      ${tierHtml}
      <div class="cap-pill ${isCustomCap ? "cap-custom" : ""}" title="${isCustomCap ? `自定义并发上限 ${maxCap}（档位默认 ${tierDefault}）` : `全局并发上限 1–${capLimit}`}">
        <span>并发 ${esc(active)}/</span>
        <span class="cap-ctrl">
          <button id="btn-cap-dec" class="cap-step" type="button" aria-label="降低并发上限"${capDis || maxCap <= 1 ? " disabled" : ""}>−</button>
          <input id="cap-input" class="cap-input" type="number" min="1" max="${esc(capLimit)}" value="${esc(inputVal)}" aria-label="全局并发上限"${capDis} />
          <button id="btn-cap-inc" class="cap-step" type="button" aria-label="提高并发上限"${capDis || maxCap >= capLimit ? " disabled" : ""}>+</button>
          ${isCustomCap ? `<button id="btn-cap-reset" class="cap-step" type="button" title="恢复档位默认 (${esc(tierDefault)})"${capDis}>↺</button>` : ""}
        </span>
        <progress class="cap-bar ${fillCls}" value="${esc(active)}" max="${esc(maxCap)}"></progress>
      </div>
    </div>
    <button id="btn-live" class="btn btn-xs" type="button" aria-pressed="${state.autoRefresh}"><span class="dot ${state.autoRefresh ? "d-waiting" : "d-killed"}"></span>${state.autoRefresh ? "实时" : "暂停"}</button>
    <button id="btn-refresh" class="btn btn-xs btn-icon" type="button" title="刷新">${ICONS.refresh}</button>
  </div>${state.error ? `<div class="error-bar" role="status">同步异常: ${esc(state.error)}</div>` : ""}`;
}

function renderTabs(swarm) {
  if (!swarm || state.topView !== "swarm") return "";
  const live = swarm.workers.filter((m) => !m.killed);
  const working = live.filter((m) => m.state === "working").length;
  const alerts = live.filter((m) => m.lastError || m.retrying).length + (swarm.worktreeOverview?.status && swarm.worktreeOverview.status !== "clean" ? 1 : 0);
  const tabs = [
    ["overview", "概览", alerts > 0 ? badge(alerts, "b-warn") : ""],
    ["agents", "成员", badge(`${working}/${live.length}`, working > 0 ? "b-info" : "b-muted")],
    ["board", "消息板", badge(swarm.boardTruncated ? `${swarm.posts.length}/${swarm.totalBoardPosts}` : swarm.posts.length)],
  ];
  const tokStr = swarm.usageStatus === "pending" || !swarm.cumulativeUsage
    ? "Token — / — 待上报"
    : `Token ${fmtNum(swarm.cumulativeUsage.inputTokens)} / ${fmtNum(swarm.cumulativeUsage.outputTokens)}${swarm.reportedWorkers < swarm.totalWorkers ? ` (${swarm.reportedWorkers}/${swarm.totalWorkers})` : ""}${swarm.usageStatus === "partial" ? " 部分上报" : ""}`;
  const cwdBase = swarm.meta.cwd ? swarm.meta.cwd.split("/").filter(Boolean).pop() : "";
  const btns = tabs.map(([id, label, b]) => `<button class="seg-btn ${state.activeTab === id ? "active" : ""}" type="button" role="tab" aria-selected="${state.activeTab === id}" data-tab="${id}">${label}${b}</button>`).join("");
  const meta = `${swarm.meta.defaultPure ? badge("默认纯净", "b-pure") : ""}${swarm.meta.doneAt ? badge("已完成", "b-ok") : ""}<span class="kpi-chip">${esc(tokStr)}</span>${cwdBase ? `<span class="mono" title="${esc(swarm.meta.cwd)}">${esc(cwdBase)}</span>` : ""}${state.lastUpdated ? `<span>${esc(state.lastUpdated)}</span>` : ""}`;
  return `<div class="nav-bar" role="tablist"><div class="seg">${btns}</div><div class="nav-meta">${meta}</div></div>`;
}

function renderFleetView(data) {
  const fleet = data?.fleet || [];
  const alerts = data?.recentAlerts || [];
  const cards = fleet.map((f) => {
    const mdl = `${f.resolvedModel || f.model || "默认模型"} · ${f.effort || defaultEffortFor(f.harness)}`;
    return `<button class="agent-card" type="button" data-jump-swarm="${esc(f.swarmId)}" data-jump-worker="${esc(f.name)}">
      <div class="row between nowrap"><div class="row nowrap grow"><span class="dot d-${esc(f.state || "working")}"></span><strong class="trunc" title="@${esc(f.name)}">@${esc(f.name)}</strong></div><span class="row nowrap rail-badges">${harnessBadge(f.harness)}${f.pure ? badge("纯净", "b-pure") : ""}${stateBadge(f)}</span></div>
      <div class="muted trunc">${esc(f.swarmTitle || f.swarmId)}${f.workspace?.branch ? ` · ${esc(f.workspace.branch)}` : ""}</div>
      <div class="row"><span class="mono muted trunc">${esc(mdl)}</span>${f.autoWorktree ? badge("auto-worktree", "b-info") : ""}</div>
      <div class="sub trunc">${esc(f.lastError?.message || f.lastActivity || "运行中…")}</div>
    </button>`;
  }).join("");
  const alertRows = alerts.map((a) => `<div class="list-row"><div class="grow"><strong>@${esc(a.name)}</strong> <span class="muted">· ${esc(a.swarmTitle || a.swarmId)}</span><div class="muted trunc">${esc(a.message)}</div></div><button class="btn btn-xs" type="button" data-jump-swarm="${esc(a.swarmId)}" data-jump-worker="${esc(a.name)}">查看</button></div>`).join("");
  return `<div class="scroll-pane"><div class="stack">
    <div class="section-label">全局活跃成员 (${fleet.length})</div>
    ${cards ? `<div class="grid">${cards}</div>` : `<div class="card"><div class="muted">当前全局无运行中或排队中的 worker。</div></div>`}
    ${alertRows ? `<div class="section-label">最近异常 (${alerts.length})</div><div class="stack-sm">${alertRows}</div>` : ""}
  </div></div>`;
}

function renderOverview(swarm) {
  const parts = [];
  const wt = swarm.worktreeOverview;
  if (wt?.status && wt.status !== "clean") {
    const items = (wt.overlaps || []).slice(0, 5).map((ov) =>
      `<div class="mono">${workerLink(ov.a, "git")} ↔ ${workerLink(ov.b, "git")}: ${esc((ov.paths || []).slice(0, 4).join(", "))}</div>`
    ).join("");
    parts.push(`<div class="banner ${wt.status === "overlap" ? "danger" : ""}"><div class="banner-title">Worktree ${esc(wt.status)}</div>${items || `<div class="muted">集成前请先检查成员 Git 页签。</div>`}</div>`);
  }
  const live = swarm.workers.filter((m) => !m.killed);
  const cnt = (st) => live.filter((m) => m.state === st).length;
  const goalTitle = swarm.plan?.goal?.title || swarm.meta.title || swarm.meta.swarmId;
  const goalLine = swarm.plan?.goal?.line || swarm.meta.cwd || "";
  parts.push(`<div class="card"><div class="row between"><strong>${esc(goalTitle)}</strong><div class="row">${cnt("working") ? badge(`${cnt("working")} 运行中`, "b-info") : ""}${badge(`${cnt("waiting")} 待命`, "b-ok")}${cnt("stopped") ? badge(`${cnt("stopped")} 已停止`, "b-warn") : ""}${swarm.meta.doneAt ? badge("已完成", "b-ok") : ""}</div></div>${goalLine ? `<div class="muted mono trunc mt" title="${esc(goalLine)}">${esc(goalLine)}</div>` : ""}</div>`);

  const errWorkers = live.filter((m) => m.lastError || m.retrying);
  const stalls = swarm.posts.filter((p) => p.kind === "stall" || /\[stall\]/i.test(p.text || "")).slice(-3).reverse();
  if (errWorkers.length || stalls.length) {
    const rows = [
      ...errWorkers.map((m) => `<div class="list-row"><div class="grow"><div class="row">${workerLink(m.name, "stream")}${stateBadge(m)}</div><div class="muted trunc">${esc(m.lastError?.message || m.lastActivity || "重试中")}</div></div></div>`),
      ...stalls.map((p) => `<div class="list-row"><div class="grow"><span class="mono">#${esc(p.seq)}</span> <span class="muted">${esc(fmtTime(p.ts))}</span><div class="post-body">${formatPostText(p.text)}</div></div><button class="btn btn-xs" type="button" data-jump-channel="${esc(p.channel || "main")}">查看消息板</button></div>`),
    ].join("");
    parts.push(`<div class="banner"><div class="banner-title">需要关注</div><div class="stack-sm">${rows}</div></div>`);
  }

  if (swarm.workers.length) {
    const cards = swarm.workers.map((m) => {
      const mdl = `${m.resolvedModel || m.model || "默认模型"} · ${m.effort || defaultEffortFor(m.harness)}`;
      const act = m.lastError?.message || m.lastActivity || (m.killed ? "已终止" : "待命中");
      const ws = m.workspace?.mode === "worktree" ? badge(m.autoWorktree ? "auto-worktree" : (m.workspace.branch || "worktree"), "b-info") : "";
      return `<button class="agent-card" type="button" data-inspect="${esc(m.name)}"><div class="row between nowrap"><div class="row nowrap grow"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span><strong class="trunc" title="@${esc(m.name)}">@${esc(m.name)}</strong></div><span class="row nowrap rail-badges">${harnessBadge(m.harness)}${m.pure ? badge("纯净", "b-pure") : ""}${stateBadge(m)}</span></div><div class="row"><span class="mono muted trunc">${esc(mdl)}</span>${ws}</div><div class="sub trunc">${esc(act)}</div></button>`;
    }).join("");
    parts.push(`<div class="section-label">成员 (${swarm.workers.length})</div><div class="grid">${cards}</div>`);
  } else parts.push(`<div class="card"><div class="muted">当前蜂群还没有派出 worker。</div></div>`);

  const swarms = state.data?.swarms || [];
  if (swarms.length > 1) {
    const rows = swarms.map((s) => {
      const cur = s.swarmId === swarm.meta.swarmId;
      const confirming = state.confirmDeleteSwarm?.id === s.swarmId && Date.now() <= state.confirmDeleteSwarm.until;
      return `<div class="list-row"><div class="grow"><div class="row"><strong>${esc(s.title || s.swarmId)}</strong>${cur ? badge("当前", "b-info") : ""}${s.defaultPure ? badge("纯净", "b-pure") : ""}${s.doneAt ? badge("完成", "b-ok") : ""}</div><div class="muted mono">${esc(s.swarmId)} · ${esc(s.liveCount ?? 0)} 人 · #${esc(s.head || 0)}</div></div><div class="row">${!cur ? `<button class="btn btn-xs" type="button" data-select-swarm="${esc(s.swarmId)}">打开</button>` : ""}<button class="btn btn-xs ${confirming ? "btn-danger" : "btn-ghost"}" type="button" data-delete-swarm="${esc(s.swarmId)}">${ICONS.trash}${confirming ? "确认删除" : "删除"}</button></div></div>`;
    }).join("");
    const truncNote = state.data?.swarmsTruncated ? ` (${swarms.length}/${state.data.totalSwarms})` : ` (${swarms.length})`;
    parts.push(`<div class="section-label">历史蜂群${truncNote}</div><div class="stack-sm">${rows}</div>`);
  }
  return `<div class="scroll-pane"><div class="stack">${parts.join("")}</div></div>`;
}

function renderModelControls(m, live) {
  const canSwap = live && !m.pure && (m.state === "waiting" || m.state === "stopped");
  const dis = !canSwap || state.busyAction ? " disabled" : "";
  const title = m.pure ? ` title="纯净零记忆模式不支持热切模型/续跑"` : canSwap ? "" : ` title="仅在成员待命或停止时可切换"`;
  const h = m.harness || "codex";
  const curModel = m.model || "";
  const mOpts = [`<option value=""${curModel === "" ? " selected" : ""}>${esc(m.resolvedModel ? `默认 (${m.resolvedModel})` : "默认模型")}</option>`];
  const presetModels = h === "claude"
    ? [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }, { id: "claude-opus-4-6", label: "Claude Opus 4.6" }, { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }]
    : h === "dsh"
      ? [{ id: "deepseek-flash", label: "DeepSeek Flash" }, { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash" }, { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro" }]
      : h === "codex" ? state.models : [];
  const seen = new Set(presetModels.map((mod) => (mOpts.push(`<option value="${esc(mod.id)}"${curModel === mod.id ? " selected" : ""}>${esc(mod.label)}</option>`), mod.id)));
  if (curModel && !seen.has(curModel)) mOpts.push(`<option value="${esc(curModel)}" selected>${esc(curModel)}</option>`);
  const curEffort = m.effort || defaultEffortFor(h);
  const efforts = h === "codex" ? getEffortOptions(curModel, m.resolvedModel, curEffort) : DEFAULT_EFFORTS;
  const eOpts = efforts.map((lv) => `<option value="${esc(lv)}"${curEffort === lv ? " selected" : ""}>深度: ${esc(lv)}</option>`);
  return `<div class="row">
    <select class="ctrl-select sm" data-model-swap="${esc(m.name)}" aria-label="模型"${dis}${title}>${mOpts.join("")}</select>
    <select class="ctrl-select xs" data-effort-swap="${esc(m.name)}" aria-label="推理深度"${dis}${title}>${eOpts.join("")}</select>
    ${badge(m.sandbox || "read-only")}
    ${m.pure ? badge("纯净", "b-pure") : ""}
    ${m.workspace?.mode === "worktree" ? badge(m.autoWorktree ? `auto-wt · ${m.workspace.branch || "worktree"}` : (m.workspace.branch || "worktree"), "b-info") : ""}
  </div>`;
}

function renderStreamEntry(entry, idx, openFolds) {
  const item = entry?.item || entry || {}, type = item.type || entry?.type || entry?.kind || "system";
  const ts = entry?.ts ? fmtTime(entry.ts) : "";
  const foldKey = `${type}:${idx}:${entry?.ts || ""}`;
  const isOpen = openFolds.has(foldKey);

  if (type === "agentMessage") {
    const text = item.text || entry?.text || "";
    return `<article class="msg-card"><div class="msg-card-head"><span>回复</span><span>${esc(ts)}</span></div><div class="md-box">${renderMarkdown(text)}</div></article>`;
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
    return stepCard(exit || "cmd", item.exitCode ? "b-err" : "b-info", item.command || item.label || "command", out || "(无输出)");
  }
  if (type === "fileChange" || type === "file") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const summary = changes.map((c) => `${c.kind || "edit"} ${c.path || ""}`).join(", ") || item.path || "文件变更";
    return stepCard("file", "b-warn", summary, changes.map((c) => c.diff).filter(Boolean).join("\n\n"));
  }
  if (type === "dynamicToolCall" || type === "tool") {
    const out = item.contentItems?.map((c) => c.text).filter(Boolean).join("\n") || item.result || "";
    const a = item.arguments || {};
    const summary = a.text ? a.text.slice(0, 80) : (a.file_path || a.path || a.pattern || a.query || item.status || "called");
    const payload = [item.arguments ? `args: ${JSON.stringify(item.arguments, null, 2)}` : "", out ? `result: ${out}` : ""].filter(Boolean).join("\n\n");
    return stepCard(item.tool || item.name || "tool", item.success === false ? "b-err" : "b-ok", String(summary), payload);
  }
  if (type === "error" || type === "retry") {
    return stepCard(type, type === "error" ? "b-err" : "b-warn", item.code || type, item.message || item.error?.message || item.detail || "");
  }
  return stepCard(type, "b-muted", (item.text || item.message || "").slice(0, 90), item.text || item.message || "");
}

function renderGitTab(g) {
  if (!g?.isGit) return emptyBox("", "该成员不在 Git 仓库中。");
  const c = g.counts || {}, files = Array.isArray(g.files) ? g.files : [];
  const meta = `<div class="row muted mt"><span>base <code class="mono">${esc(String(g.baseCommit || "-").slice(0, 8))}</code></span><span>head <code class="mono">${esc(String(g.headCommit || "-").slice(0, 8))}</code></span>${g.commitsAhead ? `<span>ahead</span>` : ""}</div>`;
  const counts = `<div class="row mt"><span class="stat-add">+${esc(c.insertions || 0)}</span><span class="stat-del">-${esc(c.deletions || 0)}</span>${badge(`${c.totalFiles ?? files.length} files`)}${c.untracked ? badge(`${c.untracked} untracked`) : ""}${c.conflicted ? badge(`${c.conflicted} conflicted`, "b-err") : ""}</div>`;
  const summary = `<div class="card"><div class="row between"><strong class="mono">${esc(g.branch || (g.detached ? "detached" : "-"))}</strong>${badge(g.dirty ? "dirty" : "clean", g.dirty ? "b-warn" : "b-ok")}</div>${meta}${counts}</div>`;
  const rows = files.length ? files.map((f) => {
    const fp = typeof f === "string" ? f : f.oldPath ? `${f.oldPath} → ${f.path}` : f.path || "";
    const st = typeof f === "string" ? "M" : f.status || f.xy || f.code || (f.untracked ? "?" : "M");
    return `<div class="git-file">${badge(st)}<span class="mono trunc grow" title="${esc(fp)}">${esc(fp)}</span></div>`;
  }).join("") : `<div class="muted">工作区干净。</div>`;
  return `<div class="stack">${summary}${rows}</div>`;
}

function renderAgentsView(swarm) {
  if (!swarm.workers.length) return emptyBox("暂无成员", "派出 Codex worker 后即可在此查看实时对话流、切换推理深度与审阅 Diff。");
  const ins = state.inspector;
  const m = swarm.memberByName.get(ins.worker) || swarm.workers[0];
  if (ins.worker !== m.name) ins.worker = m.name;

  const rail = swarm.workers.map((w) => {
    const mdl = `${w.resolvedModel || w.model || "默认"} · ${w.effort || defaultEffortFor(w.harness)}`;
    return `<button class="rail-item ${w.name === m.name ? "active" : ""} ${w.killed ? "is-killed" : ""}" type="button" data-inspect="${esc(w.name)}">
      <div class="row between nowrap"><div class="row nowrap grow"><span class="dot d-${esc(w.killed ? "killed" : w.state || "waiting")}"></span><span class="rail-name trunc" title="@${esc(w.name)}">@${esc(w.name)}</span></div><span class="row nowrap rail-badges">${harnessBadge(w.harness)}${w.pure ? badge("纯", "b-pure") : ""}${w.state === "working" ? badge("run", "b-info") : w.lastError ? badge("err", "b-err") : ""}</span></div>
      <div class="muted mono trunc">${esc(mdl)}</div>
      <div class="muted trunc">${esc(w.lastError?.message || w.lastActivity || w.state)}</div>
    </button>`;
  }).join("");

  const detail = ins.detail?.member?.name === m.name ? ins.detail : null;
  const live = !m.killed && m.state !== "killed";
  const tokStr = m.usageReported && m.usage ? `${fmtNum(m.usage.inputTokens)}/${fmtNum(m.usage.outputTokens)} tok` : "tok 待上报";
  const confirming = state.confirmKill?.name === m.name && Date.now() <= state.confirmKill.until;
  const dis = state.busyAction ? " disabled" : "";
  const actions = [
    live && m.state === "working" ? `<button class="btn btn-xs btn-warn" type="button" data-interrupt="${esc(m.name)}"${dis}>${ICONS.stop}中断</button>` : "",
    live ? `<button class="btn btn-xs btn-danger" type="button" data-kill="${esc(m.name)}"${dis}>${confirming ? "确认终止" : "终止"}</button>` : "",
  ].join("");

  let body = "";
  const items = detail?.transcript || [];
  if (ins.error) body = `<div class="banner danger"><div class="banner-title">读取成员详情失败</div><div>${esc(ins.error)}</div></div>`;
  else if (!detail && ins.loading) body = emptyBox("", `正在加载 @${esc(m.name)}…`);
  else if (ins.tab === "stream") {
    const rows = items.map((e, i) => renderStreamEntry(e, i, ins.openFolds));
    if (detail?.liveText) rows.push(`<article class="msg-card"><div class="msg-card-head"><span>实时输出中…</span>${badge("LIVE", "b-info")}</div><div class="md-box">${renderMarkdown(detail.liveText)}</div></article>`);
    body = rows.length ? `<div class="stack-sm">${rows.join("")}</div>` : emptyBox("", "暂无执行步骤或消息。");
  } else if (ins.tab === "final") {
    const lastMsg = [...items].reverse().find((e) => (e?.item?.type || e?.type) === "agentMessage");
    const text = detail?.liveText || lastMsg?.item?.text || lastMsg?.text || "";
    body = ins.raw ? `<pre class="raw-box">${esc(text || "暂无输出。")}</pre>` : `<div class="msg-card"><div class="md-box">${renderMarkdown(text)}</div></div>`;
  } else if (ins.tab === "git" && !detail?.git && ins.loading) body = emptyBox("", `正在加载 @${esc(m.name)} 的 Git 状态…`);
  else body = renderGitTab(detail?.git);

  const subTabs = [["stream", `对话流 (${items.length})`], ["final", "最终产出"], ["git", "Git"]].map(([id, lbl]) =>
    `<button class="seg-btn ${ins.tab === id ? "active" : ""}" type="button" data-inspect-tab-btn="${id}">${esc(lbl)}</button>`
  ).join("");
  const rightTool = ins.tab === "final"
    ? `<button id="btn-toggle-raw" class="btn btn-xs" type="button">${ins.raw ? "渲染 Markdown" : "查看原文"}</button>`
    : `<span class="muted mono">r#${esc(m.read_seq || 0)} · p#${esc(m.last_post_seq || 0)}</span>`;

  return `<div class="agents-layout">
    <aside class="agent-rail" aria-label="成员列表">${rail}</aside>
    <section class="inspector-pane">
      <div class="insp-head">
        <div class="row between"><div class="row"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span><strong>@${esc(m.name)}</strong>${harnessBadge(m.harness)}${stateBadge(m)}<span class="muted">T${esc(m.turns || 0)} · ${esc(tokStr)}</span></div><div class="row">${actions}</div></div>
        ${renderModelControls(m, live)}
      </div>
      ${m.pure ? `<div class="notice-bar" role="status">纯净零记忆模式（${esc(HARNESS_LABELS[m.harness || "codex"] || "Codex")} zero-memory）：会话不落盘，不支持 resume 追问或热切模型。</div>` : ""}
      <div class="insp-subnav"><div class="seg">${subTabs}</div>${rightTool}</div>
      <div id="insp-body" class="insp-body">${body}</div>
    </section>
  </div>`;
}

function renderBoard(swarm) {
  const pills = [
    `<button class="pill ${state.selectedChannel === "*" ? "active" : ""}" type="button" data-channel="*">全部 (${swarm.posts.length})</button>`,
    ...swarm.channels.map((ch) => `<button class="pill ${state.selectedChannel === ch.name ? "active" : ""}" type="button" data-channel="${esc(ch.name)}">#${esc(ch.name)} (${esc(ch.postCount || 0)})${ch.archived ? ` ${badge("已归档")}` : ""}</button>`),
  ].join("");
  const q = state.boardQuery.trim().toLowerCase();
  const posts = swarm.posts.filter((p) => (state.selectedChannel === "*" || (p.channel || "main") === state.selectedChannel) && (!q || `${p.agent} ${p.text}`.toLowerCase().includes(q)));
  const feed = posts.length ? posts.map((p) => {
    const text = String(p.text || ""), isLong = text.length > 360 || text.split("\n").length > 6, expanded = state.expandedPosts.has(p.seq);
    const agent = swarm.memberByName.has(p.agent) && p.agent !== "coordinator" ? workerLink(p.agent) : `<strong>@${esc(p.agent)}</strong>`;
    const kindTag = p.kind && p.kind !== "post" ? badge(p.kind, p.kind === "stall" ? "b-warn" : "b-info") : "";
    const head = `<span class="mono">#${esc(p.seq)}</span>${agent}${badge(`#${p.channel || "main"}`)}${kindTag}${p.autoPosted ? badge("auto") : ""}<span class="muted">${esc(fmtTime(p.ts))}</span>`;
    const toggle = isLong ? `<button class="btn btn-xs mt" type="button" data-expand-post="${esc(p.seq)}">${expanded ? "收起" : "展开"}</button>` : "";
    return `<article class="post ${p.kind === "stall" ? "is-stall" : p.kind === "brief" ? "is-brief" : ""}"><div class="post-head">${head}</div><div class="post-body">${formatPostText(isLong && !expanded ? `${text.slice(0, 360)}…` : text)}</div>${toggle}</article>`;
  }).join("") : emptyBox("暂无匹配的消息");
  return `<div class="scroll-pane"><div class="pill-bar">${pills}<input id="board-search" class="search-box" type="text" value="${esc(state.boardQuery)}" placeholder="筛选消息…" aria-label="筛选消息" /></div><div id="board-feed" class="stack">${feed}</div></div>`;
}

function syncComposer() {
  const bar = $("composer-bar"), select = $("composer-channel"), target = $("composer-target"), input = $("composer-input"), btn = $("composer-send");
  if (!bar || !select || !input || !btn || !target) return;
  const key = composerKey();
  if (key !== state.composerKey) {
    if (state.composerKey) {
      if (input.value) state.drafts.set(state.composerKey, input.value);
      else state.drafts.delete(state.composerKey);
    }
    if (state.composerKey || state.drafts.has(key)) input.value = state.drafts.get(key) ?? "";
    state.composerKey = key;
  }
  const activeWorker = state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker ? state.swarm?.memberByName.get(state.inspector.worker) : null;
  const agentLive = Boolean(activeWorker && !activeWorker.killed && !activeWorker.pure);
  const visible = Boolean(actionSwarmId() && state.topView === "swarm" && (state.activeTab === "board" || agentLive));
  bar.classList.toggle("hidden", !visible);
  if (!visible) return;
  select.classList.toggle("hidden", agentLive);
  target.classList.toggle("hidden", !agentLive);
  if (agentLive) {
    target.textContent = `@${activeWorker.name}`;
    input.placeholder = `发给 @${activeWorker.name}…（运行中将实时 steer 注入，待命时唤醒）`;
  } else {
    input.placeholder = "发布到消息板… (@worker, @#channel, @all)";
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
  const topFocused = Boolean(state.openMenu) || ((document.activeElement?.tagName === "SELECT" || state.editingCap) && topSlot.contains(document.activeElement));
  if (!(silent && topFocused)) updateSlot(topSlot, state.data ? renderTopbar(state.data) : "");
  updateSlot(tabsSlot, renderTabs(swarm));

  const mainFocused = silent && document.activeElement && mainSlot.contains(document.activeElement) && ["SELECT", "INPUT", "TEXTAREA"].includes(document.activeElement.tagName);
  if (!mainFocused && !(silent && state.topView === "rules")) {
    const prevScroll = mainSlot.querySelector(".scroll-pane, .insp-body")?.scrollTop || 0;
    const prevRail = mainSlot.querySelector(".agent-rail")?.scrollTop || 0;
    let html;
    if (!state.data) {
      html = emptyBox(state.error ? "连接失败" : state.connecting ? "正在连接 Codex Swarm…" : "加载中…", esc(state.error || "同步蜂群状态与成员信息。"), `<button id="btn-retry" class="btn btn-primary" type="button"${state.connecting ? " disabled" : ""}>${state.connecting ? "连接中…" : "重试"}</button>`);
    } else if (state.topView === "rules") {
      html = renderRulesView();
    } else if (state.topView === "fleet") {
      html = renderFleetView(state.data);
    } else if (!swarm) {
      const msg = state.data.selectionSource === "context_unbound"
        ? "当前对话尚未绑定 Codex Swarm，可在上方下拉选择一个历史蜂群或开启新蜂群。"
        : state.data.selectionError === "SWARM_NOT_FOUND"
          ? "所选蜂群不存在或已被删除。"
          : "当前暂无活跃的 Codex Swarm。";
      html = emptyBox("暂无绑定蜂群", msg, `<button id="btn-empty-refresh" class="btn btn-primary" type="button">刷新</button>`);
    } else {
      html = state.activeTab === "agents" ? renderAgentsView(swarm) : state.activeTab === "board" ? renderBoard(swarm) : renderOverview(swarm);
    }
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
  if (el.id === "cap-input") void changeConcurrencyCap(el.value);
  else if (el.id === "composer-channel") state.composerChannel = el.value || "main";
  else if (el.dataset?.modelSwap) runWorkerAction("model", el.dataset.modelSwap, { model: el.value || null });
  else if (el.dataset?.effortSwap) runWorkerAction("model", el.dataset.effortSwap, { effort: el.value || null });
});

shell.addEventListener("focusin", (e) => {
  if (e.target.id === "cap-input") {
    state.editingCap = true;
    state.capDraft = e.target.value;
  }
});

shell.addEventListener("focusout", (e) => {
  if (e.target.id === "cap-input") {
    state.editingCap = false;
    state.capDraft = null;
  }
});

shell.addEventListener("input", (e) => {
  if (e.target.id === "cap-input") {
    state.editingCap = true;
    state.capDraft = e.target.value;
    return;
  }
  if (e.target.id === "rules-editor") {
    cancelRulesLoad();
    state.rules.draft = e.target.value;
    state.rules.dirty = true;
    state.rules.confirmReset = null;
    syncRulesControls();
    return;
  }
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

shell.addEventListener("keydown", (e) => {
  if (e.target.id === "cap-input" && e.key === "Enter") {
    e.preventDefault();
    void changeConcurrencyCap(e.target.value);
  }
  if (e.target.id === "rules-editor" && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    void saveRules();
  }
});

shell.addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn || btn.disabled) return;
  const d = btn.dataset;
  if (["btn-refresh", "btn-retry", "btn-empty-refresh"].includes(btn.id)) return void refreshState();
  if (btn.id === "btn-follow") return followContext();
  if (btn.id === "btn-cap-dec") {
    const cur = state.data?.maxConcurrent ?? 24;
    return void changeConcurrencyCap(Math.max(1, cur - 1));
  }
  if (btn.id === "btn-cap-inc") {
    const cur = state.data?.maxConcurrent ?? 24;
    const limit = state.data?.maxConcurrentConfig?.limit ?? 64;
    return void changeConcurrencyCap(Math.min(limit, cur + 1));
  }
  if (btn.id === "btn-cap-reset") return void changeConcurrencyCap(null);
  if (btn.id === "btn-live") { state.autoRefresh = !state.autoRefresh; render(); return schedulePoll(); }
  if (btn.id === "btn-toggle-raw") { state.inspector.raw = !state.inspector.raw; return render(); }
  if (btn.id === "btn-rules-save") return void saveRules();
  if (btn.id === "btn-rules-reload") return void loadRules();
  if (btn.id === "btn-rules-clear") return clearRules();
  if (d.rulesTemplate) return insertRulesTemplate(d.rulesTemplate);
  if (btn.id === "composer-send") return postComposerMessage();
  if (d.ddToggle) {
    state.openMenu = state.openMenu === d.ddToggle ? null : d.ddToggle;
    return render();
  }
  if (d.ddPick) {
    const pick = d.ddPick, val = d.ddVal || "";
    state.openMenu = null;
    render();
    if (pick === "swarm") return val ? requestPin(val) : followContext();
    if (pick === "tier" && val) return void changeQuotaTier(val);
    return;
  }
  if (d.topView) {
    state.topView = d.topView;
    render();
    if (d.topView === "rules" && (!state.rules.loaded || !state.rules.dirty)) void loadRules({ silent: state.rules.loaded });
    return;
  }
  if (d.jumpSwarm) return requestPin(d.jumpSwarm, { worker: d.jumpWorker || null });
  if (d.deleteSwarm) return deleteSwarmAction(d.deleteSwarm);
  if (d.selectSwarm) return requestPin(d.selectSwarm);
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
  else if (d.inspectTabBtn) {
    state.inspector.tab = d.inspectTabBtn;
    render();
    if (d.inspectTabBtn === "git" || !state.inspector.detail) void loadWorkerDetail(true);
    return;
  }
  else if (d.interrupt) return runWorkerAction("interrupt", d.interrupt);
  else if (d.kill) return runWorkerAction("kill", d.kill);
  else return;
  render();
});

document.addEventListener("click", (e) => {
  if (state.openMenu && !e.target.closest?.(".dd")) { state.openMenu = null; render(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.openMenu) { state.openMenu = null; render(); }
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

  const inst = new App({ name: "Codex Swarm", version: "0.7.1" }, {});
  inst.ontoolinput = ({ arguments: args }) => {
    if (gen !== seqs.connect) return;
    if (typeof args?.contextId === "string" && args.contextId.trim()) state.contextId = args.contextId.trim();
    if (typeof args?.swarmId === "string" && args.swarmId.trim()) {
      state.selectionMode = "pinned";
      state.pinnedSwarmId = args.swarmId.trim();
      state.selectionSeq++;
      seqs.state++;
    }
  };
  inst.ontoolresult = (result) => {
    if (gen !== seqs.connect) return;
    if (result?.isError) { state.error = result?.content?.[0]?.text || "Tool call failed"; render(); return schedulePoll(); }
    const sc = result?.structuredContent;
    if (sc) {
      if (isUnscopedGlobalSnapshot(sc)) return;
      seqs.state++;
      ingestState(sc);
      render();
      if (state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker) void loadWorkerDetail();
      schedulePoll();
    }
  };
  inst.onhostcontextchanged = (ctx) => { if (gen === seqs.connect) applyHostContext(ctx); };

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
    applyHostContext(app.getHostContext());
    if (state.data && isUnscopedGlobalSnapshot(state.data)) {
      state.data = null;
      state.swarm = null;
      state.confirmedSwarmId = null;
    }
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
