import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

let app = null;

const state = {
  connected: false,
  connecting: false,
  canCallServer: true,
  data: null,
  topView: "swarm", // "fleet" | "swarm"
  selectionMode: "auto",
  pinnedSwarmId: null,
  confirmedSwarmId: null,
  contextId: null,
  selectionSeq: 0,
  pendingJump: null,
  fleetFilter: "all",
  rosterFilter: "all",
  issuesFirst: false,
  fleetScroll: 0,
  viewMode: "worker", // "worker" | "board" | "artifacts" | "pipelines"
  selectedWorker: null,
  selectedTurn: null,
  selectedArtifactId: null,
  artifactPages: null, // { swarmId, artifactId, artifact, content, nextOffsetBytes, totalBytes, eof, sha256 }
  loadingArtifact: false,
  activeTab: "output", // "output" | "timeline" | "prompt" | "stderr"
  showRawOutput: false,
  showRawEvents: false,
  workerDetail: null,
  detailWasLive: false,
  detailError: null,
  loadingDetail: false,
  autoRefresh: true,
  busyAction: false,
  pendingTier: null,
  pendingCap: false,
  editingCap: false,
  capDraft: null,
  composerKey: null,
  drafts: new Map(),
  modelOverrides: new Map(),
  composerModelSig: "",
  confirmKillAllUntil: 0,
  lastUpdatedText: "",
  error: null,
};

let pollTimer = null;
let stateReqSeq = 0;
let detailReqSeq = 0;
let artifactReqSeq = 0;
let connectGen = 0;
let loadingDetailKey = null;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDuration(startIso, endIso) {
  if (!startIso) return "-";
  const s = Date.parse(startIso);
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return "-";
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return `${m}m${sec % 60}s`;
}

function fmtAge(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 5) return "刚刚";
  if (sec < 60) return `${sec}s前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m前`;
  return `${Math.floor(sec / 3600)}h前`;
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour12: false });
  } catch {
    return iso;
  }
}

