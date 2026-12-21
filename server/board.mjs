import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_NAMES = new Set(["all", "coordinator", "system", "monitor"]);

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MENTION_RE = /(?<![A-Za-z0-9_.-])@(#?)([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
const TRANSCRIPT_CACHE_MAX = 240;
let tmpCounter = 0;

const nowIso = () => new Date().toISOString();
export const defaultUsage = () => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });
const mainChannel = (ts) => ({
  name: "main", topic: "Swarm-wide announcements, decisions, and cross-area coordination",
  creator: "coordinator", fromSeq: null, createdAt: ts, archived: false, archivedAt: null,
});
const mentionsDirect = (m, member) =>
  m.all || m.members.includes(member.name) || Boolean(member.group && m.members.includes(member.group));

export function validateName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`Invalid member name "${name}".`);
  if (RESERVED_NAMES.has(name) || name.startsWith("coordinator-")) throw new Error(`Member name "${name}" is reserved.`);
  return name;
}

export function validateChannel(channel) {
  if (typeof channel !== "string" || !CHANNEL_RE.test(channel)) throw new Error(`Invalid channel name "${channel}".`);
  return channel;
}

export function parseMentions(text) {
  const members = new Set(), channels = new Set();
  let all = false;
  if (typeof text === "string" && text) {
    MENTION_RE.lastIndex = 0;
    for (let m; (m = MENTION_RE.exec(text)) !== null; ) {
      const token = m[2].toLowerCase();
      if (m[1] === "#") { if (token === "main") throw new Error("Cannot mention @#main; use @all instead."); channels.add(token); }
      else if (token === "all") all = true;
      else members.add(token);
    }
  }
  return { all, members: [...members], channels: [...channels] };
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

const readJsonSafe = (filePath) => { try { return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null; } catch { return null; } };

function readJsonlText(text) {
  const items = [];
  for (const line of String(text || "").split(/\r?\n/)) if (line.trim()) try { items.push(JSON.parse(line)); } catch {}
  return items;
}

function readJsonlMaybeGz(filePath) {
  if (fs.existsSync(filePath)) return readJsonlText(fs.readFileSync(filePath, "utf8"));
  const gzPath = `${filePath}.gz`;
  if (fs.existsSync(gzPath)) {
    try { return readJsonlText(zlib.gunzipSync(fs.readFileSync(gzPath)).toString("utf8")); } catch { return []; }
  }
  return [];
}

function readJsonlTailMaybeGz(filePath, maxTailBytes = 512 * 1024) {
  if (fs.existsSync(filePath)) {
    const st = fs.statSync(filePath);
    if (st.size <= maxTailBytes) return readJsonlText(fs.readFileSync(filePath, "utf8"));
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxTailBytes);
      const read = fs.readSync(fd, buf, 0, maxTailBytes, st.size - maxTailBytes);
      const raw = buf.toString("utf8", 0, read);
      const firstNl = raw.indexOf("\n");
      return readJsonlText(firstNl >= 0 ? raw.slice(firstNl + 1) : raw);
    } finally {
      fs.closeSync(fd);
    }
  }
  return readJsonlMaybeGz(filePath);
}

function appendJsonl(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // If previously archived to .gz, transparently hydrate back before appending.
  const gzPath = `${filePath}.gz`;
  if (!fs.existsSync(filePath) && fs.existsSync(gzPath)) {
    try {
      const raw = zlib.gunzipSync(fs.readFileSync(gzPath));
      fs.writeFileSync(filePath, raw);
      fs.unlinkSync(gzPath);
    } catch { /* ignore */ }
  }
  fs.appendFileSync(filePath, JSON.stringify(value) + "\n", "utf8");
}

