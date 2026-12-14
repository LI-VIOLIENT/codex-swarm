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
  selectedSwarmId: null,
  userPinnedSwarm: false,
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
  loadingDetail: false,
  autoRefresh: true,
  busyAction: false,
  confirmKillAllUntil: 0,
  lastUpdatedText: "",
  error: null,
};

let pollTimer = null;
let stateReqSeq = 0;
let detailReqSeq = 0;
let artifactReqSeq = 0;
let connectGen = 0;
let queuedStateRefresh = false;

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
  if (st === "waiting") return "待命";
  if (st === "succeeded" || st === "completed") return "完成";
  if (st === "failed") return "失败";
  if (st === "blocked") return "阻塞";
  if (st === "ready") return "就绪";
  if (st === "pending") return "等待依赖";
  if (st === "killed" || st === "cancelled") return "已停止";
  return st || "-";
}

function badgeClassForState(st) {
  if (st === "running" || st === "starting" || st === "ready") return "b-running";
  if (st === "waiting" || st === "succeeded" || st === "completed") return "b-waiting";
  if (st === "failed" || st === "blocked") return "b-failed";
  return "b-neutral";
}

function isRunningStatus(st) {
  return st === "running" || st === "starting";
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

function ingestState(payload, { fromHost = false } = {}) {
  if (!payload || typeof payload !== "object") return;
  const prevSwarmId = state.data?.currentSwarm?.meta?.swarmId || null;
  state.data = payload;
  state.error = null;
  state.lastUpdatedText = fmtTime(payload.generatedAt || new Date().toISOString());

  if (fromHost && payload.selectedSwarmId) {
    state.selectedSwarmId = payload.selectedSwarmId;
    state.userPinnedSwarm = false;
  } else if (!state.selectedSwarmId || !payload.swarms?.some((s) => s.swarmId === state.selectedSwarmId)) {
    state.selectedSwarmId = payload.selectedSwarmId || payload.swarms?.[0]?.swarmId || null;
  }

  const nextSwarmId = payload.currentSwarm?.meta?.swarmId || null;
  if (prevSwarmId && nextSwarmId && prevSwarmId !== nextSwarmId) {
    state.selectedWorker = null;
    state.selectedTurn = null;
    state.workerDetail = null;
    state.selectedArtifactId = null;
    state.artifactPages = null;
    state.confirmKillAllUntil = 0;
  }

  const workers = payload.currentSwarm?.workers || [];
  if (state.viewMode === "worker") {
    if (!state.selectedWorker || !workers.some((w) => w.name === state.selectedWorker)) {
      const preferred = workers.find((w) => isRunningStatus(w.status)) || workers[0] || null;
      state.selectedWorker = preferred ? preferred.name : null;
      state.selectedTurn = null;
      state.workerDetail = null;
    }
  }
}

async function loadWorkerDetail(force = false) {
  const swarmId = state.data?.currentSwarm?.meta?.swarmId;
  const name = state.selectedWorker;
  const reqTurn = state.selectedTurn;
  if (!swarmId || !name || state.topView !== "swarm" || state.viewMode !== "worker" || !state.connected || !state.canCallServer) return;
  if (state.loadingDetail && !force) return;

  const mySeq = ++detailReqSeq;
  state.loadingDetail = true;
  try {
    const detail = await callAppTool("app_read_worker", {
      swarmId,
      name,
      ...(reqTurn ? { turn: reqTurn } : {}),
    });
    if (
      mySeq === detailReqSeq &&
      state.data?.currentSwarm?.meta?.swarmId === swarmId &&
      state.selectedWorker === name &&
      state.selectedTurn === reqTurn
    ) {
      state.workerDetail = detail;
    }
  } catch (err) {
    if (mySeq === detailReqSeq) {
      showToast(`读取 @${name} 失败: ${err.message}`);
    }
  } finally {
    if (mySeq === detailReqSeq) {
      state.loadingDetail = false;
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
    if (mySeq !== artifactReqSeq || state.selectedArtifactId !== artifactId) return;
    if (append && state.artifactPages && state.artifactPages.artifactId === artifactId) {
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

  const reqSwarmId = state.selectedSwarmId;
  const mySeq = ++stateReqSeq;
  try {
    const payload = await callAppTool("app_get_state", {
      ...(reqSwarmId ? { swarmId: reqSwarmId } : {}),
    });
    if (mySeq !== stateReqSeq) return;
    if (state.selectedSwarmId !== reqSwarmId) {
      queuedStateRefresh = true;
      return;
    }
    ingestState(payload);
    render();

    const curW = payload?.currentSwarm?.workers?.find((w) => w.name === state.selectedWorker);
    const curSwarmId = payload?.currentSwarm?.meta?.swarmId;
    const detailMatches =
      state.workerDetail &&
      state.workerDetail.swarm?.swarmId === curSwarmId &&
      state.workerDetail.worker?.name === curW?.name;

    if (
      state.topView === "swarm" &&
      state.viewMode === "worker" &&
      curW &&
      (!detailMatches ||
        isRunningStatus(curW.status) ||
        state.workerDetail.worker?.status !== curW.status ||
        state.workerDetail.worker?.turnCount !== curW.turnCount)
    ) {
      await loadWorkerDetail(true);
    }
  } catch (err) {
    if (mySeq === stateReqSeq) {
      state.error = err.message;
      if (!silent) showToast(`刷新失败: ${err.message}`);
      render();
    }
  } finally {
    if (queuedStateRefresh) {
      queuedStateRefresh = false;
      void refreshState({ silent: true });
    } else {
      schedulePoll();
    }
  }
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!state.autoRefresh || !state.connected || !state.canCallServer) return;
  const hasRunning = (state.data?.globalRunningCount || 0) > 0;
  const intervalMs = hasRunning ? 2500 : 8000;
  pollTimer = setTimeout(() => {
    if (!document.hidden) {
      void refreshState({ silent: true });
    } else {
      schedulePoll();
    }
  }, intervalMs);
}

async function submitComposer() {
  const inp = document.getElementById("composer-input");
  if (!inp || state.busyAction) return;
  const text = inp.value.trim();
  if (!text) return;

  const swarmId = state.data?.currentSwarm?.meta?.swarmId;
  if (!swarmId || (state.selectedSwarmId && state.selectedSwarmId !== swarmId)) {
    showToast("当前视图正在切换 Swarm，请稍后重试");
    return;
  }

  state.busyAction = true;
  updateComposer();
  try {
    if (state.viewMode === "board") {
      await callAppTool("app_post_board", { swarmId, to: "all", kind: "note", body: text });
      inp.value = "";
      showToast("已发布到共享消息板");
    } else if (state.selectedWorker) {
      await callAppTool("app_send_worker", { swarmId, name: state.selectedWorker, message: text });
      inp.value = "";
      state.selectedTurn = null;
      showToast(`已向 @${state.selectedWorker} 发送追问（Codex resume 运行中）`);
    }
    await refreshState({ silent: true });
  } catch (err) {
    showToast(`发送失败: ${err.message}`);
  } finally {
    state.busyAction = false;
    updateComposer();
  }
}

async function handleKillWorker(workerName, all = false) {
  const swarmId = state.data?.currentSwarm?.meta?.swarmId;
  if (!swarmId || state.busyAction) return;
  if (state.selectedSwarmId && state.selectedSwarmId !== swarmId) {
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
    const res = await callAppTool("app_kill_worker", all ? { swarmId, all: true } : { swarmId, name: workerName });
    const count = res?.killed?.length ?? 0;
    showToast(all ? `已停止 ${count} 个运行中 worker` : `已停止 @${workerName}`);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(`停止失败: ${err.message}`);
  } finally {
    state.busyAction = false;
    render();
  }
}

function renderTopbar(data) {
  const running = data?.globalRunningCount ?? 0;
  const maxCap = data?.maxConcurrent ?? 24;
  const pct = Math.min(100, Math.round((running / Math.max(1, maxCap)) * 100));
  const fillCls = running >= maxCap ? "full" : running >= Math.ceil(maxCap * 0.7) ? "warn" : "";
  const swarms = data?.swarms || [];

  const options = swarms.length
    ? swarms
        .map((s) => {
          const sel = s.swarmId === state.selectedSwarmId ? "selected" : "";
          const badge = s.runningCount > 0 ? ` [${s.runningCount}运行/${s.workerCount}人]` : ` [${s.workerCount}人]`;
          return `<option value="${esc(s.swarmId)}" ${sel}>${esc(s.title)}${esc(badge)}</option>`;
        })
        .join("")
    : `<option value="">暂无 Swarm 记录</option>`;

  const curRunning = (data?.currentSwarm?.workers || []).filter((w) => isRunningStatus(w.status)).length;
  const confirming = Date.now() <= state.confirmKillAllUntil;

  return `
    <div class="topbar">
      <div class="brand">
        <span class="brand-dot ${running > 0 ? "active" : ""}"></span>
        <span>Codex Swarm</span>
      </div>
      <div class="seg">
        <button class="seg-btn ${state.topView === "fleet" ? "active" : ""}" type="button" data-top-view="fleet">全局运行 (${running})</button>
        <button class="seg-btn ${state.topView === "swarm" ? "active" : ""}" type="button" data-top-view="swarm">当前蜂群</button>
      </div>
      ${state.topView === "swarm" ? `<select class="swarm-select" id="swarm-select" title="切换 Swarm">${options}</select>` : ""}
      <div class="cap-pill" title="全局同时运行的 Codex 进程上限">
        <span>并发 ${running}/${maxCap}</span>
        <span class="cap-bar"><span class="cap-fill ${fillCls}" style="width:${pct}%"></span></span>
      </div>
      <div class="spacer"></div>
      <button class="btn btn-xs" id="btn-live" type="button" title="自动轮询刷新">
        ${state.autoRefresh ? (running > 0 ? "● 2.5s" : "● 自动") : "○ 暂停"}
      </button>
      <button class="btn btn-xs" id="btn-refresh" type="button">刷新</button>
      ${
        state.topView === "swarm" && curRunning > 0 && state.canCallServer
          ? `<button class="btn btn-xs btn-danger" id="btn-kill-all" type="button" ${state.busyAction ? "disabled" : ""}>${confirming ? `确认停止运行中 (${curRunning})?` : `停止运行中 (${curRunning})`}</button>`
          : ""
      }
    </div>
  `;
}

function renderFleetView(data) {
  const fleet = data?.fleet || [];
  if (fleet.length === 0) {
    return `
      <div class="empty" style="width:100%">
        <div class="empty-title">当前全局无运行中的 Codex worker (0/${data?.maxConcurrent ?? 24})</div>
        <div class="empty-sub">点击顶部「当前蜂群」可查看历史蜂群的完整报告、产物黑板和执行时间线。</div>
        <button class="btn btn-primary" type="button" data-top-view="swarm">查看当前蜂群</button>
      </div>
    `;
  }
  const rows = fleet
    .map(
      (f) => `
      <div class="fleet-row" data-jump-swarm="${esc(f.swarmId)}" data-jump-worker="${esc(f.name)}">
        <div class="wc-top">
          <span class="status-dot st-${esc(f.status)}"></span>
          <strong style="font-size:13px">@${esc(f.name)}</strong>
          <span class="badge b-running">${esc(statusLabel(f.status))}</span>
          <span class="badge b-neutral">${esc(f.swarmTitle)}</span>
          ${f.branch ? `<span class="badge b-warn">${esc(f.branch)}</span>` : ""}
          <span class="spacer"></span>
          <span style="font-size:11px;color:var(--fg-3)">T${f.turnCount} · ${esc(fmtDuration(f.startedAt, null))} · ${esc(fmtAge(f.lastEventAt))} · ${f.commandCount} cmd</span>
        </div>
        ${f.activeCommand ? `<div class="wc-cmd-pill">▸ $ ${esc(f.activeCommand)}</div>` : ""}
        <div class="wc-activity">${esc(f.latestCommentary || f.latestActivity || "运行中…")}</div>
      </div>`
    )
    .join("");

  return `
    <div class="fleet-wrap">
      <div class="section-row" style="margin-top:0">
        <span class="section-title">全局实时运行舰队 (${fleet.length}/${data?.maxConcurrent ?? 24}) · 点击任意卡片直达详情</span>
        <span style="font-size:11px;color:var(--fg-3)">更新 ${esc(state.lastUpdatedText)}</span>
      </div>
      ${rows}
    </div>
  `;
}

function renderKpiBar(swarm) {
  if (!swarm) return "";
  const workers = swarm.workers || [];
  let running = 0, waiting = 0, failed = 0, killed = 0, tokIn = 0, tokOut = 0;
  for (const w of workers) {
    if (isRunningStatus(w.status)) running++;
    else if (w.status === "waiting") waiting++;
    else if (w.status === "failed") failed++;
    else if (w.status === "killed") killed++;
    if (w.usage) {
      tokIn += w.usage.input_tokens || 0;
      tokOut += w.usage.output_tokens || 0;
    }
  }
  return `
    <div class="kpi-bar">
      <span class="kpi-item">运行 <span class="kpi-num" style="color:var(--fg-info)">${running}</span></span>
      <span class="kpi-item">待命 <span class="kpi-num" style="color:var(--fg-success)">${waiting}</span></span>
      ${failed ? `<span class="kpi-item">失败 <span class="kpi-num" style="color:var(--fg-danger)">${failed}</span></span>` : ""}
      ${killed ? `<span class="kpi-item">已停 <span class="kpi-num">${killed}</span></span>` : ""}
      <span class="kpi-item">产物 <span class="kpi-num">${swarm.artifacts?.length || 0}</span></span>
      ${swarm.pipelines?.length ? `<span class="kpi-item">DAG <span class="kpi-num">${swarm.pipelines.length}</span></span>` : ""}
      <span class="kpi-item">Token <span class="kpi-num">${fmtNum(tokIn)} / ${fmtNum(tokOut)}</span></span>
      <span class="spacer"></span>
      <span class="cwd-chip" title="${esc(swarm.meta.cwd)}">${esc(swarm.meta.cwd)}</span>
      ${state.lastUpdatedText ? `<span style="color:var(--fg-3)">${esc(state.lastUpdatedText)}</span>` : ""}
    </div>
  `;
}

function renderRoster(swarm) {
  const workers = swarm.workers || [];
  const artCount = swarm.artifacts?.length || 0;
  const pipeCount = swarm.pipelines?.length || 0;

  const navCards = `
    <div class="worker-card ${state.viewMode === "board" ? "selected" : ""}" data-view-mode="board">
      <div class="wc-top">
        <span class="wc-name">共享消息板</span>
        <span class="badge b-neutral">${swarm.board?.length || 0} 条</span>
        <span class="spacer"></span>
        <span style="font-size:11px;color:var(--fg-3)">Board</span>
      </div>
      <div class="wc-activity">${esc(
        swarm.board?.length
          ? `${swarm.board[swarm.board.length - 1].from}: ${swarm.board[swarm.board.length - 1].body}`
          : "暂无消息"
      )}</div>
    </div>
    <div class="worker-card ${state.viewMode === "artifacts" ? "selected" : ""}" data-view-mode="artifacts">
      <div class="wc-top">
        <span class="wc-name">无损产物黑板</span>
        <span class="badge b-waiting">${artCount} 份</span>
        <span class="spacer"></span>
        <span style="font-size:11px;color:var(--fg-3)">Artifacts</span>
      </div>
      <div class="wc-activity">${artCount ? esc(swarm.artifacts[0].title || swarm.artifacts[0].artifactId) : "暂无已发布报告或产物"}</div>
    </div>
    ${
      pipeCount > 0
        ? `<div class="worker-card ${state.viewMode === "pipelines" ? "selected" : ""}" data-view-mode="pipelines">
            <div class="wc-top">
              <span class="wc-name">DAG 流水线</span>
              <span class="badge ${badgeClassForState(swarm.pipelines[0].status)}">${pipeCount} 条</span>
              <span class="spacer"></span>
              <span style="font-size:11px;color:var(--fg-3)">DAG</span>
            </div>
            <div class="wc-activity">${esc(swarm.pipelines[0].name)} [${esc(statusLabel(swarm.pipelines[0].status))}]</div>
          </div>`
        : ""
    }
  `;

  const workerCards = workers
    .map((w) => {
      const sel = state.viewMode === "worker" && state.selectedWorker === w.name ? "selected" : "";
      const dur = fmtDuration(w.startedAt, w.finishedAt);
      const age = fmtAge(w.lastEventAt);
      const tok = w.usage ? `${fmtNum(w.usage.input_tokens || 0)}/${fmtNum(w.usage.output_tokens || 0)}` : "";
      const running = isRunningStatus(w.status);
      const preview = running
        ? w.latestCommentary || w.latestActivity || "等待输出…"
        : w.latestActivity || w.error || "无摘要";

      return `
        <div class="worker-card ${sel}" data-worker="${esc(w.name)}">
          <div class="wc-top">
            <span class="status-dot st-${esc(w.status)}"></span>
            <span class="wc-name" title="@${esc(w.name)}">@${esc(w.name)}</span>
            <span class="badge b-${esc(w.status)}">${esc(statusLabel(w.status))}</span>
            ${w.mode === "review" ? `<span class="badge b-warn">review</span>` : ""}
            ${w.worktree ? `<span class="badge b-neutral">worktree</span>` : ""}
            <span class="spacer"></span>
            ${
              running && state.canCallServer
                ? `<button class="btn btn-xs btn-danger" type="button" data-kill-worker="${esc(w.name)}" title="停止该 worker">停</button>`
                : ""
            }
          </div>
          <div class="wc-meta">
            <span>T${w.turnCount || 1}</span>
            <span>${esc(dur)}</span>
            ${age ? `<span>${esc(age)}</span>` : ""}
            ${w.commandCount ? `<span>${w.commandCount} cmd</span>` : ""}
            ${w.gitSummary?.counts?.totalFiles ? `<span>${w.gitSummary.counts.totalFiles} Δfile</span>` : ""}
            ${w.reportBytes ? `<span>${esc(fmtBytes(w.reportBytes))}</span>` : ""}
            ${tok ? `<span>tok ${esc(tok)}</span>` : ""}
          </div>
          ${running && w.activeCommand ? `<div class="wc-cmd-pill" title="${esc(w.activeCommand)}">▸ $ ${esc(w.activeCommand)}</div>` : ""}
          <div class="wc-activity">${esc(preview)}</div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="roster-pane">
      <div class="pane-head">
        <span>Workers (${workers.length})</span>
        <span style="font-weight:400;color:var(--fg-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(swarm.meta.goal || "")}</span>
      </div>
      <div class="roster-list" id="roster-list">
        ${navCards}
        ${workerCards || `<div style="padding:16px;text-align:center;color:var(--fg-3)">当前 Swarm 还没有派出 worker</div>`}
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
            ? `<button class="btn btn-xs" type="button" data-open-artifact="${esc(p.handoff.artifactId)}" style="margin-top:6px">查看完整无损报告 (${esc(fmtBytes(p.handoff.bytes || 0))})</button>`
            : "";
          return `
            <div class="post">
              <div class="post-head">
                <strong>#${p.seq}</strong>
                <span><strong>@${esc(p.from)}</strong> → <strong>@${esc(p.to)}</strong></span>
                <span class="badge ${kindCls}">${esc(p.kind)}</span>
                <span class="spacer"></span>
                <span style="color:var(--fg-3)">${esc(fmtTime(p.ts))}</span>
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
        <strong>共享消息板</strong>
        <span class="badge b-neutral">${esc(swarm.meta.swarmId)}</span>
        ${swarm.meta.goal ? `<span style="color:var(--fg-2);font-size:12px">${esc(swarm.meta.goal)}</span>` : ""}
      </div>
      <div class="detail-body" id="detail-body">
        <div class="board-list">${rows}</div>
      </div>
    </div>
  `;
}

function renderArtifactsDetail(swarm) {
  const items = swarm.artifacts || [];
  const listHtml = items.length
    ? `<div class="chips" style="margin-bottom:10px">${items
        .map(
          (a) =>
            `<button class="btn btn-xs ${state.selectedArtifactId === a.artifactId ? "btn-primary" : ""}" type="button" data-open-artifact="${esc(a.artifactId)}">${esc(a.artifactId)} (${esc(fmtBytes(a.bytes))})</button>`
        )
        .join("")}</div>`
    : `<div class="empty"><div class="empty-sub">暂无已发布的报告或产物</div></div>`;

  let viewerHtml = "";
  if (state.loadingArtifact && !state.artifactPages) {
    viewerHtml = `<div style="color:var(--fg-3);padding:12px 0">正在读取无损产物…</div>`;
  } else if (state.artifactPages && state.artifactPages.swarmId === swarm.meta.swarmId) {
    const p = state.artifactPages;
    viewerHtml = `
      <div class="section-row">
        <span class="section-title">${esc(p.artifact?.title || p.artifactId)} · ${esc(fmtBytes(p.totalBytes))} · sha256=${esc((p.sha256 || "").slice(0, 12))}</span>
        <button class="btn btn-xs" id="btn-toggle-md" type="button">${state.showRawOutput ? "渲染 Markdown" : "查看原文"}</button>
      </div>
      ${state.showRawOutput ? `<pre class="code-box">${esc(p.content)}</pre>` : `<div class="md-box">${renderMarkdown(p.content)}</div>`}
      ${
        !p.eof
          ? `<div style="margin-top:10px"><button class="btn btn-primary btn-xs" id="btn-load-more-art" type="button" ${state.loadingArtifact ? "disabled" : ""}>${state.loadingArtifact ? "加载中…" : `加载下一页 (已读 ${fmtBytes(p.nextOffsetBytes)} / ${fmtBytes(p.totalBytes)})`}</button></div>`
          : ""
      }
    `;
  } else if (items.length > 0) {
    viewerHtml = `<div style="color:var(--fg-3);padding:8px 0">点击上方任意产物按钮，按 UTF-8 无损分页查看全文。</div>`;
  }

  return `
    <div class="detail-pane">
      <div class="detail-head">
        <strong>无损产物黑板</strong>
        <span class="badge b-waiting">${items.length} 份</span>
        <span style="font-size:11.5px;color:var(--fg-3)">不可变内容寻址 · SHA-256 校验 · 零截断交接</span>
      </div>
      <div class="detail-body" id="detail-body">
        ${listHtml}
        ${viewerHtml}
      </div>
    </div>
  `;
}

function renderPipelinesDetail(swarm) {
  const pipes = swarm.pipelines || [];
  const body = pipes.length
    ? pipes
        .map(
          (p) => `
          <div class="dag-card">
            <div class="wc-top">
              <strong>${esc(p.name)}</strong>
              <span class="badge ${badgeClassForState(p.status)}">${esc(statusLabel(p.status))}</span>
              <span class="chip">${esc(p.pipelineId)}</span>
              <span class="spacer"></span>
              <span style="font-size:11px;color:var(--fg-3)">${esc(fmtTime(p.updatedAt))}</span>
            </div>
            ${p.nodes
              .map(
                (n) => `
                <div class="dag-node">
                  <span class="badge ${badgeClassForState(n.state)}">${esc(statusLabel(n.state))}</span>
                  <strong>${esc(n.id)}</strong>
                  <span style="color:var(--fg-3)">(@${esc(n.workerName)})</span>
                  ${n.dependsOn?.length ? `<span class="chip">依赖: ${esc(n.dependsOn.join(", "))}</span>` : `<span class="chip">入口阶段</span>`}
                  ${n.inheritReports !== false && n.dependsOn?.length ? `<span class="badge b-waiting">无损继承上游报告</span>` : ""}
                  ${n.turn ? `<span style="font-size:11px;color:var(--fg-3)">T${n.turn}</span>` : ""}
                  ${n.error ? `<div style="width:100%;font-size:11.5px;color:var(--fg-danger)">${esc(n.error)}</div>` : ""}
                </div>`
              )
              .join("")}
          </div>`
        )
        .join("")
    : `<div class="empty"><div class="empty-sub">当前蜂群暂无 DAG 流水线</div></div>`;

  return `
    <div class="detail-pane">
      <div class="detail-head">
        <strong>DAG 依赖流水线</strong>
        <span class="badge b-neutral">${pipes.length} 条</span>
      </div>
      <div class="detail-body" id="detail-body">${body}</div>
    </div>
  `;
}

function renderWorkerDetail(swarm) {
  const w = (swarm.workers || []).find((x) => x.name === state.selectedWorker);
  if (!w) {
    return `<div class="detail-pane"><div class="empty"><div class="empty-sub">请在左侧选择一个 Codex worker 查看进度与产出</div></div></div>`;
  }

  const detail =
    state.workerDetail &&
    state.workerDetail.swarm?.swarmId === swarm.meta.swarmId &&
    state.workerDetail.worker?.name === w.name
      ? state.workerDetail
      : null;

  const turnCount = w.turnCount || 1;
  const activeTurn = detail?.turn || state.selectedTurn || turnCount;
  const running = isRunningStatus(w.status);

  const turnOpts = Array.from({ length: turnCount }, (_, i) => i + 1)
    .map((t) => `<option value="${t}" ${t === activeTurn ? "selected" : ""}>Turn ${t}</option>`)
    .join("");

  let bodyHtml = "";
  if (!detail && state.loadingDetail) {
    bodyHtml = `<div class="empty"><div class="empty-sub">正在加载 @${esc(w.name)} 详情…</div></div>`;
  } else if (state.activeTab === "output") {
    const parsed = detail?.parsed;
    const activeCmds = parsed?.activeCommands || [];
    const liveBanner = running
      ? `<div class="section-row"><span class="section-title">实时状态</span><span style="font-size:11px;color:var(--fg-3)">最近活动 ${esc(fmtAge(w.lastEventAt))}</span></div>
         <div class="timeline" style="margin-bottom:10px">
           ${activeCmds
             .map(
               (c) => `<div class="tl-item tl-live"><span class="tl-tag tl-command">运行中</span><div style="min-width:0;flex:1"><div class="tl-label">$ ${esc(c.command)}</div></div></div>`
             )
             .join("")}
           ${
             parsed?.latestCommentary
               ? `<div class="tl-item"><span class="tl-tag tl-commentary">进展</span><div style="min-width:0;flex:1"><div class="tl-detail" style="margin-top:0;color:var(--fg-1)">${esc(parsed.latestCommentary)}</div></div></div>`
               : activeCmds.length === 0
                 ? `<div class="tl-item"><span class="tl-tag tl-system">运行中</span><div class="tl-detail" style="margin-top:0">${esc(w.latestActivity || "Codex 正在思考…")}</div></div>`
                 : ""
           }
         </div>`
      : "";

    const git = detail?.git;
    const gitHtml =
      git && git.isGit
        ? `<div class="git-card">
             <div class="wc-top" style="margin-bottom:4px">
               <strong style="font-size:12px">Git 工作区快照</strong>
               <span class="badge b-neutral">${esc(git.provider || "shared")}</span>
               ${git.branch ? `<span class="badge b-warn">${esc(git.branch)}</span>` : ""}
               ${git.counts ? `<span style="font-size:11px;color:var(--fg-2)">+${git.counts.insertions || 0} / -${git.counts.deletions || 0} · ${git.counts.totalFiles || 0} files</span>` : ""}
             </div>
             <div style="font-family:var(--mono);font-size:11px;color:var(--fg-3);margin-bottom:4px;word-break:break-all">${esc(git.actualCwd)}</div>
             ${
               git.files?.length
                 ? `<div class="chips" style="margin-bottom:0">${git.files
                     .slice(0, 20)
                     .map((f) => `<span class="chip">${esc(f.status)} ${esc(f.path)}</span>`)
                     .join("")}</div>`
                 : `<div style="font-size:11.5px;color:var(--fg-3)">工作区干净（无未提交改动）</div>`
             }
           </div>`
        : "";

    const inputs = detail?.handoff?.inputs || detail?.worker?.attachments || [];
    const inputsHtml = inputs.length
      ? `<div class="section-row"><span class="section-title">本轮无损输入产物 (${inputs.length})</span></div>
         <div class="chips">${inputs
           .map((a) => `<span class="chip">${esc(a.artifactId)} (${esc(fmtBytes(a.bytes || 0))})</span>`)
           .join("")}</div>`
      : "";

    const rawText = detail?.last || (running ? "" : w.latestActivity || w.error || "(无输出)");
    const artId = detail?.handoff?.artifactId || w.reportArtifactId;
    const outputSection = rawText
      ? `<div class="section-row">
           <span class="section-title">最终产出 (Turn ${activeTurn}${detail?.lastTotalBytes ? ` · ${fmtBytes(detail.lastTotalBytes)}` : ""})${detail?.lastTruncated ? " · 已截断" : ""}</span>
           <div style="display:flex;gap:6px">
             ${detail?.lastTruncated && artId ? `<button class="btn btn-xs btn-primary" type="button" data-open-artifact="${esc(artId)}">分页读全文</button>` : ""}
             <button class="btn btn-xs" id="btn-toggle-md" type="button">${state.showRawOutput ? "渲染 Markdown" : "查看原文"}</button>
           </div>
         </div>
         ${state.showRawOutput ? `<pre class="code-box">${esc(rawText)}</pre>` : `<div class="md-box">${renderMarkdown(rawText)}</div>`}`
      : "";

    const recentCmds = (parsed?.commands || []).slice(-6).reverse();
    const cmdsHtml = recentCmds.length
      ? `<div class="section-row"><span class="section-title">最近执行命令 (${parsed.totalCommandCount || recentCmds.length})</span></div>
         <div class="timeline">${recentCmds
           .map(
             (c) => `
           <div class="tl-item">
             <span class="tl-tag ${c.exitCode && c.exitCode !== 0 ? "tl-error" : "tl-command"}">${c.exitCode !== null ? `exit ${c.exitCode}` : esc(c.status)}</span>
             <div style="min-width:0;flex:1">
               <div class="tl-label">$ ${esc(c.command)}</div>
               ${c.outputPreview ? `<details class="cmd-out"><summary>查看输出预览</summary><pre>${esc(c.outputPreview)}</pre></details>` : ""}
             </div>
           </div>`
           )
           .join("")}</div>`
      : "";

    bodyHtml = `${liveBanner}${gitHtml}${inputsHtml}${outputSection}${cmdsHtml}`;
  } else if (state.activeTab === "timeline") {
    const parsed = detail?.parsed;
    const tl = parsed?.timeline || [];
    const activeCmds = parsed?.activeCommands || [];
    const headerRow = `<div class="section-row">
      <span class="section-title">执行时间线 (${parsed?.eventCount ?? w.eventCount ?? 0} 条原始事件)</span>
      <button class="btn btn-xs" id="btn-toggle-raw" type="button">${state.showRawEvents ? "结构化视图" : "原始 JSONL"}</button>
    </div>`;

    if (state.showRawEvents) {
      bodyHtml = `${headerRow}<pre class="code-box">${esc(detail?.eventsRaw || "(暂无事件日志)")}</pre>`;
    } else if (tl.length === 0 && activeCmds.length === 0) {
      bodyHtml = `${headerRow}<div style="color:var(--fg-3);padding:12px 0">暂无解析到的事件</div>`;
    } else {
      const liveItems = activeCmds
        .map(
          (c) => `<div class="tl-item tl-live">
            <span class="tl-tag tl-command">运行中</span>
            <div style="min-width:0;flex:1"><div class="tl-label">$ ${esc(c.command)}</div></div>
          </div>`
        )
        .join("");
      const histItems = [...tl]
        .reverse()
        .map(
          (item) => `<div class="tl-item">
            <span class="tl-tag tl-${esc(item.kind)}">${esc(item.kind)}</span>
            <div style="min-width:0;flex:1">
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
        <span class="status-dot st-${esc(w.status)}"></span>
        <strong style="font-size:13.5px">@${esc(w.name)}</strong>
        <span class="badge b-${esc(w.status)}">${esc(statusLabel(w.status))}</span>
        <span class="badge b-neutral">${esc(w.sandbox || "read-only")}</span>
        ${w.workspace?.branch ? `<span class="badge b-warn">${esc(w.workspace.branch)}</span>` : ""}
        ${w.model ? `<span class="badge b-neutral">${esc(w.model)}</span>` : ""}
        ${w.threadId ? `<span class="chip" title="Codex Thread ID">${esc(w.threadId.slice(0, 10))}</span>` : ""}
        <span class="spacer"></span>
        ${turnCount > 1 ? `<select class="swarm-select" style="min-width:80px;max-width:96px;flex:0 0 auto" id="turn-select">${turnOpts}</select>` : ""}
        ${
          running && state.canCallServer
            ? `<button class="btn btn-xs btn-danger" id="btn-kill-selected" type="button" ${state.busyAction ? "disabled" : ""}>停止</button>`
            : ""
        }
      </div>
      <div class="tab-row">
        <button class="tab ${state.activeTab === "output" ? "active" : ""}" type="button" data-tab="output">产出与进展</button>
        <button class="tab ${state.activeTab === "timeline" ? "active" : ""}" type="button" data-tab="timeline">执行时间线</button>
        <button class="tab ${state.activeTab === "prompt" ? "active" : ""}" type="button" data-tab="prompt">Prompt</button>
        <button class="tab ${state.activeTab === "stderr" ? "active" : ""}" type="button" data-tab="stderr">Stderr${stderrLen ? " •" : ""}</button>
      </div>
      <div class="detail-body" id="detail-body">${bodyHtml}</div>
    </div>
  `;
}

function updateComposer() {
  const bar = document.getElementById("composer-bar");
  const inp = document.getElementById("composer-input");
  const btn = document.getElementById("composer-btn");
  if (!bar || !inp || !btn) return;

  const swarm = state.data?.currentSwarm;
  if (!swarm || !state.canCallServer || state.topView !== "swarm") {
    bar.classList.add("hidden");
    return;
  }

  if (state.viewMode === "board") {
    bar.classList.remove("hidden");
    inp.placeholder = "向共享消息板广播一条协调备注…";
    btn.textContent = "发布";
    inp.disabled = state.busyAction;
    btn.disabled = state.busyAction;
    return;
  }

  if (state.viewMode === "worker") {
    const w = (swarm.workers || []).find((x) => x.name === state.selectedWorker);
    const canResume = w && w.status === "waiting" && Boolean(w.threadId);
    if (canResume) {
      bar.classList.remove("hidden");
      inp.placeholder = `向 @${w.name} 发送追问或修改意见（codex exec resume）…`;
      btn.textContent = "继续执行";
      inp.disabled = state.busyAction;
      btn.disabled = state.busyAction;
      return;
    }
  }
  bar.classList.add("hidden");
}

function render() {
  const topSlot = document.getElementById("topbar-slot");
  const kpiSlot = document.getElementById("kpi-slot");
  const contentSlot = document.getElementById("content-slot");
  if (!topSlot || !kpiSlot || !contentSlot) return;

  const prevRosterScroll = document.getElementById("roster-list")?.scrollTop || 0;
  const prevDetailScroll = document.getElementById("detail-body")?.scrollTop || 0;

  const data = state.data;
  if (!data) {
    topSlot.innerHTML = "";
    kpiSlot.innerHTML = "";
    contentSlot.innerHTML = `
      <div class="empty" style="width:100%">
        <div class="empty-title">${state.error ? "连接或加载失败" : state.connecting ? "正在连接 Codex Swarm…" : "正在加载…"}</div>
        <div class="empty-sub">${esc(state.error || "正在同步本地 Codex 蜂群状态。")}</div>
        <button class="btn btn-primary" id="btn-retry" type="button" ${state.connecting ? "disabled" : ""}>${state.connecting ? "连接中…" : "重试连接"}</button>
      </div>
    `;
    document.getElementById("btn-retry")?.addEventListener("click", () => {
      if (!state.connected) void boot();
      else void refreshState();
    });
    updateComposer();
    return;
  }

  topSlot.innerHTML = renderTopbar(data);

  if (state.topView === "fleet") {
    kpiSlot.innerHTML = "";
    contentSlot.innerHTML = renderFleetView(data);
    bindEvents();
    updateComposer();
    return;
  }

  const swarm = data.currentSwarm;
  if (!swarm) {
    kpiSlot.innerHTML = "";
    contentSlot.innerHTML = `
      <div class="empty" style="width:100%">
        <div class="empty-title">还没有 Codex Swarm 记录</div>
        <div class="empty-sub">在对话里让我派 Codex 干活，这里会自动实时显示全局运行舰队、无损产物黑板、DAG 流水线与每一步命令输出。</div>
        <button class="btn btn-primary" id="btn-empty-refresh" type="button">立即刷新</button>
      </div>
    `;
    document.getElementById("btn-empty-refresh")?.addEventListener("click", () => void refreshState());
    bindEvents();
    updateComposer();
    return;
  }

  kpiSlot.innerHTML = renderKpiBar(swarm);
  let detailHtml;
  if (state.viewMode === "board") detailHtml = renderBoardDetail(swarm);
  else if (state.viewMode === "artifacts") detailHtml = renderArtifactsDetail(swarm);
  else if (state.viewMode === "pipelines") detailHtml = renderPipelinesDetail(swarm);
  else detailHtml = renderWorkerDetail(swarm);

  contentSlot.innerHTML = `
    <div class="main" style="width:100%">
      ${renderRoster(swarm)}
      ${detailHtml}
    </div>
  `;

  const newRoster = document.getElementById("roster-list");
  if (newRoster && prevRosterScroll > 0) newRoster.scrollTop = prevRosterScroll;
  const newDetail = document.getElementById("detail-body");
  if (newDetail && prevDetailScroll > 0) newDetail.scrollTop = prevDetailScroll;

  bindEvents();
  updateComposer();
}

function bindEvents() {
  document.getElementById("btn-refresh")?.addEventListener("click", () => void refreshState());
  document.getElementById("btn-live")?.addEventListener("click", () => {
    state.autoRefresh = !state.autoRefresh;
    render();
    schedulePoll();
  });
  document.getElementById("btn-kill-all")?.addEventListener("click", () => void handleKillWorker(null, true));
  document.getElementById("btn-kill-selected")?.addEventListener("click", () => {
    if (state.selectedWorker) void handleKillWorker(state.selectedWorker, false);
  });

  document.querySelectorAll("[data-top-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.topView = btn.getAttribute("data-top-view");
      render();
      if (state.topView === "swarm" && state.viewMode === "worker" && state.selectedWorker) {
        void loadWorkerDetail(true);
      }
    });
  });

  document.querySelectorAll("[data-jump-swarm]").forEach((row) => {
    row.addEventListener("click", () => {
      const sId = row.getAttribute("data-jump-swarm");
      const wName = row.getAttribute("data-jump-worker");
      state.topView = "swarm";
      state.viewMode = "worker";
      state.selectedSwarmId = sId;
      state.userPinnedSwarm = true;
      state.selectedWorker = wName;
      state.selectedTurn = null;
      state.workerDetail = null;
      void refreshState();
    });
  });

  document.getElementById("swarm-select")?.addEventListener("change", (e) => {
    state.selectedSwarmId = e.target.value || null;
    state.userPinnedSwarm = true;
    state.selectedWorker = null;
    state.selectedTurn = null;
    state.workerDetail = null;
    state.selectedArtifactId = null;
    state.artifactPages = null;
    state.confirmKillAllUntil = 0;
    state.viewMode = "worker";
    void refreshState();
  });

  document.getElementById("turn-select")?.addEventListener("change", (e) => {
    const val = Number.parseInt(e.target.value, 10);
    state.selectedTurn = Number.isInteger(val) ? val : null;
    void loadWorkerDetail(true);
  });

  document.querySelectorAll("[data-view-mode]").forEach((el) => {
    el.addEventListener("click", () => {
      state.viewMode = el.getAttribute("data-view-mode");
      render();
    });
  });

  document.querySelectorAll("[data-open-artifact]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const aid = btn.getAttribute("data-open-artifact");
      state.topView = "swarm";
      state.viewMode = "artifacts";
      void loadArtifact(aid, { append: false });
    });
  });

  document.getElementById("btn-load-more-art")?.addEventListener("click", () => {
    if (state.selectedArtifactId) {
      void loadArtifact(state.selectedArtifactId, { append: true });
    }
  });

  document.querySelectorAll("[data-worker]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-kill-worker]")) return;
      const name = el.getAttribute("data-worker");
      state.viewMode = "worker";
      if (state.selectedWorker !== name) {
        state.selectedWorker = name;
        state.selectedTurn = null;
        state.workerDetail = null;
      }
      render();
      void loadWorkerDetail(true);
    });
  });

  document.querySelectorAll("[data-kill-worker]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const name = btn.getAttribute("data-kill-worker");
      if (name) void handleKillWorker(name, false);
    });
  });

  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTab = btn.getAttribute("data-tab");
      render();
    });
  });

  document.getElementById("btn-toggle-md")?.addEventListener("click", () => {
    state.showRawOutput = !state.showRawOutput;
    render();
  });

  document.getElementById("btn-toggle-raw")?.addEventListener("click", () => {
    state.showRawEvents = !state.showRawEvents;
    render();
  });
}

document.getElementById("composer-btn")?.addEventListener("click", () => void submitComposer());
document.getElementById("composer-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submitComposer();
  }
});

function createAppInstance(gen) {
  const inst = new App({ name: "Codex Swarm", version: "0.3.0" }, {});
  inst.ontoolinput = ({ arguments: args }) => {
    if (gen !== connectGen) return;
    if (args?.swarmId) {
      stateReqSeq++;
      detailReqSeq++;
      state.selectedSwarmId = args.swarmId;
      state.selectedWorker = null;
      state.selectedTurn = null;
      state.workerDetail = null;
      state.selectedArtifactId = null;
      state.artifactPages = null;
      state.confirmKillAllUntil = 0;
    }
  };
  inst.ontoolresult = (result) => {
    if (gen !== connectGen) return;
    stateReqSeq++;
    detailReqSeq++;
    if (result?.isError) {
      state.error = result?.content?.[0]?.text || "工具调用返回错误";
      render();
      return;
    }
    if (result?.structuredContent) {
      ingestState(result.structuredContent, { fromHost: true });
      render();
      if (state.topView === "swarm" && state.viewMode === "worker" && state.selectedWorker) {
        void loadWorkerDetail(true);
      }
      schedulePoll();
    }
  };
  inst.onhostcontextchanged = (ctx) => {
    if (gen !== connectGen) return;
    applyTheme(ctx);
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
    applyTheme(app.getHostContext());
    if (!state.data && state.canCallServer) {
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