function fmtNum(n) {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtBytes(b) {
  if (!Number.isFinite(b)) return "0B";
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)}MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)}KB`;
  return `${b}B`;
}

function statusLabel(st) {
  if (st === "starting") return "启动中";
  if (st === "running") return "运行中";
  if (st === "cancelling") return "停止中";
  if (st === "paused") return "已暂停";
  if (st === "waiting") return "待命";
  if (st === "succeeded" || st === "completed") return "完成";
  if (st === "failed") return "失败";
  if (st === "blocked") return "阻塞";
  if (st === "ready") return "就绪";
  if (st === "pending") return "等待依赖";
  if (st === "dispatching") return "派发中";
  if (st === "queued") return "排队中";
  if (st === "verifying") return "验证中";
  if (st === "awaiting_review") return "待评审";
  if (st === "killed" || st === "cancelled") return "已停止";
  return st || "-";
}

function badgeClassForState(st) {
  if (["running", "starting", "ready", "dispatching", "verifying"].includes(st)) return "b-running";
  if (st === "paused" || st === "awaiting_review" || st === "queued" || st === "cancelling") return "b-warn";
  if (st === "waiting" || st === "succeeded" || st === "completed") return "b-waiting";
  if (st === "failed" || st === "blocked") return "b-failed";
  return "b-neutral";
}

function isRunningStatus(st) {
  return st === "running" || st === "starting";
}

function workerStatus(w) {
  // A cancellation request can precede the terminal status by several polls.
  const stopping = w.cancelRequested || w.quality?.state === "cancelling" || w.quality?.status === "cancelling";
  return isRunningStatus(w.status) && stopping ? "cancelling" : w.status;
}

function statusBadge(status) {
  return `<span class="badge ${badgeClassForState(status)}">${esc(statusLabel(status))}</span>`;
}

function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 2800);
}

function renderMarkdown(md) {
  const src = String(md || "").replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  const out = [];
  let inCode = false;
  let codeLines = [];
  let inList = false;
  let tableRows = [];

  const formatInline = (txt) => {
    let s = esc(txt);
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return s;
  };

  const flushList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const rows = tableRows.filter((r) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(r));
    if (rows.length > 0) {
      const parseCells = (r) =>
        r
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const head = parseCells(rows[0]);
      out.push("<table><thead><tr>" + head.map((c) => `<th>${formatInline(c)}</th>`).join("") + "</tr></thead><tbody>");
      for (let i = 1; i < rows.length; i++) {
        const cells = parseCells(rows[i]);
        out.push("<tr>" + cells.map((c) => `<td>${formatInline(c)}</td>`).join("") + "</tr>");
      }
      out.push("</tbody></table>");
    }
    tableRows = [];
  };

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      flushList();
      flushTable();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (/^\s*\|.+\|\s*$/.test(line)) {
      flushList();
      tableRows.push(line);
      continue;
    } else {
      flushTable();
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      flushList();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${formatInline(hMatch[2])}</h${lvl}>`);
      continue;
    }
    const liMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (liMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${formatInline(liMatch[1])}</li>`);
      continue;
    }
    flushList();
    if (line.trim() === "") continue;
    out.push(`<p>${formatInline(line)}</p>`);
  }
  if (inCode) {
    out.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
  }
  flushList();
  flushTable();
  return out.join("") || `<p>${esc(src)}</p>`;
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

async function callAppTool(name, args = {}) {
  if (!app || !state.connected) {
    throw new Error("未连接到宿主 MCP 服务");
  }
  if (!state.canCallServer) {
    throw new Error("当前视图不支持直接调用 MCP 工具");
  }
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res?.content?.[0]?.text || `Tool ${name} failed`;
    throw new Error(errText);
  }
  if (res?.structuredContent) return res.structuredContent;
  const txt = res?.content?.[0]?.text;
  if (txt) {
    try {
      return JSON.parse(txt);
    } catch {
      return { text: txt };
    }
  }
  return null;
}

function resetDetail() {
  detailReqSeq++;
  loadingDetailKey = null;
  state.workerDetail = null;
  state.detailWasLive = false;
  state.detailError = null;
  state.loadingDetail = false;
}

function resetSelection() {
  resetDetail();
  artifactReqSeq++;
  state.loadingArtifact = false;
  state.selectedWorker = null;
  state.selectedTurn = null;
  state.selectedArtifactId = null;
  state.artifactPages = null;
  state.activeTab = "output";
  state.confirmKillAllUntil = 0;
}

function selectWorker(name, turn = null, tab = "output") {
  resetDetail();
  state.viewMode = "worker";
  state.selectedWorker = name;
  state.selectedTurn = turn;
  state.activeTab = tab;
  state.showRawEvents = false;
}

function invalidateSelection() {
  state.selectionSeq++;
  stateReqSeq++;
  state.pendingJump = null;
  state.confirmKillAllUntil = 0;
}

function clearContextSnapshot() {
  if (state.data) ingestState({ ...state.data, currentSwarm: null, selectionSource: null, selectionError: null });
}

function followContext() {
  invalidateSelection();
  state.selectionMode = "auto";
  state.pinnedSwarmId = null;
  // Do not leave the old conversation actionable while resolving the new one.
  clearContextSnapshot();
  render();
  if (state.connected) void refreshState();
}

function requestPin(swarmId, target) {
  if (!swarmId || !state.connected || !state.canCallServer) return;
  invalidateSelection();
  // Commit the pin only after the target snapshot arrives. Keep the old
  // selection and its drafts intact if the request fails.
  state.pendingJump = { swarmId, ...target };
  render();
  void refreshState();
}

function actionSwarmId() {
  const id = state.confirmedSwarmId;
  if (!id || state.pendingJump || id !== state.data?.currentSwarm?.meta?.swarmId ||
      (state.selectionMode === "pinned" && state.pinnedSwarmId !== id)) return null;
  return id;
}

function ingestState(payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.selectionSource === "context_unbound" || payload.selectionError === "SWARM_NOT_FOUND") {
    payload = { ...payload, currentSwarm: null };
  }
  const prevSwarmId = state.data?.currentSwarm?.meta?.swarmId || null;
  state.data = payload;
  state.error = null;
  state.lastUpdatedText = fmtTime(payload.generatedAt || new Date().toISOString());

  const nextSwarmId = payload.currentSwarm?.meta?.swarmId || null;
  state.confirmedSwarmId = nextSwarmId;
  if (prevSwarmId !== nextSwarmId) resetSelection();

  const workers = payload.currentSwarm?.workers || [];
  // Consume only after clearing the previous swarm. A missing target must never
  // silently redirect a Fleet click to the first running worker.
  const jump = state.pendingJump;
  if (jump) {
    state.pendingJump = null;
    if (nextSwarmId !== jump.swarmId || (jump.name && !workers.some(w => w.name === jump.name))) {
      state.topView = "fleet";
      showToast("目标蜂群或 worker 暂不可用");
      return;
    }
    state.topView = "swarm";
    state.rosterFilter = "all";
    state.selectionMode = "pinned";
    state.pinnedSwarmId = nextSwarmId;
    if (jump.dropdown) state.viewMode = "worker";
    else if (jump.name) selectWorker(jump.name, jump.turn);
    else state.viewMode = "pipelines";
    if (!jump.dropdown) return;
  }
  if (state.viewMode === "worker") {
    if (!state.selectedWorker || !workers.some((w) => w.name === state.selectedWorker)) {
      const preferred = workers.find((w) => isRunningStatus(w.status)) || workers[0] || null;
      selectWorker(preferred?.name ?? null);
    }
  }
}

function matchesDetail(detail, swarmId, name, turn) {
  return Boolean(detail && detail.swarm?.swarmId === swarmId && detail.worker?.name === name && detail.turn === turn);
}

async function loadWorkerDetail() {
  const swarmId = state.data?.currentSwarm?.meta?.swarmId;
  const name = state.selectedWorker;
  const worker = state.data?.currentSwarm?.workers?.find(w => w.name === name);
  const reqTurn = state.selectedTurn ?? worker?.turnCount ?? 1;
  if (!swarmId || !name || state.topView !== "swarm" || state.viewMode !== "worker" || !state.connected || !state.canCallServer) return;
  const key = JSON.stringify([swarmId, name, reqTurn]);
  if (loadingDetailKey === key) return;

  const mySeq = ++detailReqSeq;
  loadingDetailKey = key;
  state.loadingDetail = true;
  state.detailError = null;
  if (!state.workerDetail) render();
  try {
    const detail = await callAppTool("app_read_worker", {
      swarmId,
      name,
      turn: reqTurn,
    });
    if (
      mySeq === detailReqSeq &&
      state.data?.currentSwarm?.meta?.swarmId === swarmId &&
      state.selectedWorker === name &&
      (state.selectedTurn ?? state.data.currentSwarm.workers.find(w => w.name === name)?.turnCount ?? 1) === reqTurn
    ) {
      if (!matchesDetail(detail, swarmId, name, reqTurn)) throw new Error(`未收到 Turn ${reqTurn} 的匹配详情`);
      state.workerDetail = detail;
      state.detailWasLive = reqTurn === worker?.turnCount && isRunningStatus(worker.status);
    }
  } catch (err) {
    if (mySeq === detailReqSeq) {
      state.detailError = `读取 @${name} T${reqTurn} 失败: ${err.message}`;
    }
  } finally {
    if (mySeq === detailReqSeq) {
      state.loadingDetail = false;
      loadingDetailKey = null;
      render();
    }
  }
}

async function loadArtifact(artifactId, { append = false } = {}) {
  const swarmId = state.data?.currentSwarm?.meta?.swarmId;
  if (!swarmId || !artifactId || !state.connected || !state.canCallServer) return;

  const offsetBytes =
    append && state.artifactPages && state.artifactPages.artifactId === artifactId
      ? state.artifactPages.nextOffsetBytes
      : 0;

  const mySeq = ++artifactReqSeq;
  if (!append) state.artifactPages = null;
  state.loadingArtifact = true;
  state.selectedArtifactId = artifactId;
  render();

  try {
    const page = await callAppTool("app_read_artifact", {
      swarmId,
      artifactId,
      offsetBytes,
      maxBytes: 24576,
    });
    if (mySeq !== artifactReqSeq || state.selectedArtifactId !== artifactId || state.data?.currentSwarm?.meta?.swarmId !== swarmId) return;
    if (append && state.artifactPages && state.artifactPages.artifactId === artifactId) {
      if (page.sha256 !== state.artifactPages.sha256) throw new Error("产物校验值已变化，请重新打开");
      state.artifactPages = {
        ...page,
        swarmId,
        artifactId,
        content: state.artifactPages.content + (page.content || ""),
      };
    } else {
      state.artifactPages = { ...page, swarmId, artifactId };
    }
  } catch (err) {
    if (mySeq === artifactReqSeq) {
      showToast(`读取产物失败: ${err.message}`);
    }
  } finally {
    if (mySeq === artifactReqSeq) {
      state.loadingArtifact = false;
      render();
    }
  }
}

async function refreshState({ silent = false } = {}) {
  if (!state.connected) {
    await boot();
    return;
  }
  if (!state.canCallServer) return;

  clearTimeout(pollTimer);
  const reqSwarmId = state.pendingJump?.swarmId ?? (state.selectionMode === "pinned" ? state.pinnedSwarmId : null);
  const args = reqSwarmId ? { swarmId: reqSwarmId } : state.contextId ? { contextId: state.contextId } : {};
  const selection = state.selectionSeq;
  const mySeq = ++stateReqSeq;
  try {
    let payload = await callAppTool("app_get_state", args);
    if (mySeq !== stateReqSeq || selection !== state.selectionSeq) return;
    if (!payload || payload.selectionError === "SWARM_NOT_FOUND" ||
        (reqSwarmId && payload.currentSwarm?.meta?.swarmId !== reqSwarmId)) {
      if (state.pendingJump || !payload) throw new Error("蜂群不存在");
      payload = { ...payload, currentSwarm: null, selectionError: "SWARM_NOT_FOUND" };
    }
    if (state.pendingJump?.name && !payload.currentSwarm.workers?.some(w => w.name === state.pendingJump.name)) {
      throw new Error("目标 worker 暂不可用");
    }
    ingestState(payload);
    if (!state.confirmedSwarmId) return render();

    const curW = payload?.currentSwarm?.workers?.find((w) => w.name === state.selectedWorker);
    const curSwarmId = payload?.currentSwarm?.meta?.swarmId;
    const turn = state.selectedTurn ?? curW?.turnCount ?? 1;
    const historical = turn < curW?.turnCount;
    const detailMatches = matchesDetail(state.workerDetail, curSwarmId, curW?.name, turn);
    const previous = state.workerDetail?.worker;
    // A pinned live turn may have ended between polls. Fetch its final snapshot
    // once, then ignore changes to the worker's later turns.
    const needsUpdate = historical ? state.detailWasLive : isRunningStatus(curW?.status) || previous?.status !== curW?.status;

    if (
      state.topView === "swarm" &&
      state.viewMode === "worker" &&
      curW &&
      (!detailMatches || !silent || needsUpdate)
    ) {
      if (!detailMatches) state.workerDetail = null;
      if (state.workerDetail || state.loadingDetail) render();
      await loadWorkerDetail();
    } else render();
  } catch (err) {
    if (mySeq === stateReqSeq) {
      state.error = err.message;
      state.pendingJump = null;
      if (!silent) showToast(`刷新失败: ${err.message}`);
      render();
    }
  } finally {
    if (mySeq === stateReqSeq) schedulePoll();
  }
}

function activeFleet(data) {
  const stats = data?.fleetStats;
  return Boolean((stats?.occupied ?? data?.globalRunningCount ?? data?.fleet?.length) ||
    (stats?.queued ?? data?.queue?.length) || stats?.verifying || stats?.awaitingReview);
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (document.hidden || !state.autoRefresh || !state.connected || !state.canCallServer) return;
  pollTimer = setTimeout(() => void refreshState({ silent: true }), activeFleet(state.data) ? 2500 : 8000);
}

document.addEventListener("visibilitychange", () => {
  clearTimeout(pollTimer);
  updateCountdowns();
  if (!document.hidden && state.autoRefresh && state.connected && state.canCallServer) void refreshState({ silent: true });
});

function canResumeWorker(w) {
  if (!w || w.pure || (state.selectedTurn && state.selectedTurn !== w.turnCount)) return false;
  if (w.canResume === false || workerStatus(w) === "cancelling") return false;
  // Only legacy snapshots lack an explicit decision.
  return w.status === "paused" || w.canResume === true || (w.canResume == null && w.status === "waiting" && Boolean(w.threadId));
}

async function submitComposer() {
  const inp = document.getElementById("composer-input");
  if (!inp || state.busyAction) return;
  const text = inp.value.trim();
  if (!text) return;

  const swarmId = actionSwarmId();
  const key = state.composerKey;
  const name = state.selectedWorker;
  if (!swarmId || !key || key !== composerKey()) {
    showToast("当前视图正在切换 Swarm，请稍后重试");
    return;
  }
  // Recheck the current snapshot even for a queued Enter/click from the previous render.
  if (state.topView !== "swarm" || !state.canCallServer) return;
  if (state.viewMode !== "board") {
    const worker = state.data.currentSwarm.workers?.find(w => w.name === state.selectedWorker);
    if (state.viewMode !== "worker" || !canResumeWorker(worker)) {
      updateComposer();
      return;
    }
  }

  const original = inp.value;
  state.busyAction = true;
  updateComposer();
  try {
    if (state.viewMode === "board") {
      await callAppTool("app_post_board", { swarmId, to: "all", kind: "note", body: text });
      showToast("已发布到共享消息板");
    } else if (name) {
      const modelSel = document.getElementById("composer-model");
      const chosenModel = modelSel?.value.trim();
      await callAppTool("app_send_worker", {
        swarmId,
        name,
        message: text,
        ...(chosenModel ? { model: chosenModel } : {}),
      });
      if (state.composerKey === key) state.selectedTurn = null;
      showToast(
        chosenModel
          ? `已向 @${name} 发送追问（模型: ${chosenModel}）`
          : `已向 @${name} 发送追问（Codex resume 运行中）`
      );
    }
    if (state.composerKey === key && inp.value === original) inp.value = "";
    if (state.drafts.get(key) === original) state.drafts.delete(key);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(`发送失败: ${err.message}`);
  } finally {
    state.busyAction = false;
    updateComposer();
  }
}

async function handleKillWorker(workerName, all = false, pause = false) {
  if (state.busyAction || state.topView !== "swarm") return;
  const swarmId = actionSwarmId();
  if (!swarmId) {
    showToast("当前视图正在切换 Swarm，已阻止误操作");
    return;
  }

  if (all && Date.now() > state.confirmKillAllUntil) {
    state.confirmKillAllUntil = Date.now() + 4500;
    render();
    showToast("再次点击「确认停止运行中」执行（仅停止运行中 worker，保留已完成结果）");
    setTimeout(() => {
      if (Date.now() >= state.confirmKillAllUntil) render();
    }, 4600);
    return;
  }

  state.confirmKillAllUntil = 0;
  state.busyAction = true;
  render();
  try {
    const res = await callAppTool("app_kill_worker", all ? { swarmId, all: true } : { swarmId, name: workerName, ...(pause ? { pause: true } : {}) });
    const outcomes = [
      ["已暂停", res?.paused],
      ["已停止", res?.killed],
      ["正在停止中", res?.cancelling],
      ["进程校验未通过", res?.skippedUnverified],
    ].filter(([, names]) => names?.length).map(([label, names]) =>
      `${label} ${names.length === 1 ? `@${names[0]}` : `${names.length} 个 worker`}`
    );
    showToast(outcomes.join(" · ") || (all ? "没有可停止的运行中 worker" : `未确认 @${workerName} 的停止结果`));
    await refreshState({ silent: true });
  } catch (err) {
    showToast(!all && /unverified PID/i.test(err.message)
      ? `进程校验未通过 @${workerName}`
      : `${pause ? "暂停" : "停止"}失败: ${err.message}`);
  } finally {
    state.busyAction = false;
    render();
  }
}

function gateInfo(item) {
  const q = item.quality || {};
  const phase = item.state || q.state || q.status || q.phase || item.status;
  const action = item.nextAction || q.nextAction;
  const lastVerify = item.lastVerify ?? q.lastVerify;
  const verify = item.verifyStatus || lastVerify?.status || q.verifyStatus || q.verify?.status;
  const verdict = item.lastVerdict ?? q.lastVerdict;
  return {
    phase, verify, action,
    previousVerification: lastVerify?.turn && lastVerify.turn < (item.turn ?? item.turnCount) ? lastVerify.turn : null,
    verdict: verdict?.verdict ?? verdict,
    reviewOf: item.reviewOf || q.reviewOf,
    reviewerId: item.reviewerId || q.reviewerId,
    maxRevisions: item.maxRevisions ?? q.maxRevisions,
    rounds: item.reviewRounds ?? q.reviewRounds ?? 0,
    limit: item.maxReviewRounds ?? q.maxReviewRounds,
    verifyRevisions: item.verifyRevisions ?? q.verifyRevisions ?? 0,
    reviewRevisions: item.reviewRevisions ?? q.reviewRevisions ?? 0,
    revising: phase === "revising" || action === "verify_revise" || action === "review_revise",
    failed: ["failed", "exhausted", "blocked"].includes(phase) || ["failed", "timed_out", "spawn_error"].includes(verify),
  };
}

function gateBadges(item) {
  const g = gateInfo(item);
  const tags = [];
  const badge = (label, cls = "b-neutral") => tags.push(`<span class="badge ${cls}">${esc(label)}</span>`);
  if (g.phase === "verifying" || g.verify === "running") badge("verify 验证中", "b-running");
  else if (g.previousVerification) badge(`T${g.previousVerification} verify · ${g.verify}`, "b-neutral");
  else if (g.verify === "passed") badge("verify ✓", "b-waiting");
  else if (g.verify) badge(`verify ${g.failed ? "✕ " : ""}${g.verify}`, g.failed ? "b-failed" : "b-neutral");
  else if (item.verifyCmd) badge("verify 待验证");
  if (g.phase === "awaiting_review") badge("待评审", "b-warn");
  if (g.reviewOf || g.reviewerId || g.rounds || g.verdict || g.phase === "awaiting_review" || item.preset === "judge" || item.preset === "audit") {
    const rounds = g.limit ? ` ${g.rounds}/${g.limit}` : g.rounds ? ` ${g.rounds} 轮` : "";
    badge(`Critic${rounds}${g.verdict ? ` · ${g.verdict}` : ""}`, g.verdict === "PASS" ? "b-waiting" : g.verdict === "REVISE" ? "b-warn" : "b-neutral");
  }
  if (g.revising) badge(g.action === "verify_revise" ? "验证返工" : "评审返工", "b-warn");
  if (g.verifyRevisions) badge(`验证返工 ${g.verifyRevisions}${g.maxRevisions != null ? `/${g.maxRevisions}` : ""}`);
  if (g.reviewRevisions) badge(`评审返工 ${g.reviewRevisions}`);
  if (g.failed && item.quality?.errorCode && !g.verify) badge(item.quality.errorCode, "b-failed");
  return tags.join("");
}

function retryDelay(deadline) {
  return `剩余 ${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s`;
}

function workerSignals(w) {
  const conflicts = gitConflictCount(w);
  const stall = w.stall;
  const deadline = Date.parse(w.nextRetryAt);
  const delay = w.retrying && Number.isFinite(deadline)
    ? ` · <span data-retry-at="${deadline}">${retryDelay(deadline)}</span>` : "";
  const reason = [w.retryKind, w.retryStrategy, w.lastRetryReason].filter(Boolean).join(" · ");
  const silence = Number.isFinite(stall?.silenceSec) ? ` · 静默 ${stall.silenceSec >= 60 ? `${Math.floor(stall.silenceSec / 60)}m` : `${stall.silenceSec}s`}` : "";
  return `<span class="worker-config">${esc(w.model || "默认模型")} · ${esc(w.reasoningEffort || "默认深度")} · ${esc(w.preset || "default")}${w.qualityProfile ? ` · ${esc(w.qualityProfile)}` : ""}</span>
    ${conflicts > 0 ? `<span class="badge b-failed">Git 冲突 ${esc(conflicts)}</span>` : ""}
    ${w.retrying || w.retryCount > 0 ? `<span class="badge ${w.retrying ? "b-warn" : "b-neutral"}" title="${esc(reason)}">↻ ${w.retrying ? "重试" : "已重试"} ${esc(w.retryCount || 0)}${w.retryMax != null ? `/${esc(w.retryMax)}` : ""}${delay}</span>` : ""}
    ${w.retrying && reason ? `<span class="retry-reason" title="${esc(reason)}">${esc(reason)}</span>` : ""}
    ${hasStall(w) ? `<span class="badge ${stall.level === "critical" ? "b-failed" : "b-warn"}" title="${esc(stall.reason)}">⚠ ${stall.level === "critical" ? "疑似停滞" : "长时间无进展"}${esc(silence)}</span>` : ""}
    ${gateBadges(w)}`;
}

function hasStall(w) {
  return ["critical", "warning"].includes(w.stall?.level);
}

function gitConflictCount(w) {
  const counts = w.gitSummary?.counts;
  return counts?.conflicted ?? counts?.unmerged ?? 0;
}

function issuePriority(w) {
  if (["failed", "blocked"].includes(w.status) || gitConflictCount(w) > 0) return 1;
  if (hasStall(w)) return w.stall.level === "critical" ? 2 : 3;
  if (w.retrying) return 4;
  const g = gateInfo(w);
  if (g.failed || g.revising || g.verdict === "REVISE") return 5;
  if (["awaiting_review", "queued"].includes(g.phase)) return 6;
  return 0;
}

function workerList(workers, filter) {
  const attention = workers.filter(issuePriority);
  const visible = filter === "all" ? workers : attention;
  const rows = state.issuesFirst ? [...visible].sort((a, b) => (issuePriority(a) || 99) - (issuePriority(b) || 99)) : visible;
  const controls = `<div class="list-controls">
    <div class="seg">${[["all", "全部", workers.length], ["attention", "需关注", attention.length]].map(([id, label, count]) =>
      `<button class="seg-btn ${filter === id ? "active" : ""}" type="button" data-filter="${id}" aria-pressed="${filter === id}">${label} ${count}</button>`).join("")}</div>
    <button class="btn btn-xs" type="button" data-sort-issues aria-pressed="${state.issuesFirst}">${state.issuesFirst ? "✓ " : ""}异常优先</button></div>`;
  return { rows, controls };
}

function fleetKpis(data) {
  const stats = data.fleetStats || {};
  const fleet = data.fleet || [];
  const metrics = [
    ["重试中", stats.retrying ?? fleet.filter(w => w.retrying).length, "warn"],
    ["排队中", stats.queued ?? data.queue?.length, "warn"],
    ["疑似停滞", stats.stalled ?? (fleet.some(w => w.stall) ? fleet.filter(hasStall).length : null), "danger"],
    ["验证中", stats.verifying], ["待评审", stats.awaitingReview],
  ];
  return `<div class="fleet-metrics" aria-label="全局状态">${metrics.map(([label, value, tone]) =>
    `<span class="kpi-item">${label} <span class="kpi-num ${value > 0 && tone ? tone : ""}">${esc(value ?? "–")}</span></span>`).join("")}</div>`;
}

function renderTierSelect(data) {
  if (!Array.isArray(data.quotaTiers) || !data.quotaTiers.length) return "";
  const isCustomCap = data.maxConcurrentConfig?.source === "settings";
  const effectiveCap = data.maxConcurrent ?? data.quotaTier?.maxConcurrent ?? 24;
  const title = data.quotaTier?.source === "env"
    ? "当前由环境变量 CODEX_SWARM_TIER 锁定，修改将写入 settings.json，移除环境变量后生效"
    : "切换全局额度档位（会同时恢复该档位默认并发上限；右侧可重新自定义）";
  const selected = state.pendingTier ?? data.quotaTier?.id;
  const disabled = state.pendingTier || !state.connected || !state.canCallServer;
  return `<select id="tier-select" class="swarm-select" aria-label="全局额度档位" title="${title}" ${disabled ? "disabled" : ""}>
    ${data.quotaTiers.map(({ id, shortLabel }) => {
      const baseName = shortLabel.split(" · ")[0];
      const text = isCustomCap && id === selected ? `${baseName} · 自定义${effectiveCap}路` : shortLabel;
      return `<option value="${esc(id)}"${id === selected ? " selected" : ""}>${esc(text)}</option>`;
    }).join("")}
  </select>`;
}

async function changeQuotaTier(tier) {
  if (state.pendingTier || !state.connected || !state.canCallServer) return;
  const choice = state.data?.quotaTiers?.find(t => t.id === tier);
  if (!choice) return;
  state.pendingTier = tier;
  render();
  try {
    const result = await callAppTool("app_set_tier", { tier });
    // Keep the effective settings even if the following snapshot fails.
    if (result?.quotaTier) state.data.quotaTier = result.quotaTier;
    if (result?.maxConcurrent != null) state.data.maxConcurrent = result.maxConcurrent;
    if (result?.maxConcurrentConfig) state.data.maxConcurrentConfig = result.maxConcurrentConfig;
    showToast(state.data.quotaTier?.source === "env"
      ? `已保存 ${choice.shortLabel}，移除 CODEX_SWARM_TIER 后生效`
      : `额度档位已切换至 ${choice.shortLabel}`);
  } catch (err) {
    showToast(`切换额度档位失败：${err.message}`);
    return;
  } finally {
    state.pendingTier = null;
    render();
  }
  await refreshState({ silent: true });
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
    if (maxConcurrent === state.data?.maxConcurrent && state.data?.maxConcurrentConfig?.source === "settings") {
      return;
    }
  }
  state.pendingCap = true;
  state.editingCap = false;
  state.capDraft = null;
  render();
  try {
    const result = await callAppTool(
      "swarm_set_concurrency",
      reset ? { reset: true } : { maxConcurrent }
    );
    if (result?.quotaTier) state.data.quotaTier = result.quotaTier;
    if (result?.maxConcurrent != null) state.data.maxConcurrent = result.maxConcurrent;
    if (result?.maxConcurrentConfig) state.data.maxConcurrentConfig = result.maxConcurrentConfig;
    const cfg = state.data.maxConcurrentConfig;
    if (cfg?.source === "env") {
      showToast(reset
        ? "已清除自定义上限，移除 CODEX_SWARM_MAX_CONCURRENT 后恢复跟随档位"
        : `已保存并发上限 ${maxConcurrent}，移除 CODEX_SWARM_MAX_CONCURRENT 后生效`);
    } else if (reset) {
      showToast(`已恢复跟随档位默认并发上限 (${state.data.maxConcurrent})`);
    } else {
      showToast(`全局并发上限已设为 ${state.data.maxConcurrent}`);
    }
  } catch (err) {
    showToast(`设置并发上限失败：${err.message}`);
    return;
  } finally {
    state.pendingCap = false;
    render();
  }
  await refreshState({ silent: true });
}

function truncatedCount(shown = 0, total, truncated) {
  if (Number.isFinite(total) && total > shown) return `${shown}/${total}`;
  return truncated ? `${shown}（已截断）` : "";
}

// The selector lives outside the changing topbar controls. Reconcile by ID
// so even a changed running count preserves focus and the native popup.
function syncSwarmSelect(data) {
  const select = document.getElementById("swarm-select");
  if (!select) return;
  select.hidden = !data || state.topView === "fleet";
  select.disabled = !state.connected || !state.canCallServer;
  if (select.hidden) return;
  const id = state.confirmedSwarmId || "";
  const labels = new Map((data.swarms || []).map(s => [s.swarmId,
    `${s.title || s.swarmId} [${s.runningCount ? `${s.runningCount}运行/` : ""}${s.workerCount ?? 0}人]`]));
  if (!labels.has(id)) labels.set(id, id ? data.currentSwarm.meta.title || id : "选择蜂群");
  const existing = new Map(Array.from(select.options, option => [option.value, option]));
  for (const [value, option] of existing) if (!labels.has(value)) option.remove();
  let i = 0;
  for (const [value, label] of labels) {
    const option = existing.get(value) || document.createElement("option");
    if (option.value !== value) option.value = value;
    if (option.textContent !== label) option.textContent = label;
    if (select.options[i] !== option) select.insertBefore(option, select.options[i] || null);
    i++;
  }
  if (select.value !== id) select.value = id;
}

function renderTopbar(data) {
  const running = data.fleetStats?.occupied ?? data.globalRunningCount ?? data.fleet?.length ?? 0;
  const capCfg = data.maxConcurrentConfig || {};
  const maxCap = data.maxConcurrent ?? data.quotaTier?.maxConcurrent ?? 24;
  const capLimit = capCfg.limit ?? 64;
  const tierDefault = capCfg.tierDefault ?? data.quotaTier?.maxConcurrent ?? 24;
  const isCustomCap = capCfg.source === "settings";
  const capDisabled = state.pendingCap || !state.connected || !state.canCallServer;
  const capTitle = capCfg.source === "env"
    ? "当前由环境变量 CODEX_SWARM_MAX_CONCURRENT 锁定，修改将写入 settings.json，移除环境变量后生效"
    : isCustomCap
      ? `已自定义全局并发上限 ${maxCap}（当前档位默认 ${tierDefault}），点 ↺ 恢复跟随档位`
      : `全局并发上限（1–${capLimit}），可直接输入或增减自定义`;
  const inputVal = state.editingCap && state.capDraft !== null ? state.capDraft : maxCap;
  const fillCls = running >= maxCap ? "full" : running >= Math.ceil(maxCap * 0.7) ? "warn" : "";
  const pinned = state.selectionMode === "pinned";
  const binding = !state.confirmedSwarmId ? "未绑定" : pinned ? "已固定" : (data.selectionSource === "context" || Boolean(data.contextId)) ? "当前会话" : "全局默认";
  const count = truncatedCount(data.swarms?.length, data.totalSwarms, data.swarmsTruncated);
  const curRunning = (data?.currentSwarm?.workers || []).filter((w) => isRunningStatus(workerStatus(w))).length;
  const confirming = Date.now() <= state.confirmKillAllUntil;

  return `
      <div class="brand">
        <span class="brand-dot ${running > 0 ? "active" : ""}"></span>
        <span>Codex Swarm</span>
      </div>
      <div class="seg">
        <button class="seg-btn ${state.topView === "fleet" ? "active" : ""}" type="button" data-top-view="fleet">全局舰队 (${esc(running)})</button>
        <button class="seg-btn ${state.topView === "swarm" ? "active" : ""}" type="button" data-top-view="swarm">当前蜂群</button>
      </div>
      <span class="badge ${pinned ? "b-warn" : "b-neutral"}">${binding}</span>
      ${count ? `<span class="muted">蜂群 ${count}</span>` : ""}
      ${pinned ? `<button class="btn btn-xs" id="btn-follow" type="button">回到当前对话</button>` : ""}
      <div class="capacity">
        ${renderTierSelect(data)}
        <div class="cap-pill ${isCustomCap ? "cap-custom" : ""}" title="${esc(capTitle)}">
          <span>并发 ${esc(running)}/</span>
          <span class="cap-ctrl">
            <button class="cap-step" id="btn-cap-dec" type="button" aria-label="降低并发上限" ${capDisabled || maxCap <= 1 ? "disabled" : ""}>−</button>
            <input id="cap-input" class="cap-input" type="number" min="1" max="${esc(capLimit)}" value="${esc(inputVal)}" aria-label="全局并发上限" ${capDisabled ? "disabled" : ""} />
            <button class="cap-step" id="btn-cap-inc" type="button" aria-label="提高并发上限" ${capDisabled || maxCap >= capLimit ? "disabled" : ""}>+</button>
            ${isCustomCap ? `<button class="cap-step cap-reset" id="btn-cap-reset" type="button" aria-label="恢复档位默认上限" title="恢复跟随档位默认 (${esc(tierDefault)})" ${capDisabled ? "disabled" : ""}>↺</button>` : ""}
          </span>
          <progress class="cap-bar ${fillCls}" value="${esc(running)}" max="${esc(maxCap)}" aria-label="并发槽位占用"></progress>
        </div>
      </div>
      ${fleetKpis(data)}
      <div class="spacer"></div>
      <button class="btn btn-xs" id="btn-live" type="button" title="自动轮询刷新">
        ${state.autoRefresh ? (activeFleet(data) ? "● 2.5s" : "● 自动") : "○ 暂停"}
      </button>
      <button class="btn btn-xs" id="btn-refresh" type="button">刷新</button>
      ${
        state.topView === "swarm" && curRunning > 0 && state.canCallServer
          ? `<button class="btn btn-xs btn-danger" id="btn-kill-all" type="button" ${state.busyAction ? "disabled" : ""}>${confirming ? `确认停止运行中 (${curRunning})?` : `停止运行中 (${curRunning})`}</button>`
          : ""
      }
  `;
}

function renderFleetView(data) {
  const { rows, controls } = workerList(data.fleet || [], state.fleetFilter);
  const cards = rows.map(f => `
    <button type="button" class="fleet-row" data-jump-swarm="${esc(f.swarmId)}" data-jump-worker="${esc(f.name)}">
      <span class="wc-top">
        <span class="status-dot st-${esc(workerStatus(f))}"></span>
        <strong class="wc-name">@${esc(f.name)}</strong>
        ${statusBadge(workerStatus(f))}
        ${f.pure ? `<span class="badge b-pure" title="纯净零记忆模式 (--ephemeral --ignore-user-config --ignore-rules --disable hooks/memories/plugins)">纯净</span>` : ""}
        <span class="spacer"></span>
        <span class="muted">T${esc(f.turnCount)} · ${esc(fmtDuration(f.startedAt, f.finishedAt))} · ${esc(f.commandCount ?? 0)} cmd</span>
      </span>
      <span class="fleet-title">${esc(f.swarmTitle || f.swarmId)}${f.branch ? ` · ${esc(f.branch)}` : ""}</span>
      <span class="signals">${workerSignals(f)}</span>
      ${!f.retrying && f.activeCommand ? `<span class="wc-cmd-pill">▸ $ ${esc(f.activeCommand)}</span>` : ""}
      ${!f.retrying ? `<span class="wc-activity">${esc(fmtAge(f.lastProgressAt || f.lastEventAt))} ${esc(f.latestCommentary || f.latestActivity || "等待输出…")}</span>` : ""}
    </button>`).join("");
  const empty = state.fleetFilter === "all" ? "当前全局无运行中的 worker" : "运行中的 worker 暂无异常";
  const extras = [["排队任务", data.queue, true], ["最近异常", data.recentAlerts, false]].map(([label, items, queued]) => {
    if (!items?.length) return "";
    return `<section class="fleet-extra"><strong>${label} · ${items.length}</strong>${items.map(item => {
      const name = item.workerName || item.name;
      return `<button type="button" class="fleet-link" data-jump-swarm="${esc(item.swarmId)}"
        data-jump-worker="${queued ? "" : esc(name)}" data-turn="${esc(item.turn)}">
        <strong>${esc(name || item.nodeId || item.kind)}</strong> · ${esc(item.swarmTitle || item.swarmId)} · ${esc(item.message || item.reason || item.error || item.pipelineId)}
      </button>`;
    }).join("")}</section>`;
  }).join("");
  return `<div class="fleet-wrap">
    <div class="pane-head">${controls}<span class="muted">更新 ${esc(state.lastUpdatedText)}</span></div>
    <div id="fleet-list"><div class="fleet-grid">${cards || `<div class="empty-sub">${empty}</div>`}</div>${extras}</div>
  </div>`;
}

function renderKpiBar(swarm) {
  if (!swarm) return "";
  const workers = swarm.workers || [];
  let reported = 0;
  let running = 0, cancelling = 0, waiting = 0, failed = 0, killed = 0, tokIn = 0, tokOut = 0;
  for (const w of workers) {
    if (workerStatus(w) === "cancelling") cancelling++;
    else if (isRunningStatus(w.status)) running++;
    else if (w.status === "waiting") waiting++;
    else if (w.status === "failed") failed++;
    else if (w.status === "killed") killed++;
    if (w.usage) {
      reported++;
      tokIn += w.usage.input_tokens || 0;
      tokOut += w.usage.output_tokens || 0;
    }
  }
  const usage = swarm.usage || {};
  reported = swarm.currentReportedWorkers ?? usage.currentReportedWorkers ?? reported;
  const total = swarm.totalWorkers ?? usage.totalWorkers ?? workers.length;
  const pending = (swarm.usageStatus ?? usage.usageStatus ?? state.data?.usageStatus) === "pending" ||
    (!reported && total > 0);
  const incomplete = workers.some(w => w.usage && w.usageComplete === false);
  const tokens = pending ? "— / — 待上报" : `${fmtNum(usage.input_tokens ?? tokIn)} / ${fmtNum(usage.output_tokens ?? tokOut)}${reported < total ? ` (${esc(reported)}/${esc(total)})` : ""}${incomplete ? " 部分上报" : ""}`;
  const cumulative = swarm.cumulativeUsage ?? usage.cumulativeUsage ?? state.data?.cumulativeUsage ??
    workers.reduce((sum, w) => w.cumulativeUsage ? {
      input_tokens: (sum?.input_tokens ?? 0) + (w.cumulativeUsage.input_tokens ?? 0),
      output_tokens: (sum?.output_tokens ?? 0) + (w.cumulativeUsage.output_tokens ?? 0),
    } : sum, null);
  return `
    <div class="kpi-bar">
      <span class="kpi-item">运行 <span class="kpi-num info">${running}</span></span>
      ${cancelling ? `<span class="kpi-item">停止中 <span class="kpi-num warn">${cancelling}</span></span>` : ""}
      <span class="kpi-item">待命 <span class="kpi-num success">${waiting}</span></span>
      ${failed ? `<span class="kpi-item">失败 <span class="kpi-num danger">${failed}</span></span>` : ""}
      ${killed ? `<span class="kpi-item">已停 <span class="kpi-num">${killed}</span></span>` : ""}
      <span class="kpi-item">产物 <span class="kpi-num">${swarm.artifacts?.length || 0}</span></span>
      ${swarm.pipelines?.length ? `<span class="kpi-item">DAG <span class="kpi-num">${swarm.pipelines.length}</span></span>` : ""}
      <span class="kpi-item">Token <span class="kpi-num">${tokens}</span></span>
      ${cumulative ? `<span class="kpi-item">累计 Token <span class="kpi-num">${fmtNum(cumulative.input_tokens)} / ${fmtNum(cumulative.output_tokens)}</span></span>` : ""}
      <span class="spacer"></span>
      <span class="cwd-chip" title="${esc(swarm.meta.cwd)}">${esc(swarm.meta.cwd)}</span>
      ${state.lastUpdatedText ? `<span class="muted">${esc(state.lastUpdatedText)}</span>` : ""}
    </div>
  `;
}

function renderWorktreeAlert(overview) {
  if (!(overview?.overlapPathCount > 0 || overview?.unmergedPathCount > 0)) {
    return overview?.incomplete === true
      ? `<div class="worktree-alert">部分工作区快照不完整，无法排除路径重叠。</div>`
      : "";
  }
  const row = (kind, path, names) => `<div class="worktree-path"><strong>${kind}</strong> <code>${esc(path)}</code>
    <div class="signals">${names.filter(Boolean).map(name => `<button type="button" class="btn btn-xs" data-open-worker="${esc(name)}">@${esc(name)}</button>`).join("")}</div></div>`;
  return `<section class="worktree-alert ${overview.unmergedPathCount > 0 ? "conflict" : ""}">
    <strong>⚠ Worktree · 重叠 ${esc(overview.overlapPathCount ?? 0)} · 未合并 ${esc(overview.unmergedPathCount ?? 0)}</strong>
    ${overview.incomplete ? `<div>快照不完整，仅显示已知风险</div>` : ""}
    <div class="risk-list">
      ${(overview.unmerged || []).map(f => row("Git 冲突", f.path, [f.worker])).join("")}
      ${(overview.overlaps || []).map(f => row("路径重叠", f.path, f.workers || [])).join("")}
    </div>
  </section>`;
}

function renderRoster(swarm) {
  const workers = swarm.workers || [];
  const { rows, controls } = workerList(workers, state.rosterFilter);
  const navCards = `<nav class="roster-nav" aria-label="蜂群视图">${[
    ["board", "消息板", truncatedCount(swarm.board?.length, swarm.totalBoardPosts, swarm.boardTruncated) || swarm.board?.length], ["artifacts", "产物", swarm.artifacts?.length], ["pipelines", "DAG", swarm.pipelines?.length],
  ].map(([mode, label, count]) => `<button class="btn btn-xs ${state.viewMode === mode ? "btn-primary" : ""}" type="button" data-view-mode="${mode}">${label} ${count || 0}</button>`).join("")}</nav>`;
  const workerCards = rows
    .map((w) => {
      const sel = state.viewMode === "worker" && state.selectedWorker === w.name ? "selected" : "";
      const dur = fmtDuration(w.startedAt, w.finishedAt);
      const age = fmtAge(w.lastProgressAt || w.lastEventAt);
      const tok = w.usage ? `${fmtNum(w.usage.input_tokens || 0)}/${fmtNum(w.usage.output_tokens || 0)}` : "";
      const status = workerStatus(w);
      const running = isRunningStatus(status);
      const preview = running
        ? w.latestCommentary || w.latestActivity || "等待输出…"
        : w.latestActivity || w.error || "无摘要";

      return `
        <div class="worker-card ${sel}" data-worker="${esc(w.name)}">
          <div class="wc-top">
            <span class="status-dot st-${esc(status)}"></span>
            <button type="button" class="wc-name" title="@${esc(w.name)}">@${esc(w.name)}</button>
            ${statusBadge(status)}
            ${w.mode === "review" ? `<span class="badge b-warn">review</span>` : ""}
            ${w.pure ? `<span class="badge b-pure" title="纯净零记忆模式 (--ephemeral --ignore-user-config --ignore-rules --disable hooks/memories/plugins)">纯净</span>` : ""}
            ${w.worktree ? `<span class="badge b-neutral">${w.autoWorktree ? "auto-worktree" : "worktree"}</span>` : ""}
            <span class="spacer"></span>
            ${
              running && state.canCallServer
                ? `<button class="btn btn-xs" type="button" data-pause-worker="${esc(w.name)}">暂停</button>
                   <button class="btn btn-xs btn-danger" type="button" data-kill-worker="${esc(w.name)}" title="停止该 worker">停止</button>`
                : ""
            }
          </div>
          <div class="signals">${workerSignals(w)}</div>
          <div class="wc-meta">
            <span>T${esc(w.turnCount || 1)}</span>
            <span>${esc(dur)}</span>
            ${age ? `<span>${esc(age)}</span>` : ""}
            ${w.commandCount ? `<span>${esc(w.commandCount)} cmd</span>` : ""}
            ${w.gitSummary?.counts?.totalFiles ? `<span>${esc(w.gitSummary.counts.totalFiles)} Δfile</span>` : ""}
            ${w.reportBytes ? `<span>${esc(fmtBytes(w.reportBytes))}</span>` : ""}
            ${tok ? `<span>tok ${esc(tok)}</span>` : ""}
          </div>
          ${running && !w.retrying && w.activeCommand ? `<div class="wc-cmd-pill" title="${esc(w.activeCommand)}">▸ $ ${esc(w.activeCommand)}</div>` : ""}
          ${w.retrying ? "" : `<div class="wc-activity">${esc(preview)}</div>`}
        </div>
      `;
    })
    .join("");

  return `
    <div class="roster-pane">
      ${navCards}
      <div class="pane-head" title="${esc(swarm.meta.goal)}">${controls}</div>
      <div class="roster-list" id="roster-list">
        ${renderWorktreeAlert(swarm.worktreeOverview)}
        ${workerCards || `<div class="empty-sub">${workers.length ? "暂无需关注的 worker" : "当前蜂群还没有派出 worker"}</div>`}
      </div>
    </div>
  `;
}

function renderBoardDetail(swarm) {
  const posts = [...(swarm.board || [])].reverse();
  const rows = posts.length
    ? posts
        .map((p) => {
          const kindCls =
            p.kind === "error"
              ? "b-failed"
              : p.kind === "report" || p.kind === "artifact"
                ? "b-waiting"
                : p.kind === "brief"
                  ? "b-running"
                  : "b-neutral";
          const artBtn = p.handoff?.artifactId
            ? `<button class="btn btn-xs" type="button" data-open-artifact="${esc(p.handoff.artifactId)}">查看完整无损报告 (${esc(fmtBytes(p.handoff.bytes || 0))})</button>`
            : "";
          return `
            <div class="post">
              <div class="post-head">
                <strong>#${esc(p.seq)}</strong>
                <span><strong>@${esc(p.from)}</strong> → <strong>@${esc(p.to)}</strong></span>
                <span class="badge ${kindCls}">${esc(p.kind)}</span>
                <span class="spacer"></span>
                <span class="muted">${esc(fmtTime(p.ts))}</span>
              </div>
              <div class="post-body">${esc(p.body)}</div>
              ${artBtn}
            </div>
          `;
        })
        .join("")
    : `<div class="empty"><div class="empty-sub">消息板暂无内容</div></div>`;

  return `
    <div class="detail-pane">
      <div class="detail-head">
        <strong>共享消息板 ${truncatedCount(posts.length, swarm.totalBoardPosts, swarm.boardTruncated)}</strong>
        <span class="badge b-neutral">${esc(swarm.meta.swarmId)}</span>
        ${swarm.meta.goal ? `<span class="muted">${esc(swarm.meta.goal)}</span>` : ""}
      </div>
      <div class="detail-body" id="detail-body">
        <div class="board-list">${rows}</div>
      </div>
    </div>
  `;
}

const renderedArtifacts = new WeakMap();
function renderArtifactsDetail(swarm) {
  const items = swarm.artifacts || [];
  const listHtml = items.length
    ? `<div class="chips artifact-list">${items
        .map(
          (a) =>
            `<button class="btn btn-xs ${state.selectedArtifactId === a.artifactId ? "btn-primary" : ""}" type="button" data-open-artifact="${esc(a.artifactId)}">${esc(a.artifactId)} (${esc(fmtBytes(a.bytes))})</button>`
        )
        .join("")}</div>`
    : state.selectedArtifactId ? "" : `<div class="empty-sub">暂无已发布的报告或产物</div>`;

  let viewerHtml = "";
  if (state.loadingArtifact && !state.artifactPages) {
    viewerHtml = `<div class="muted">正在读取无损产物…</div>`;
  } else if (state.artifactPages && state.artifactPages.swarmId === swarm.meta.swarmId) {
    const p = state.artifactPages;
    if (!state.showRawOutput && !renderedArtifacts.has(p)) renderedArtifacts.set(p, renderMarkdown(p.content));
    viewerHtml = `
      <div class="section-row">
        <span class="section-title">${esc(p.artifact?.title || p.artifactId)} · ${esc(fmtBytes(p.totalBytes))} · sha256=${esc((p.sha256 || "").slice(0, 12))}</span>
        <button class="btn btn-xs" id="btn-toggle-md" type="button">${state.showRawOutput ? "渲染 Markdown" : "查看原文"}</button>
      </div>
      ${state.showRawOutput ? `<pre class="code-box">${esc(p.content)}</pre>` : `<div class="md-box">${renderedArtifacts.get(p)}</div>`}
      ${
        !p.eof
          ? `<div class="load-more"><button class="btn btn-primary btn-xs" id="btn-load-more-art" type="button" ${state.loadingArtifact ? "disabled" : ""}>${state.loadingArtifact ? "加载中…" : `加载下一页 (已读 ${fmtBytes(p.nextOffsetBytes)} / ${fmtBytes(p.totalBytes)})`}</button></div>`
          : ""
      }
    `;
  } else if (items.length > 0) {
    viewerHtml = `<div class="muted">点击上方任意产物按钮，按 UTF-8 无损分页查看全文。</div>`;
  }

  return `
    <div class="detail-pane">
      <div class="detail-head">
        <strong>无损产物黑板</strong>
        <span class="badge b-waiting">${items.length} 份</span>
        <span class="muted">不可变内容寻址 · SHA-256 校验 · 零截断交接</span>
      </div>
      <div class="detail-body" id="detail-body">
        ${listHtml}
        ${viewerHtml}
      </div>
    </div>
  `;
}

// Longest dependency path, preserving the supplied order within each stage.
function groupDagStages(nodes) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  if (byId.size !== nodes.length) throw new Error("节点 ID 重复");
  const levels = new Map();
  const visiting = new Set();
  function level(id) {
    if (levels.has(id)) return levels.get(id);
    if (!id || !byId.has(id) || visiting.has(id)) throw new Error("依赖缺失或成环");
    visiting.add(id);
    const deps = byId.get(id).dependsOn ?? [];
    if (!Array.isArray(deps)) throw new Error("依赖格式错误");
    const index = deps.reduce((max, dep) => Math.max(max, level(dep) + 1), 0);
    visiting.delete(id);
    levels.set(id, index);
    return index;
  }
  const stages = [];
  for (const n of nodes) (stages[level(n.id)] ??= []).push(n);
  return stages;
}

function artifactButton(id, label) {
  return id ? `<button type="button" class="btn btn-xs" data-open-artifact="${esc(id)}">${esc(label)}</button>` : "";
}

function renderDagNode(n, swarm) {
  const turn = n.completedTurn ?? n.turn ?? n.candidateTurn;
  const name = n.workerName;
  const bound = name && Number.isInteger(turn) && turn > 0;
  const worker = swarm.workers?.find(w => w.name === name);
  const deps = Array.isArray(n.dependsOn) ? n.dependsOn : [];
  const verify = n.lastVerify;
  // Older pipelines have no explicit report pointer. Resolve only the bound
  // worker/turn, even after a manual follow-up has replaced the latest report.
  const expected = `report-${name}-t${turn}`;
  let report = n.reportArtifactId || (bound && worker?.turnCount === turn && worker.reportArtifactId);
  if (report && /^report-.*-t\d+$/.test(report) && report !== expected) report = null;
  if (bound && !report && (n.state === "succeeded" || n.state === "awaiting_review" || swarm.artifacts?.some(a => a.artifactId === expected))) report = expected;
  return `<article class="dag-node">
    <div class="wc-top"><strong>${esc(n.id)}</strong><span class="badge ${badgeClassForState(n.state)}">${esc(statusLabel(n.state))}</span></div>
    <div class="muted">@${esc(name || n.id)}${bound ? ` · T${turn}` : ""}${n.preset ? ` · ${esc(n.preset)}` : ""}</div>
    ${deps.length ? `<div class="dag-deps">依赖 ${esc(deps.join(", "))}${n.inheritReports === false ? " · 不继承报告" : ""}</div>` : ""}
    ${n.reviewOf ? `<div>评审 ${esc(n.reviewOf)}</div>` : ""}
    ${n.queueReason ? `<div class="warn">排队 · ${esc(n.queueReason)}</div>` : ""}
    <div class="signals">${gateBadges(n)}</div>
    ${n.errorCode || n.error ? `<div class="danger">${esc(n.errorCode)} ${esc(n.error)}</div>` : ""}
    <div class="signals dag-links">
      ${bound && worker ? `<button type="button" class="btn btn-xs" data-open-worker="${esc(name)}" data-turn="${turn}">查看执行</button>
        <button type="button" class="btn btn-xs" data-open-error="${esc(name)}" data-turn="${turn}">查看报错</button>` : ""}
      ${artifactButton(report, "查看报告")}
      ${artifactButton(n.lastCriticArtifactId, "评审意见")}
      ${artifactButton(verify?.stdoutArtifactId, `验证输出 T${verify?.turn ?? turn}`)}
      ${artifactButton(verify?.stderrArtifactId, `验证报错 T${verify?.turn ?? turn}`)}
    </div>
  </article>`;
}

function renderPipelinesDetail(swarm) {
  const pipes = swarm.pipelines || [];
  const body = pipes.map(p => {
    const nodes = Array.isArray(p.nodes) ? p.nodes.filter(Boolean) : [];
    let stages, warning = "";
    try {
      stages = groupDagStages(nodes);
    } catch {
      stages = [nodes];
      warning = "依赖图异常，按原始顺序显示节点";
    }
    return `<section class="dag-card">
      <div class="wc-top"><strong>${esc(p.name)}</strong>
        <span class="badge ${badgeClassForState(p.status)}">${esc(statusLabel(p.status))}</span>
        <span class="chip">${esc(p.pipelineId)}</span>
        <span class="muted">完成 ${nodes.filter(n => n.state === "succeeded").length}/${nodes.length} · ${esc(fmtTime(p.updatedAt))}</span>
      </div>
      ${warning ? `<div class="warn">⚠ ${warning}</div>` : ""}
      ${stages.map((stage, index) => `<section class="dag-stage">
        ${warning ? "" : `<h3 class="section-title">阶段 ${index + 1} · ${stage.length} 个节点</h3>`}
        <div class="${warning ? "dag-linear" : "dag-grid"}">${stage.map(n => renderDagNode(n, swarm)).join("")}</div>
      </section>`).join("")}
    </section>`;
  }).join("");
  return `<div class="detail-pane">
    <div class="detail-head"><strong>DAG 依赖流水线</strong><span class="badge b-neutral">${pipes.length} 条</span></div>
    <div class="detail-body" id="detail-body">${body || `<div class="empty-sub">当前蜂群暂无 DAG 流水线</div>`}</div>
  </div>`;
}

function renderWorkerDetail(swarm) {
  const w = (swarm.workers || []).find((x) => x.name === state.selectedWorker);
  if (!w) {
    return `<div class="detail-pane"><div class="empty"><div class="empty-sub">请在左侧选择一个 Codex worker 查看进度与产出</div></div></div>`;
  }

  const turnCount = w.turnCount || 1;
  const activeTurn = state.selectedTurn ?? turnCount;
  const historical = activeTurn < turnCount;
  const detail = matchesDetail(state.workerDetail, swarm.meta.swarmId, w.name, activeTurn) ? state.workerDetail : null;
  const status = workerStatus(w);
  const stopping = activeTurn === turnCount && status === "cancelling";
  const running = activeTurn === turnCount && isRunningStatus(status);
  const gate = gateInfo(w);
  const resumeBlocked = !historical && !stopping && w.canResume === false;
  const pureEphemeral = Boolean(w.pure || w.resumeBlockedReason === "PURE_EPHEMERAL");
  const protectedTurn = resumeBlocked && !pureEphemeral && (w.resumeBlockedReason === "PIPELINE_OWNED" ||
    gate.phase === "awaiting_review" || gate.phase === "verifying" || gate.verify === "running" ||
    gate.revising || (running && gate.reviewOf));
  const live = running && !w.retrying && w.verifyStatus !== "running";
  const verify = detail?.verify?.turn === activeTurn ? detail.verify : null;

  const turnOpts = Array.from({ length: turnCount }, (_, i) => i + 1)
    .map((t) => `<option value="${t}" ${t === activeTurn ? "selected" : ""}>Turn ${t}</option>`)
    .join("");

  let bodyHtml = "";
  if (!detail && state.loadingDetail) {
    bodyHtml = `<div class="empty"><div class="empty-sub">正在加载 @${esc(w.name)} 详情…</div></div>`;
  } else if (state.activeTab === "output") {
    const parsed = detail?.parsed;
    const activeCmds = parsed?.activeCommands || [];
    const liveBanner = live
      ? `<div class="section-row"><span class="section-title">实时状态</span><span class="muted">最近活动 ${esc(fmtAge(w.lastEventAt))}</span></div>
         <div class="timeline">
           ${activeCmds
             .map(
               (c) => `<div class="tl-item tl-live"><span class="tl-tag tl-command">运行中</span><div class="tl-content"><div class="tl-label">$ ${esc(c.command)}</div></div></div>`
             )
             .join("")}
           ${
             parsed?.latestCommentary
               ? `<div class="tl-item"><span class="tl-tag tl-commentary">进展</span><div class="tl-content"><div class="tl-detail">${esc(parsed.latestCommentary)}</div></div></div>`
               : activeCmds.length === 0
                 ? `<div class="tl-item"><span class="tl-tag tl-system">运行中</span><div class="tl-detail">${esc(w.latestActivity || "Codex 正在思考…")}</div></div>`
                 : ""
           }
         </div>`
      : "";

    const git = detail?.git;
    const gitHtml =
      git && git.isGit
        ? `<div class="git-card">
             <div class="wc-top">
               <strong>Git 工作区快照</strong>
               <span class="badge b-neutral">${esc(git.provider || "shared")}</span>
               ${git.branch ? `<span class="badge b-warn">${esc(git.branch)}</span>` : ""}
               ${git.counts ? `<span class="muted">+${esc(git.counts.insertions || 0)} / -${esc(git.counts.deletions || 0)} · ${esc(git.counts.totalFiles || 0)} files</span>` : ""}
             </div>
             <div class="git-path muted">${esc(git.actualCwd)}</div>
             ${
               git.files?.length
                 ? `<div class="chips">${git.files
                     .slice(0, 20)
                     .map((f) => `<span class="chip">${esc(f.status)} ${esc(f.path)}</span>`)
                     .join("")}</div>`
                 : `<div class="muted">${git.statusKnown === false ? "无法确定工作区状态" : "快照未列出文件变更"}</div>`
             }
             ${git.filesTruncated || git.files?.length > 20 ? `<div class="muted">仅显示前 ${Math.min(20, git.files?.length || 0)} 个文件</div>` : ""}
           </div>`
        : "";

    const inputs = detail?.handoff?.inputs ?? (historical ? [] : detail?.worker?.attachments || []);
    const inputsHtml = inputs.length
      ? `<div class="section-row"><span class="section-title">本轮无损输入产物 (${inputs.length})</span></div>
         <div class="chips">${inputs
           .map((a) => `<span class="chip">${esc(a.artifactId)} (${esc(fmtBytes(a.bytes || 0))})</span>`)
           .join("")}</div>`
      : "";

    const rawText = detail?.last || (historical ? "(本轮无输出)" : running || stopping ? "" : w.latestActivity || w.error || "(无输出)");
    const artId = detail?.handoff?.artifactId ?? (historical ? null : w.reportArtifactId);
    const outputSection = rawText
      ? `<div class="section-row">
           <span class="section-title">最终产出 (Turn ${activeTurn}${detail?.lastTotalBytes ? ` · ${fmtBytes(detail.lastTotalBytes)}` : ""})${detail?.lastTruncated ? " · 已截断" : ""}</span>
           <div class="signals">
             ${detail?.lastTruncated && artId ? `<button class="btn btn-xs btn-primary" type="button" data-open-artifact="${esc(artId)}">分页读全文</button>` : ""}
             <button class="btn btn-xs" id="btn-toggle-md" type="button">${state.showRawOutput ? "渲染 Markdown" : "查看原文"}</button>
           </div>
         </div>
         ${state.showRawOutput ? `<pre class="code-box">${esc(rawText)}</pre>` : `<div class="md-box">${renderMarkdown(rawText)}</div>`}`
      : "";

    const recentCmds = (parsed?.commands || []).slice(-6).reverse();
    const cmdsHtml = recentCmds.length
      ? `<div class="section-row"><span class="section-title">最近执行命令 (${esc(parsed.totalCommandCount || recentCmds.length)})</span></div>
         <div class="timeline">${recentCmds
           .map(
             (c) => `
           <div class="tl-item">
             <span class="tl-tag ${c.exitCode && c.exitCode !== 0 ? "tl-error" : "tl-command"}">${c.exitCode != null ? `exit ${esc(c.exitCode)}` : esc(c.status)}</span>
             <div class="tl-content">
               <div class="tl-label">$ ${esc(c.command)}</div>
               ${c.outputPreview ? `<details class="cmd-out"><summary>查看输出预览</summary><pre>${esc(c.outputPreview)}</pre></details>` : ""}
             </div>
           </div>`
           )
           .join("")}</div>`
      : "";

    const verification = verify ? `<div class="git-card">
      <div class="signals"><strong>本轮验证</strong>${gateBadges({ verifyStatus: verify.status })}
        ${artifactButton(verify.stdoutArtifactId, "验证输出")}${artifactButton(verify.stderrArtifactId, "验证报错")}
      </div>${verify.errorPreview ? `<div class="error-note">${esc(verify.errorPreview)}</div>` : ""}
    </div>` : "";
    bodyHtml = `${liveBanner}${verification}${gitHtml}${inputsHtml}${outputSection}${cmdsHtml}`;
  } else if (state.activeTab === "timeline") {
    const parsed = detail?.parsed;
    const tl = parsed?.timeline || [];
    const activeCmds = live ? parsed?.activeCommands || [] : [];
    const headerRow = `<div class="section-row">
      <span class="section-title">执行时间线 (${esc(parsed?.eventCount ?? (historical ? 0 : w.eventCount ?? 0))} 条原始事件)</span>
      <button class="btn btn-xs" id="btn-toggle-raw" type="button">${state.showRawEvents ? "结构化视图" : "原始 JSONL"}</button>
    </div>`;

    if (state.showRawEvents) {
      bodyHtml = `${headerRow}<pre class="code-box">${esc(detail?.eventsRaw || "(暂无事件日志)")}</pre>`;
    } else if (tl.length === 0 && activeCmds.length === 0) {
      bodyHtml = `${headerRow}<div class="muted">暂无解析到的事件</div>`;
    } else {
      const liveItems = activeCmds
        .map(
          (c) => `<div class="tl-item tl-live">
            <span class="tl-tag tl-command">运行中</span>
            <div class="tl-content"><div class="tl-label">$ ${esc(c.command)}</div></div>
          </div>`
        )
        .join("");
      const histItems = [...tl]
        .reverse()
        .map(
          (item) => `<div class="tl-item">
            <span class="tl-tag tl-${esc(item.kind)}">${esc(item.kind)}</span>
            <div class="tl-content">
              <div class="tl-label">${esc(item.label)}</div>
              ${item.detail ? `<div class="tl-detail">${esc(item.detail)}</div>` : ""}
              ${item.output ? `<details class="cmd-out"><summary>命令输出</summary><pre>${esc(item.output)}</pre></details>` : ""}
            </div>
          </div>`
        )
        .join("");
      bodyHtml = `${headerRow}<div class="timeline">${liveItems}${histItems}</div>`;
    }
  } else if (state.activeTab === "prompt") {
    bodyHtml = `<div class="section-row"><span class="section-title">发给 Codex 的 Prompt (Turn ${activeTurn})</span></div><pre class="code-box">${esc(detail?.prompt || "(空)")}</pre>`;
  } else if (state.activeTab === "stderr") {
    bodyHtml = `<div class="section-row"><span class="section-title">Stderr 日志 (Turn ${activeTurn})</span></div><pre class="code-box">${esc(detail?.stderr || "(无 stderr 输出)")}</pre>`;
  }

  const stderrLen = detail?.stderr?.trim()?.length || 0;

  return `
    <div class="detail-pane">
      <div class="detail-head">
        <strong>@${esc(w.name)}</strong>
        ${historical ? `<span class="badge b-neutral">历史 T${activeTurn} ${esc(detail?.handoff?.outcome ? statusLabel(detail.handoff.outcome) : "")}</span>` : `
        ${statusBadge(status)}
        <span class="badge b-neutral">${esc(w.sandbox || "read-only")}</span>
        ${w.pure ? `<span class="badge b-pure" title="纯净零记忆模式 (--ephemeral --ignore-user-config --ignore-rules --disable hooks/memories/plugins)">纯净</span>` : ""}
        ${w.workspace?.branch ? `<span class="badge b-warn">${esc(w.workspace.branch)}</span>` : ""}
        ${w.threadId ? `<span class="chip" title="Codex Thread ID">${esc(w.threadId.slice(0, 10))}</span>` : ""}
        ${workerSignals(w)}`}
        <span class="spacer"></span>
        ${turnCount > 1 ? `<select class="swarm-select" id="turn-select">${turnOpts}</select>` : ""}
        ${
          running && state.canCallServer
            ? `<button class="btn btn-xs" id="btn-pause-selected" type="button" ${state.busyAction ? "disabled" : ""}>暂停</button>
               <button class="btn btn-xs btn-danger" id="btn-kill-selected" type="button" ${state.busyAction ? "disabled" : ""}>停止</button>`
            : ""
        }
      </div>
      ${protectedTurn ? `<div class="gate-notice" role="status">此 worker 处于活动质量门禁或评审保护中，暂时无法发送追问。</div>` : ""}
      ${!historical && !stopping && pureEphemeral && !running ? `<div class="gate-notice" role="status">此 worker 运行在纯净零记忆模式（--ephemeral），会话不落盘，不支持 resume 追问。</div>` : ""}
      ${resumeBlocked && !protectedTurn && !pureEphemeral && status === "waiting" ? `<div class="gate-notice" role="status">此 worker 暂时无法续跑，请检查质量门禁、评审状态和工作区。</div>` : ""}
      ${stopping ? `<div class="gate-notice" role="status">已请求停止，等待确认进程退出。</div>` : ""}
      <div class="tab-row">
        <button class="tab ${state.activeTab === "output" ? "active" : ""}" type="button" data-tab="output">产出与进展</button>
        <button class="tab ${state.activeTab === "timeline" ? "active" : ""}" type="button" data-tab="timeline">执行时间线</button>
        <button class="tab ${state.activeTab === "prompt" ? "active" : ""}" type="button" data-tab="prompt">Prompt</button>
        <button class="tab ${state.activeTab === "stderr" ? "active" : ""}" type="button" data-tab="stderr">Stderr${stderrLen ? " •" : ""}</button>
      </div>
      <div class="detail-body" id="detail-body">${state.detailError ? `<div class="error-note">${esc(state.detailError)}</div>` : ""}${bodyHtml}</div>
    </div>
  `;
}

function syncComposerModelSelect(w) {
  const sel = document.getElementById("composer-model");
  if (!sel) return;
  const models = state.data?.availableModels?.models || [];
  const curModel = w?.model || "";
  const sig = `${curModel}|${models.map((m) => m.slug).join(",")}`;
  if (sig === state.composerModelSig) return;
  state.composerModelSig = sig;

  const prevVal = state.modelOverrides.get(state.composerKey);
  const groups = models.filter((m) => m.isGroup);
  const direct = models.filter((m) => !m.isGroup);
  const parts = [
    `<option value="">${esc(curModel ? `保持当前 (${curModel})` : "保持当前模型")}</option>`,
  ];
  if (groups.length > 0) {
    parts.push(
      `<optgroup label="Routing Groups">${groups
        .map((m) => `<option value="${esc(m.slug)}">${esc(m.slug)} — ${esc(m.displayName)}</option>`)
        .join("")}</optgroup>`
    );
  }
  if (direct.length > 0) {
    parts.push(
      `<optgroup label="Direct Models">${direct
        .map((m) => `<option value="${esc(m.slug)}">${esc(m.slug)}</option>`)
        .join("")}</optgroup>`
    );
  }
  sel.innerHTML = parts.join("");
  if (prevVal && models.some((m) => m.slug === prevVal)) {
    sel.value = prevVal;
  } else {
    sel.value = "";
    state.modelOverrides.delete(state.composerKey);
  }
}

function composerKey() {
  if (!state.confirmedSwarmId || state.topView !== "swarm") return null;
  const workerName = state.viewMode === "worker" ? state.selectedWorker : null;
  return `${state.confirmedSwarmId}::${state.viewMode}::${workerName || "board"}`;
}

function updateComposer() {
  const bar = document.getElementById("composer-bar");
  const sel = document.getElementById("composer-model");
  const inp = document.getElementById("composer-input");
  const btn = document.getElementById("composer-btn");
  if (!bar || !inp || !btn) return;

  const key = composerKey();
  if (key !== state.composerKey) {
    if (state.composerKey) {
      if (inp.value) state.drafts.set(state.composerKey, inp.value);
      else state.drafts.delete(state.composerKey);
    }
    // Keep a prefilled first draft. Every departure, including Fleet, clears
    // the mounted input before another target can use it.
    if (state.composerKey || state.drafts.has(key)) inp.value = state.drafts.get(key) ?? "";
    state.composerKey = key;
    state.composerModelSig = "";
    if (sel) sel.value = "";
  }
  const swarm = state.data?.currentSwarm;
  if (!swarm || !actionSwarmId() || !state.canCallServer || state.topView !== "swarm") {
    bar.classList.add("hidden");
    return;
  }

  if (state.viewMode === "board") {
    bar.classList.remove("hidden");
    sel?.classList.add("hidden");
    inp.placeholder = "向共享消息板广播一条协调备注…";
    btn.textContent = "发布";
    inp.disabled = state.busyAction;
    btn.disabled = state.busyAction;
    return;
  }

  if (state.viewMode === "worker") {
    const w = (swarm.workers || []).find((x) => x.name === state.selectedWorker);
    if (canResumeWorker(w)) {
      bar.classList.remove("hidden");
      if (sel) {
        const hasModels = (state.data?.availableModels?.models || []).length > 0;
        if (hasModels) {
          sel.classList.remove("hidden");
          syncComposerModelSelect(w);
          sel.disabled = state.busyAction;
        } else {
          sel.classList.add("hidden");
        }
      }
      inp.placeholder = `向 @${w.name} 发送追问或修改意见（codex exec resume）…`;
      btn.textContent = "继续执行";
      inp.disabled = state.busyAction;
      btn.disabled = state.busyAction;
      return;
    }
  }
  inp.disabled = true;
  btn.disabled = true;
  bar.classList.add("hidden");
}

// Keep unchanged panes mounted (especially static turns, DAG and large reports).
const lastHtml = new WeakMap();
function updatePane(el, html) {
  if (lastHtml.get(el) === html) return;
  el.innerHTML = html;
  lastHtml.set(el, html);
}

let previousSwarm = null;
let previousDetail = null;
let countdownTimer;
function updateCountdowns() {
  clearTimeout(countdownTimer);
  if (document.hidden) return;
  let active = false;
  for (const el of document.querySelectorAll("[data-retry-at]")) {
    const deadline = Number(el.dataset.retryAt);
    el.textContent = retryDelay(deadline);
    if (deadline > Date.now()) active = true;
  }
  if (active) countdownTimer = setTimeout(updateCountdowns, 1000);
}

function render() {
  const topSlot = document.getElementById("topbar-slot");
  const kpiSlot = document.getElementById("kpi-slot");
  const contentSlot = document.getElementById("content-slot");
  if (!topSlot || !kpiSlot || !contentSlot) return;
  const oldFleet = document.getElementById("fleet-list");
  if (oldFleet) state.fleetScroll = oldFleet.scrollTop;
  const data = state.data;
  const swarm = data?.currentSwarm;
  const fleet = state.topView === "fleet";
  const stale = state.error ? `<div class="error-note" role="status">同步失败 · ${esc(state.error)}</div>` : "";
  syncSwarmSelect(data);
  if (!(state.editingCap && document.activeElement?.id === "cap-input")) {
    updatePane(topSlot, data ? renderTopbar(data) + stale : "");
  }
  updatePane(kpiSlot, !fleet && swarm ? renderKpiBar(swarm) : "");
  if (!data) {
    updatePane(contentSlot, `<div class="empty">
      <div class="empty-title">${state.error ? "连接或加载失败" : state.connecting ? "正在连接 Codex Swarm…" : "正在加载…"}</div>
      <div class="empty-sub">${esc(state.error || "正在同步本地 Codex 蜂群状态。")}</div>
      <button class="btn btn-primary" id="btn-retry" type="button" ${state.connecting ? "disabled" : ""}>${state.connecting ? "连接中…" : "重试连接"}</button>
    </div>`);
  } else if (fleet) {
    updatePane(contentSlot, renderFleetView(data));
    const list = document.getElementById("fleet-list");
    if (list) list.scrollTop = state.fleetScroll;
  } else if (!swarm) {
    const missing = data.selectionError === "SWARM_NOT_FOUND";
    const unbound = data.selectionSource === "context_unbound";
    updatePane(contentSlot, `<div class="empty">
      <div class="empty-title">${missing ? "蜂群不存在" : unbound ? "未绑定" : "还没有 Codex Swarm 记录"}</div>
      <div class="empty-sub">${unbound ? "当前对话尚未创建蜂群，可从下拉框查看其他蜂群或切换到全局舰队" : "派出 worker 后，这里会显示实时进展、报告和执行时间线。"}</div>
      <button class="btn btn-primary" id="btn-empty-refresh" type="button">立即刷新</button>
    </div>`);
  } else {
    const sameSwarm = previousSwarm === swarm.meta.swarmId;
    const detailKey = JSON.stringify([swarm.meta.swarmId, state.viewMode, state.selectedWorker, state.selectedTurn, state.activeTab, state.selectedArtifactId]);
    const rosterY = sameSwarm && document.getElementById("roster-list")?.scrollTop;
    const detailY = detailKey === previousDetail && document.getElementById("detail-body")?.scrollTop;
    previousSwarm = swarm.meta.swarmId;
    previousDetail = detailKey;
    updatePane(contentSlot, `<div class="main"><div id="roster-slot"></div><div id="detail-slot"></div></div>`);
    updatePane(document.getElementById("roster-slot"), renderRoster(swarm));
    const detailHtml = state.viewMode === "board" ? renderBoardDetail(swarm)
      : state.viewMode === "artifacts" ? renderArtifactsDetail(swarm)
      : state.viewMode === "pipelines" ? renderPipelinesDetail(swarm) : renderWorkerDetail(swarm);
    updatePane(document.getElementById("detail-slot"), detailHtml);
    const roster = document.getElementById("roster-list");
    const detail = document.getElementById("detail-body");
    if (roster) roster.scrollTop = rosterY || 0;
    if (detail) detail.scrollTop = detailY || 0;
  }
  updateCountdowns();
  updateComposer();
}

function openWorker(name, turn = null, tab = "output") {
  const w = state.data?.currentSwarm?.workers?.find(w => w.name === name);
  if (!w || (turn != null && (!Number.isInteger(turn) || turn < 1 || turn > w.turnCount))) {
    showToast("目标 worker 或轮次暂不可用");
    return;
  }
  selectWorker(name, turn, tab);
  if (state.connected && state.canCallServer) void loadWorkerDetail();
  else render();
}

// Attach once. Polls can replace individual panes without duplicating actions.
const shell = document.getElementById("app-shell");
shell.addEventListener("change", e => {
  if (e.target.id === "tier-select") {
    void changeQuotaTier(e.target.value);
  } else if (e.target.id === "cap-input") {
    void changeConcurrencyCap(e.target.value);
  } else if (e.target.id === "swarm-select") {
    requestPin(e.target.value, { dropdown: true });
  } else if (e.target.id === "turn-select") {
    openWorker(state.selectedWorker, Number(e.target.value), state.activeTab);
  }
});

shell.addEventListener("focusin", e => {
  if (e.target.id === "cap-input") {
    state.editingCap = true;
    state.capDraft = e.target.value;
  }
});

shell.addEventListener("input", e => {
  if (e.target.id === "cap-input") {
    state.editingCap = true;
    state.capDraft = e.target.value;
  }
});

shell.addEventListener("focusout", e => {
  if (e.target.id === "cap-input" && state.editingCap) {
    state.editingCap = false;
    state.capDraft = null;
    render();
  }
});

shell.addEventListener("keydown", e => {
  if (e.target.id !== "cap-input") return;
  if (e.key === "Enter") {
    e.preventDefault();
    void changeConcurrencyCap(e.target.value);
  } else if (e.key === "Escape") {
    state.editingCap = false;
    state.capDraft = null;
    e.target.blur?.();
    render();
  }
});

shell.addEventListener("click", e => {
  const el = e.target.closest("button, [data-worker]");
  if (!el || el.disabled) return;
  const d = el.dataset;
  switch (el.id) {
    case "btn-cap-dec": {
      const cur = state.data?.maxConcurrent ?? 24;
      return void changeConcurrencyCap(Math.max(1, cur - 1));
    }
    case "btn-cap-inc": {
      const cur = state.data?.maxConcurrent ?? 24;
      const maxLimit = state.data?.maxConcurrentConfig?.limit ?? 64;
      return void changeConcurrencyCap(Math.min(maxLimit, cur + 1));
    }
    case "btn-cap-reset": return void changeConcurrencyCap(null);
    case "btn-retry": case "btn-empty-refresh": case "btn-refresh": return void refreshState();
    case "btn-live":
      state.autoRefresh = !state.autoRefresh;
      render();
      return schedulePoll();
    case "btn-follow": state.topView = "swarm"; return followContext();
    case "btn-pause-selected": return void handleKillWorker(state.selectedWorker, false, true);
    case "btn-kill-all": return void handleKillWorker(null, true);
    case "btn-kill-selected": return void handleKillWorker(state.selectedWorker);
    case "btn-load-more-art": return void loadArtifact(state.selectedArtifactId, { append: true });
    case "btn-toggle-md": state.showRawOutput = !state.showRawOutput; return render();
    case "btn-toggle-raw": state.showRawEvents = !state.showRawEvents; return render();
  }
  if (d.pauseWorker) return void handleKillWorker(d.pauseWorker, false, true);
  if (d.killWorker) return void handleKillWorker(d.killWorker);
  if (d.topView) {
    invalidateSelection();
    schedulePoll();
    state.topView = d.topView;
    render();
    if (d.topView === "swarm" && state.viewMode === "worker") void loadWorkerDetail();
    return;
  }
  if (d.jumpSwarm) {
    return requestPin(d.jumpSwarm, { name: d.jumpWorker, turn: Number(d.turn) || null });
  }
  if (d.openWorker || d.openError) return openWorker(d.openWorker || d.openError, Number(d.turn) || null, d.openError ? "stderr" : "output");
  if (d.openArtifact) {
    state.viewMode = "artifacts";
    return void loadArtifact(d.openArtifact);
  }
  if (d.viewMode) state.viewMode = d.viewMode;
  else if (d.tab) state.activeTab = d.tab;
  else if (d.filter || d.sortIssues != null) {
    const fleet = state.topView === "fleet";
    if (d.filter) state[fleet ? "fleetFilter" : "rosterFilter"] = d.filter;
    else state.issuesFirst = !state.issuesFirst;
    const list = document.getElementById(fleet ? "fleet-list" : "roster-list");
    if (list) list.scrollTop = 0;
  } else {
    const card = el.closest("[data-worker]");
    if (card) openWorker(card.dataset.worker);
    return;
  }
  render();
});

document.getElementById("composer-model")?.addEventListener("change", (e) => {
  if (state.composerKey) state.modelOverrides.set(state.composerKey, e.target.value);
});
document.getElementById("composer-btn")?.addEventListener("click", () => void submitComposer());
document.getElementById("composer-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submitComposer();
  }
});

function getContextId(ctx) {
  return ctx?.contextId || ctx?.conversationId || ctx?.threadId || null;
}

function isUnscopedGlobalSnapshot(payload) {
  if (!payload) return false;
  if (payload.selectionSource === "global_active" || payload.selectionSource === "latest") return true;
  return !payload.selectionSource && !getContextId(payload);
}

function createAppInstance(gen) {
  const inst = new App({ name: "Codex Swarm", version: "0.4.0" }, {});
  // Hosts may deliver multiple inputs before their results. Match by target
  // and conversation when possible, retaining superseded calls as stale.
  const inputs = [];
  inst.ontoolinput = (input) => {
    if (gen !== connectGen) return;
    const args = input?.arguments || {};
    const contextId = getContextId(args) || getContextId(input);
    invalidateSelection();
    inputs.push({ seq: state.selectionSeq, swarmId: args.swarmId, contextId, callId: input?.toolCallId });
    if (contextId && contextId !== state.contextId) {
      state.contextId = contextId;
      if (state.selectionMode === "auto") clearContextSnapshot();
    }
    render();
    schedulePoll();
  };
  inst.ontoolresult = (result) => {
    if (gen !== connectGen) return;
    const payload = result?.structuredContent;
    const contextId = getContextId(payload) || getContextId(result);
    const id = payload?.currentSwarm?.meta?.swarmId;
    const matches = inputs.filter(input => (!input.swarmId || !id || input.swarmId === id) &&
      (!result?.toolCallId || !input.callId || result.toolCallId === input.callId) &&
      (!contextId || !input.contextId || contextId === input.contextId));
    if (inputs.length && !matches.length) return;
    const input = matches.at(-1);
    if (input) inputs.splice(inputs.indexOf(input), 1);
    if (input ? input.seq !== state.selectionSeq : state.selectionSeq > 0) return;
    // With indistinguishable calls the host snapshot could be stale. Resolve
    // the latest intent directly, ignoring any remaining late results.
    if (matches.length > 1 && state.connected && state.canCallServer) {
      if (input.swarmId) requestPin(input.swarmId, { dropdown: true });
      else void refreshState();
      return;
    }
    if (result?.isError || !payload) {
      state.error = result?.content?.[0]?.text || "工具调用返回错误";
      render();
      schedulePoll();
      return;
    }
    const target = input?.swarmId || (payload.selectionSource === "explicit" ? id : null);
    if (contextId) state.contextId = contextId;
    if (!target && state.selectionMode === "pinned") return;
    if (!target && state.selectionMode === "auto" && state.contextId && isUnscopedGlobalSnapshot(payload)) {
      if (state.connected && state.canCallServer) followContext();
      else {
        clearContextSnapshot();
        render();
        schedulePoll();
      }
      return;
    }
    stateReqSeq++;
    if (target) {
      state.topView = "swarm";
      state.selectionMode = "pinned";
      state.pinnedSwarmId = target;
    }
    ingestState(payload);
    render();
    if (state.topView === "swarm" && state.viewMode === "worker" && state.selectedWorker) {
      void loadWorkerDetail();
    }
    schedulePoll();
  };
  inst.onhostcontextchanged = (ctx) => {
    if (gen !== connectGen) return;
    applyTheme(ctx);
    const contextId = getContextId(ctx);
    if (contextId && contextId !== state.contextId) {
      state.contextId = contextId;
      if (state.selectionMode === "auto") followContext();
      else {
        invalidateSelection();
        render();
        schedulePoll();
      }
    }
  };
  return inst;
}

async function boot() {
  if (state.connecting) return;
  state.connecting = true;
  state.error = null;
  render();

  const myGen = ++connectGen;
  if (app) {
    try {
      await app.close?.();
    } catch {
      // ignore
    }
    app = null;
  }

  let timeoutId = null;
  const inst = createAppInstance(myGen);
  try {
    await Promise.race([
      inst.connect(),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("MCP App 初始化超时，请点击重试")), 8000);
      }),
    ]);
    clearTimeout(timeoutId);
    if (myGen !== connectGen) {
      try { await inst.close?.(); } catch {}
      return;
    }
    app = inst;
    state.connected = true;
    const caps = app.getHostCapabilities?.();
    state.canCallServer = caps ? Boolean(caps.serverTools ?? true) : true;
    const hostContext = app.getHostContext();
    applyTheme(hostContext);
    state.contextId ||= getContextId(hostContext);
    if (state.selectionMode === "auto" && state.contextId && isUnscopedGlobalSnapshot(state.data)) {
      clearContextSnapshot();
      render();
      if (state.canCallServer) await refreshState({ silent: true });
    } else if (!state.data && state.canCallServer) {
      await refreshState({ silent: true });
    } else {
      render();
    }
    schedulePoll();
  } catch (err) {
    clearTimeout(timeoutId);
    try {
      await inst.close?.();
    } catch {
      // ignore
    }
    if (myGen === connectGen) {
      state.connected = false;
      app = null;
      state.error = err instanceof Error ? err.message : String(err);
      render();
    }
  } finally {
    if (myGen === connectGen) {
      state.connecting = false;
      if (!state.connected) render();
    }
  }
}

void boot();