function buildMember(spec, channels, ts) {
  const isCoord = spec.role === "coordinator", readSeq = Number.isInteger(spec.read_seq) ? spec.read_seq : 0;
  return {
    name: spec.name, role: spec.role || "worker", label: spec.label ?? null, group: spec.group ?? null,
    harness: spec.harness || "codex",
    addedBy: spec.addedBy ?? (isCoord ? null : "coordinator"), forkParent: spec.forkParent ?? null,
    threadId: spec.threadId ?? null, threadPendingDelete: Boolean(spec.threadPendingDelete),
    state: spec.state || "waiting", killed: Boolean(spec.killed), model: spec.model ?? null,
    resolvedModel: spec.resolvedModel ?? null, effort: spec.effort ?? null,
    pure: Boolean(spec.pure), backend: spec.backend || (spec.pure ? "exec" : "app-server"),
    autoWorktree: Boolean(spec.autoWorktree), allowSharedCheckout: Boolean(spec.allowSharedCheckout),
    sandbox: spec.sandbox || (isCoord ? "danger-full-access" : "read-only"), channels, workspace: spec.workspace ?? null,
    read_seq: readSeq, last_post_seq: Number.isInteger(spec.last_post_seq) ? spec.last_post_seq : 0,
    last_post_time: spec.last_post_time ?? null, parked_on: spec.parked_on ?? { mode: "mentions", since: readSeq },
    turns: spec.turns ?? 0, peerWakeStreak: spec.peerWakeStreak ?? 0,
    usage: spec.usage ? { ...defaultUsage(), ...spec.usage } : defaultUsage(),
    usageReported: Boolean(spec.usageReported || (spec.usage && (spec.usage.inputTokens > 0 || spec.usage.outputTokens > 0 || spec.usage.totalTokens > 0))),
    usageComplete: spec.usageComplete ?? false,
    lastActivity: spec.lastActivity ?? null, lastProgressAt: spec.lastProgressAt ?? null,
    queueReason: spec.queueReason ?? null, lastError: spec.lastError ?? null,
    retrying: Boolean(spec.retrying), retryCount: spec.retryCount ?? 0, nextRetryAt: spec.nextRetryAt ?? null,
    createdAt: spec.createdAt || ts, killedAt: spec.killedAt ?? null,
  };
}

function stripChannelHash(ch) {
  return typeof ch === "string" ? ch.trim().replace(/^#+/, "") : ch;
}

function normalizeChannels(session, rawChannels, { checkArchived = true } = {}) {
  const out = ["main"];
  for (const rawCh of Array.isArray(rawChannels) ? rawChannels : []) {
    const ch = stripChannelHash(rawCh);
    if (ch === "main") continue;
    validateChannel(ch);
    const rec = session.channels[ch];
    if (!rec) throw new Error(`Channel "#${ch}" does not exist.`);
    if (checkArchived && rec.archived) throw new Error(`Channel "#${ch}" is archived.`);
    if (!out.includes(ch)) out.push(ch);
  }
  return out;
}

const defaultCoordinator = (ts) => buildMember({ name: "coordinator", role: "coordinator", label: "Coordinator" }, ["main"], ts);

export class BoardStore extends EventEmitter {
  constructor(dataDir, { normalizeOnLoad = true } = {}) {
    super();
    this.dataDir = path.resolve(dataDir);
    this.swarmsDir = path.join(this.dataDir, "swarms");
    this.contextsDir = path.join(this.dataDir, "contexts");
    this.activeFile = path.join(this.dataDir, "active.json");
    this.normalizeOnLoad = normalizeOnLoad;
    this.sessions = new Map();
    this.activeSwarmId = null;
    fs.mkdirSync(this.swarmsDir, { recursive: true });
    this.#loadFromDisk();
  }

  #save(session, file, value) { writeJsonAtomic(path.join(session.dir, file), value); }
  #requireChannel(session, ch) {
    const rec = session.channels[ch];
    if (!rec) throw new Error(`Channel "#${ch}" does not exist.`);
    return rec;
  }

  contextFilePath(contextId) {
    const hash = crypto.createHash("sha256").update(String(contextId)).digest("hex").slice(0, 32);
    return path.join(this.contextsDir, `${hash}.json`);
  }

  getContextSwarmId(contextId) {
    if (typeof contextId !== "string" || !contextId.trim()) return null;
    const ctx = readJsonSafe(this.contextFilePath(contextId));
    if (ctx?.swarmId && this.sessions.has(ctx.swarmId)) return ctx.swarmId;
    return null;
  }

  setContextSwarmId(contextId, swarmId, cwd = null) {
    if (typeof contextId !== "string" || !contextId.trim() || !swarmId) return;
    writeJsonAtomic(this.contextFilePath(contextId), {
      schemaVersion: 1,
      contextId: String(contextId),
      swarmId,
      cwd: cwd || null,
      updatedAt: nowIso(),
    });
  }

  #cleanupContextBindings(swarmId) {
    if (!fs.existsSync(this.contextsDir)) return;
    for (const f of fs.readdirSync(this.contextsDir)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(this.contextsDir, f);
      const ctx = readJsonSafe(full);
      if (ctx?.swarmId === swarmId) {
        try { fs.unlinkSync(full); } catch {}
      }
    }
  }

  #loadFromDisk() {
    const active = readJsonSafe(this.activeFile);
    const savedId = typeof active?.swarmId === "string" ? active.swarmId : typeof active?.latestSwarmId === "string" ? active.latestSwarmId : null;
    if (savedId) this.activeSwarmId = savedId;
    for (const entry of fs.readdirSync(this.swarmsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.swarmsDir, entry.name), read = (f) => readJsonSafe(path.join(dir, f));
      const meta = read("meta.json");
      if (!meta || typeof meta.swarmId !== "string") continue;
      const ts = meta.createdAt || nowIso(), channels = read("channels.json") || {}, members = read("members.json") || {};
      channels.main ??= mainChannel(ts);
      let dirty = !members.coordinator;
      members.coordinator ??= defaultCoordinator(ts);
      for (const m of Object.values(members)) {
        if (!Array.isArray(m.channels) || !m.channels.includes("main")) {
          m.channels = ["main", ...(Array.isArray(m.channels) ? m.channels.filter((c) => c !== "main") : [])];
          dirty = true;
        }
        if (this.normalizeOnLoad && !m.killed && (m.state === "working" || m.retrying)) {
          Object.assign(m, { state: m.state === "working" ? "stopped" : m.state, retrying: false, nextRetryAt: null, queueReason: null });
          dirty = true;
        }
      }
      if (this.normalizeOnLoad && dirty) writeJsonAtomic(path.join(dir, "members.json"), members);
      const posts = readJsonlMaybeGz(path.join(dir, "board.jsonl"));
      const head = posts.reduce((max, p) => Math.max(max, Number(p.seq) || 0), 0);
      this.sessions.set(meta.swarmId, { swarmId: meta.swarmId, dir, meta, channels, members, posts, head, transcripts: new Map() });
    }
    if (this.activeSwarmId && !this.sessions.has(this.activeSwarmId)) this.activeSwarmId = null;
  }

  syncSwarmFromDisk(swarmId) {
    const session = this.resolveSwarm(swarmId), read = (f) => readJsonSafe(path.join(session.dir, f));
    const meta = read("meta.json"), channels = read("channels.json"), members = read("members.json");
    if (meta && typeof meta.swarmId === "string") session.meta = meta;
    if (channels && typeof channels === "object") session.channels = { main: session.channels.main, ...channels };
    if (members && typeof members === "object") session.members = { coordinator: session.members.coordinator, ...members };
    const newPosts = readJsonlMaybeGz(path.join(session.dir, "board.jsonl")).filter((p) => Number(p.seq) > session.head).sort((a, b) => a.seq - b.seq);
    for (const post of newPosts) { session.posts.push(post); session.head = post.seq; }
    for (const post of newPosts) this.emit("post", { swarmId: session.swarmId, post });
    return newPosts;
  }

  getActiveSwarmId(contextId = null) {
    if (contextId !== null && contextId !== undefined) {
      return this.getContextSwarmId(contextId);
    }
    if (this.activeSwarmId && this.sessions.has(this.activeSwarmId)) return this.activeSwarmId;
    let latest = null;
    for (const s of this.sessions.values()) if (!latest || (s.meta.updatedAt || "") > (latest.meta.updatedAt || "")) latest = s;
    return latest?.swarmId ?? null;
  }

  setActiveSwarmId(swarmId, { contextId = null, cwd = null } = {}) {
    if (!this.sessions.has(swarmId)) throw new Error(`Swarm "${swarmId}" not found.`);
    if (typeof contextId === "string" && contextId.trim()) {
      this.setContextSwarmId(contextId, swarmId, cwd);
    }
    this.activeSwarmId = swarmId;
    writeJsonAtomic(this.activeFile, { swarmId, latestSwarmId: swarmId, updatedAt: nowIso() });
    return swarmId;
  }

  deleteSwarm(swarmId) {
    const session = this.resolveSwarm(swarmId);
    const id = session.swarmId;
    this.sessions.delete(id);
    this.#cleanupContextBindings(id);
    try { fs.rmSync(session.dir, { recursive: true, force: true }); } catch {}
    if (this.activeSwarmId === id) {
      const next = this.getActiveSwarmId();
      this.activeSwarmId = next;
      if (next) writeJsonAtomic(this.activeFile, { swarmId: next, latestSwarmId: next, updatedAt: nowIso() });
      else try { fs.rmSync(this.activeFile, { force: true }); } catch {}
    }
    this.emit("swarm", { action: "deleted", swarmId: id });
    return { deleted: id, nextActiveSwarmId: this.getActiveSwarmId() };
  }

  listSwarms() {
    const activeId = this.getActiveSwarmId();
    return [...this.sessions.values()].sort((a, b) => {
      const aRun = Object.values(a.members).some((m) => m.role !== "coordinator" && !m.killed && m.state === "working");
      const bRun = Object.values(b.members).some((m) => m.role !== "coordinator" && !m.killed && m.state === "working");
      if (aRun !== bRun) return bRun ? 1 : -1;
      return (b.meta.updatedAt || "").localeCompare(a.meta.updatedAt || "");
    }).map((s) => {
      const workers = Object.values(s.members).filter((m) => m.role !== "coordinator"), live = workers.filter((m) => !m.killed);
      return {
        swarmId: s.swarmId, title: s.meta.title, cwd: s.meta.cwd, contextId: s.meta.contextId ?? null,
        defaultHarness: s.meta.defaultHarness || "codex",
        defaultPure: Boolean(s.meta.defaultPure),
        createdAt: s.meta.createdAt, updatedAt: s.meta.updatedAt, doneAt: s.meta.doneAt,
        head: s.head, memberCount: workers.length, liveCount: live.length,
        workingCount: live.filter((m) => m.state === "working").length,
        channelCount: Object.keys(s.channels).length, active: s.swarmId === activeId,
      };
    });
  }

  /**
   * Strict dashboard/view swarm selector — preserves empty-string identifiers and NEVER
   * silently falls back to another conversation's swarm when contextId is unbound or swarmId is missing.
   */
  selectSwarm({ swarmId = undefined, contextId = undefined } = {}) {
    const hasExplicit = swarmId !== undefined && swarmId !== null;
    const hasContext = contextId !== undefined && contextId !== null;
    const contextSwarmId = hasContext ? this.getContextSwarmId(contextId) : null;
    if (hasExplicit) {
      const session = this.sessions.get(swarmId) || null;
      return {
        session,
        selectionSource: session ? "explicit" : "explicit_missing",
        selectionError: session ? null : "SWARM_NOT_FOUND",
        requestedSwarmId: swarmId,
        contextId: hasContext ? contextId : null,
        contextSwarmId,
      };
    }
    if (hasContext) {
      const session = contextSwarmId ? this.sessions.get(contextSwarmId) || null : null;
      return {
        session,
        selectionSource: session ? "context" : "context_unbound",
        selectionError: null,
        requestedSwarmId: null,
        contextId,
        contextSwarmId,
      };
    }
    const activeId = this.getActiveSwarmId();
    const session = activeId ? this.sessions.get(activeId) || null : null;
    const selectionSource = !session ? "empty" : session.swarmId === this.activeSwarmId ? "global_active" : "latest";
    return {
      session,
      selectionSource,
      selectionError: null,
      requestedSwarmId: null,
      contextId: null,
      contextSwarmId: null,
    };
  }

  resolveSwarm(swarmId, { contextId = null } = {}) {
    if (swarmId !== undefined && swarmId !== null) {
      if (this.sessions.has(swarmId)) return this.sessions.get(swarmId);
      throw Object.assign(new Error(`Swarm "${swarmId}" not found.`), { code: "SWARM_NOT_FOUND" });
    }
    if (contextId !== null && contextId !== undefined) {
      const ctxId = this.getContextSwarmId(contextId);
      if (ctxId && this.sessions.has(ctxId)) return this.sessions.get(ctxId);
      throw Object.assign(
        new Error(`No Codex swarm bound to context "${contextId}". Call codex_swarm(action:"title") or pass an explicit swarmId.`),
        { code: "CONTEXT_UNBOUND" }
      );
    }
    const id = this.getActiveSwarmId();
    if (!id || !this.sessions.has(id)) throw new Error("No active swarm exists.");
    return this.sessions.get(id);
  }

  createOrRenameSwarm(opts = {}) {
    const { swarmId, title, cwd, contextId = null, newSwarm = false } = opts, ts = nowIso();
    const currentId = !newSwarm ? (swarmId !== undefined && swarmId !== null ? swarmId : this.getActiveSwarmId(contextId)) : null;
    if (currentId !== null && currentId !== undefined && !this.sessions.has(currentId)) {
      throw Object.assign(new Error(`Swarm "${currentId}" not found.`), { code: "SWARM_NOT_FOUND" });
    }
    let session = currentId ? this.sessions.get(currentId) : null;
    if (!session) {
      let id = swarmId;
      if (id && (typeof id !== "string" || !SWARM_ID_RE.test(id))) throw new Error(`Invalid swarmId "${id}".`);
      if (id && this.sessions.has(id)) throw new Error(`Swarm "${id}" already exists.`);
      while (!id || this.sessions.has(id)) id = `sw-${crypto.randomBytes(4).toString("hex")}`;
      const dir = path.join(this.swarmsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      const meta = {
        schemaVersion: 7, swarmId: id, title: "Untitled swarm", cwd: process.cwd(),
        contextId: typeof contextId === "string" && contextId.trim() ? contextId : null,
        defaultHarness: "codex", defaultModel: null, defaultEffort: "medium", defaultPure: false, quotaTier: null,
        createdAt: ts, updatedAt: ts, doneAt: null, planPath: null,
      };
      const channels = { main: mainChannel(ts) }, members = { coordinator: defaultCoordinator(ts) };
      session = { swarmId: id, dir, meta, channels, members, posts: [], head: 0, transcripts: new Map() };
      this.#save(session, "channels.json", channels);
      this.#save(session, "members.json", members);
      this.sessions.set(id, session);
    }
    if (typeof title === "string" && title.trim()) session.meta.title = title.trim();
    if (typeof cwd === "string" && cwd.trim()) session.meta.cwd = path.resolve(cwd);
    if (typeof contextId === "string" && contextId.trim()) session.meta.contextId = contextId;
    for (const k of ["quotaTier", "defaultHarness", "defaultModel", "defaultEffort", "defaultPure", "planPath"]) {
      if (opts[k] !== undefined) session.meta[k] = opts[k];
    }
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.setActiveSwarmId(session.swarmId, { contextId: session.meta.contextId, cwd: session.meta.cwd });
    this.emit("swarm", { swarmId: session.swarmId, created: !currentId, meta: session.meta });
    return session;
  }

  createChannel(swarmId, { channel, topic = "", fromSeq = null, creator = "coordinator" }) {
    const session = this.resolveSwarm(swarmId);
    validateChannel(channel);
    if (session.channels[channel]) throw new Error(`Channel "#${channel}" already exists.`);
    if (fromSeq != null && (!Number.isInteger(fromSeq) || fromSeq < 1)) throw new Error("fromSeq must be a positive integer.");
    const record = { name: channel, topic: typeof topic === "string" ? topic.trim() : "", creator: creator || "coordinator", fromSeq: fromSeq ?? null, createdAt: nowIso(), archived: false, archivedAt: null };
    session.channels[channel] = record;
    this.#save(session, "channels.json", session.channels);
    this.emit("channel", { swarmId: session.swarmId, op: "create", channel: record });
    return record;
  }

  listChannels(swarmId) {
    const session = this.resolveSwarm(swarmId), live = Object.values(session.members).filter((m) => !m.killed), counts = new Map();
    for (const p of session.posts) counts.set(p.channel, (counts.get(p.channel) || 0) + 1);
    return Object.values(session.channels)
      .sort((a, b) => (a.name === "main" ? -1 : b.name === "main" ? 1 : a.name.localeCompare(b.name)))
      .map((ch) => ({
        ...ch, fromSeq: ch.fromSeq ?? null, archived: Boolean(ch.archived), archivedAt: ch.archivedAt ?? null,
        subscriberCount: live.filter((m) => m.channels.includes(ch.name)).length, postCount: counts.get(ch.name) || 0,
      }));
  }

  #setSubscription(swarmId, { channel, name }, subscribe) {
    const session = this.resolveSwarm(swarmId);
    if (!subscribe && channel === "main") throw new Error("Cannot unsubscribe from #main.");
    const ch = this.#requireChannel(session, channel);
    if (subscribe && ch.archived) throw new Error(`Channel "#${channel}" is archived.`);
    const member = session.members[name];
    if (!member || member.killed) throw new Error(`Live member "@${name}" not found.`);
    const idx = member.channels.indexOf(channel);
    if (subscribe && idx === -1) { member.channels.push(channel); this.#save(session, "members.json", session.members); }
    else if (!subscribe && idx !== -1) { member.channels.splice(idx, 1); this.#save(session, "members.json", session.members); }
    this.emit("channel", { swarmId: session.swarmId, op: subscribe ? "subscribe" : "unsubscribe", channel, name });
    return { channel, name, channels: [...member.channels] };
  }

  subscribeChannel(swarmId, args) { return this.#setSubscription(swarmId, args, true); }
  unsubscribeChannel(swarmId, args) { return this.#setSubscription(swarmId, args, false); }

  archiveChannel(swarmId, { channel }) {
    const session = this.resolveSwarm(swarmId);
    if (channel === "main") throw new Error("Cannot archive #main.");
    const ch = this.#requireChannel(session, channel);
    if (!ch.archived) {
      Object.assign(ch, { archived: true, archivedAt: nowIso() });
      this.#save(session, "channels.json", session.channels);
      this.emit("channel", { swarmId: session.swarmId, op: "archive", channel: ch });
    }
    return ch;
  }

  addMemberRecord(swarmId, member) {
    const session = this.resolveSwarm(swarmId);
    if (!member || typeof member !== "object") throw new Error("Member descriptor is required.");
    if (member.name !== "coordinator") validateName(member.name);
    if (session.members[member.name]) throw new Error(`Member "@${member.name}" already exists in this swarm.`);
    const ts = member.createdAt || nowIso();
    const record = buildMember(member, normalizeChannels(session, member.channels), ts);
    session.members[record.name] = record;
    session.meta.updatedAt = ts;
    this.#save(session, "members.json", session.members);
    this.#save(session, "meta.json", session.meta);
    this.emit("member", { swarmId: session.swarmId, op: "add", member: record });
    return record;
  }

  updateMember(swarmId, name, patch) {
    const session = this.resolveSwarm(swarmId);
    const member = session.members[name];
    if (!member) throw new Error(`Member "@${name}" not found.`);
    const { name: _ignored, ...next } = patch || {};
    if (next.channels !== undefined) next.channels = normalizeChannels(session, next.channels, { checkArchived: false });
    if (next.usage) {
      next.usage = { ...defaultUsage(), ...member.usage, ...next.usage };
      if (next.usage.inputTokens > 0 || next.usage.outputTokens > 0 || next.usage.totalTokens > 0) {
        next.usageReported = true;
      }
    }
    Object.assign(member, next);
    this.#save(session, "members.json", session.members);
    this.emit("member", { swarmId: session.swarmId, op: "update", member });
    return member;
  }

  appendPost(swarmId, { agent = "coordinator", channel = "main", text, kind = "post", autoPosted = false }) {
    const session = this.resolveSwarm(swarmId);
    if (typeof text !== "string" || !text.trim()) throw new Error("Post text cannot be empty.");
    const chName = stripChannelHash(channel) || "main";
    if (this.#requireChannel(session, chName).archived) throw new Error(`Channel "#${chName}" is archived; no more posts allowed.`);
    const mentions = parseMentions(text), seq = ++session.head, ts = nowIso();
    const post = { seq, ts, agent, channel: chName, text, kind, autoPosted: Boolean(autoPosted), mentions };
    appendJsonl(path.join(session.dir, "board.jsonl"), post);
    session.posts.push(post);
    const sender = session.members[agent];
    if (sender) {
      Object.assign(sender, { last_post_seq: seq, last_post_time: ts });
      if ((sender.read_seq || 0) >= seq - 1) sender.read_seq = seq;
      this.#save(session, "members.json", session.members);
    }
    const hasMention = mentions.all || mentions.members.length > 0 || mentions.channels.length > 0;
    if (agent === "coordinator" && /^\[done\](?:\s|$)/i.test(text.trim()) && !hasMention) session.meta.doneAt = ts;
    else if (session.meta.doneAt && kind !== "stall") session.meta.doneAt = null;
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.emit("post", { swarmId: session.swarmId, post });
    return post;
  }

  isPostVisibleTo(sessionOrId, memberName, post) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    if (memberName === "coordinator" || memberName === "monitor") return true;
    const member = session.members[memberName];
    if (!member) return post.channel === "main";
    if (post.channel === "main" || post.agent === memberName || member.channels.includes(post.channel)) return true;
    const m = post.mentions || { all: false, members: [], channels: [] };
    return mentionsDirect(m, member) || m.channels.some((ch) => session.channels[ch] && !session.channels[ch].archived && member.channels.includes(ch));
  }

  doesPostWakeMember(sessionOrId, memberOrName, post, { mentionsOnly = true } = {}) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    const member = typeof memberOrName === "string" ? session.members[memberOrName] : memberOrName;
    if (!member || member.killed || post.agent === member.name) return false;
    const m = post.mentions || { all: false, members: [], channels: [] };
    const activeChannels = m.channels.filter((ch) => session.channels[ch] && !session.channels[ch].archived);
    if (member.role === "coordinator" || member.name === "coordinator") {
      return !mentionsOnly || m.all || m.members.includes("coordinator") || activeChannels.length > 0;
    }
    return mentionsDirect(m, member) || activeChannels.some((ch) => member.channels.includes(ch)) ||
      (!mentionsOnly && this.isPostVisibleTo(session, member.name, post));
  }

  readPosts(swarmId, { viewer = "coordinator", since, seqs, limit = 20, channel } = {}) {
    const session = this.resolveSwarm(swarmId);
    const chFilter = channel && channel !== "*" ? stripChannelHash(channel) : channel;
    if (chFilter && chFilter !== "*") this.#requireChannel(session, chFilter);
    const cap = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 20));
    const inScope = (p) => (chFilter === "*" ? true : chFilter ? p.channel === chFilter : this.isPostVisibleTo(session, viewer, p));
    let messages, hasMore = false;
    if (Array.isArray(seqs) && seqs.length > 0) {
      const wanted = new Set(seqs.map(Number).filter((n) => Number.isInteger(n) && n > 0));
      messages = session.posts.filter((p) => wanted.has(p.seq) && (!chFilter || chFilter === "*" || p.channel === chFilter));
    } else {
      const hasSince = since !== undefined && since !== null, after = hasSince ? Number(since) : -1;
      if (hasSince && (!Number.isInteger(after) || after < 0)) throw new Error("since must be a non-negative integer.");
      const filtered = session.posts.filter((p) => (!hasSince || p.seq > after) && inScope(p));
      hasMore = filtered.length > cap;
      messages = hasSince ? filtered.slice(0, cap) : filtered.slice(-cap);
    }
    const isUnfiltered = !(Array.isArray(seqs) && seqs.length) && (!chFilter || chFilter === "*");
    const reader = session.members[viewer];
    if (isUnfiltered && reader && messages.length && messages[messages.length - 1].seq > (reader.read_seq || 0)) {
      reader.read_seq = messages[messages.length - 1].seq;
      this.#save(session, "members.json", session.members);
    }
    return { swarmId: session.swarmId, head: session.head, messages, hasMore };
  }

  getStatusTable(swarmId) {
    const session = this.resolveSwarm(swarmId);
    const all = Object.values(session.members);
    const live = all.filter((m) => !m.killed)
      .sort((a, b) => (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : (a.createdAt || "").localeCompare(b.createdAt || "")));
    return {
      swarmId: session.swarmId, title: session.meta.title, head: session.head, doneAt: session.meta.doneAt,
      killedCount: all.length - live.length, channels: this.listChannels(session.swarmId),
      members: live.map(({ threadId: _t, threadPendingDelete: _p, killed: _k, killedAt: _ka, ...m }) => ({
        ...m, channels: [...m.channels], parked_on: m.parked_on ? { ...m.parked_on } : null,
      })),
    };
  }

  loadPlan(swarmId) {
    const session = this.resolveSwarm(swarmId), isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
    const raw = readJsonSafe(session.meta.planPath || path.join(session.dir, "plan.json"));
    if (!isObj(raw)) return null;
    const g = raw.goal;
    const goal = typeof g === "string" && g.trim() ? { title: g.trim(), line: "" }
      : isObj(g) && typeof g.title === "string" && g.title.trim() ? { title: g.title.trim(), line: typeof g.line === "string" ? g.line.trim() : "" } : null;
    if (!goal || !isObj(raw.tasks) || !Array.isArray(raw.threads)) return null;
    if (raw.threads.some((t) => !isObj(t) || typeof t.title !== "string" || !Array.isArray(t.tasks))) return null;
    return {
      goal, tasks: Object.fromEntries(Object.entries(raw.tasks).filter(([, v]) => typeof v === "string")),
      threads: raw.threads.map((t, i) => ({ id: typeof t.id === "string" ? t.id : `thread-${i + 1}`, title: t.title, goal: typeof t.goal === "string" ? t.goal : "", tasks: t.tasks.filter((x) => typeof x === "string") })),
    };
  }

  transcriptFilePath(swarmId, workerName) {
    const session = this.resolveSwarm(swarmId);
    if (workerName !== "coordinator" && !NAME_RE.test(workerName)) throw new Error(`Invalid transcript worker name "${workerName}".`);
    return path.join(session.dir, "transcripts", `${workerName}.jsonl`);
  }

  appendTranscript(swarmId, workerName, entry) {
    const session = this.resolveSwarm(swarmId), filePath = this.transcriptFilePath(swarmId, workerName);
    const body = entry && typeof entry === "object" ? entry : { text: String(entry ?? "") };
    const record = { ...body, ts: body.ts || nowIso() };
    appendJsonl(filePath, record);
    const cache = session.transcripts.get(workerName);
    if (!cache) session.transcripts.set(workerName, readJsonlTailMaybeGz(filePath).slice(-TRANSCRIPT_CACHE_MAX));
    else { cache.push(record); if (cache.length > TRANSCRIPT_CACHE_MAX) cache.splice(0, cache.length - TRANSCRIPT_CACHE_MAX); }
    this.emit("transcript", { swarmId: session.swarmId, workerName, entry: record });
    return record;
  }

  readTranscript(swarmId, workerName, limit = 120) {
    const session = this.resolveSwarm(swarmId), filePath = this.transcriptFilePath(swarmId, workerName);
    const cap = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 120));
    const cache = session.transcripts.get(workerName);
    if (cache && (cap <= TRANSCRIPT_CACHE_MAX || cache.length < TRANSCRIPT_CACHE_MAX)) return cache.slice(-cap);
    const loaded = readJsonlTailMaybeGz(filePath);
    session.transcripts.set(workerName, loaded.slice(-TRANSCRIPT_CACHE_MAX));
    return loaded.slice(-cap);
  }
}
