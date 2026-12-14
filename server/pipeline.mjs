import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendBoardPost,
  listWorkers,
  readJsonSafe,
  resolveSwarm,
  spawnWorkers,
  swarmDir,
  validateWorkerName,
  withFileLock,
  writeJsonAtomic,
} from "./swarm-core.mjs";

const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function nowIso() {
  return new Date().toISOString();
}

function makePipelineId() {
  return `pipe-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
}

export function pipelinesDir(dataDir, swarmId) {
  return path.join(swarmDir(dataDir, swarmId), "pipelines");
}

export function pipelinePath(dataDir, swarmId, pipelineId) {
  return path.join(pipelinesDir(dataDir, swarmId), `${pipelineId}.json`);
}

function validateDag(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error("Pipeline requires a non-empty 'nodes' array.");
  }
  if (nodes.length > 48) {
    throw new Error("Pipeline exceeds maximum of 48 nodes.");
  }

  const byId = new Map();
  const workerNames = new Set();

  for (const n of nodes) {
    if (!n || typeof n !== "object") throw new Error("Each pipeline node must be an object.");
    if (typeof n.id !== "string" || !NODE_ID_RE.test(n.id)) {
      throw new Error(`Invalid node id "${n.id}". Use lowercase [a-z0-9_-].`);
    }
    if (byId.has(n.id)) {
      throw new Error(`Duplicate pipeline node id "${n.id}".`);
    }
    const wName = n.name || n.id;
    validateWorkerName(wName);
    if (workerNames.has(wName)) {
      throw new Error(`Duplicate worker name "${wName}" in pipeline.`);
    }
    if (!n.brief || !String(n.brief).trim()) {
      throw new Error(`Pipeline node "${n.id}" is missing required 'brief'.`);
    }
    workerNames.add(wName);
    byId.set(n.id, n);
  }

  // Check dependency existence & acyclicity via Kahn's algorithm
  const inDegree = new Map();
  const adj = new Map();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const n of nodes) {
    const deps = Array.isArray(n.dependsOn) ? n.dependsOn : [];
    for (const d of deps) {
      if (!byId.has(d)) {
        throw new Error(`Pipeline node "${n.id}" depends on unknown node "${d}".`);
      }
      if (d === n.id) {
        throw new Error(`Pipeline node "${n.id}" cannot depend on itself.`);
      }
      adj.get(d).push(n.id);
      inDegree.set(n.id, inDegree.get(n.id) + 1);
    }
  }

  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited++;
    for (const nxt of adj.get(cur)) {
      const nextDeg = inDegree.get(nxt) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (visited !== nodes.length) {
    throw new Error("Pipeline contains a dependency cycle.");
  }
}

export function listPipelines(dataDir, swarmId) {
  const dir = pipelinesDir(dataDir, swarmId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJsonSafe(path.join(dir, f)))
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

export function getPipeline(dataDir, swarmId, pipelineId) {
  const p = readJsonSafe(pipelinePath(dataDir, swarmId, pipelineId));
  if (!p) throw new Error(`Pipeline "${pipelineId}" not found in swarm "${swarmId}".`);
  return p;
}

function summarizePipelineStatus(pipeline) {
  const counts = {
    pending: 0,
    ready: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    blocked: 0,
    cancelled: 0,
  };
  for (const n of pipeline.nodes) {
    counts[n.state] = (counts[n.state] || 0) + 1;
  }
  let overall = "running";
  if (counts.running === 0 && counts.ready === 0 && counts.pending === 0) {
    if (counts.failed > 0 || counts.blocked > 0) overall = "failed";
    else if (counts.cancelled > 0 && counts.succeeded === 0) overall = "cancelled";
    else overall = "completed";
  }
  return { overall, counts };
}

/**
 * Reconcile pipeline node states against actual worker meta.json and launch any ready nodes
 * within the global 24-worker concurrency budget. Idempotent and safe under cross-process lock.
 */
export function tickPipeline(dataDir, swarmId, pipelineId) {
  const pFile = pipelinePath(dataDir, swarmId, pipelineId);
  const lockPath = path.join(pipelinesDir(dataDir, swarmId), `.${pipelineId}.lock`);
  if (!fs.existsSync(pFile)) return null;

  return withFileLock(lockPath, () => {
    const pipeline = readJsonSafe(pFile);
    if (!pipeline) return null;

    const workersByName = new Map(
      listWorkers(dataDir, swarmId, { mutate: true }).map((w) => [w.name, w])
    );
    const nodesById = new Map(pipeline.nodes.map((n) => [n.id, n]));
    let dirty = false;

    // 1. Reconcile running nodes against actual worker terminal states
    for (const node of pipeline.nodes) {
      if (node.state !== "running") continue;
      const w = workersByName.get(node.workerName);
      if (!w) continue;
      if (node.turn && w.turnCount && w.turnCount < node.turn) continue;

      if (w.status === "waiting") {
        node.state = "succeeded";
        node.finishedAt = w.finishedAt || nowIso();
        node.completedTurn = w.turnCount || node.turn || 1;
        node.error = null;
        dirty = true;
      } else if (w.status === "failed" || w.status === "killed") {
        node.state = w.status === "killed" ? "cancelled" : "failed";
        node.finishedAt = w.finishedAt || nowIso();
        node.error = w.error || `Worker ${w.status}`;
        dirty = true;
      }
    }

    // 2. Propagate blocked state and promote satisfied pending nodes to ready
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of pipeline.nodes) {
        if (node.state !== "pending") continue;
        const deps = node.dependsOn || [];
        const failedDeps = deps.filter((d) => {
          const st = nodesById.get(d)?.state;
          return st === "failed" || st === "blocked" || st === "cancelled";
        });
        if (failedDeps.length > 0) {
          node.state = "blocked";
          node.error = `Blocked by upstream node(s): ${failedDeps.join(", ")}`;
          node.finishedAt = nowIso();
          changed = true;
          dirty = true;
          continue;
        }
        const allDone = deps.every((d) => nodesById.get(d)?.state === "succeeded");
        if (allDone) {
          node.state = "ready";
          changed = true;
          dirty = true;
        }
      }
    }

    // 3. Dispatch ready nodes within global concurrency budget
    for (const node of pipeline.nodes) {
      if (node.state !== "ready") continue;

      // Build lossless upstream fromWorkers automatically when inheritReports !== false
      const autoFromWorkers = [];
      if (node.inheritReports !== false && Array.isArray(node.dependsOn)) {
        for (const depId of node.dependsOn) {
          const dep = nodesById.get(depId);
          if (dep) {
            autoFromWorkers.push({
              swarmId,
              name: dep.workerName,
              turn: dep.completedTurn || dep.turn || 1,
            });
          }
        }
      }
      const combinedFromWorkers = [
        ...autoFromWorkers,
        ...(Array.isArray(node.fromWorkers) ? node.fromWorkers : []),
      ];

      try {
        const res = spawnWorkers(dataDir, {
          swarmId,
          name: node.workerName,
          role: node.role,
          brief: node.brief,
          cwd: node.cwd,
          mode: node.mode || "exec",
          sandbox: node.sandbox || "read-only",
          worktree: Boolean(node.worktree),
          worktreeStrategy: node.worktreeStrategy,
          model: node.model,
          reasoningEffort: node.reasoningEffort,
          profile: node.profile,
          addDirs: node.addDirs,
          fromWorkers: combinedFromWorkers,
          attachArtifacts: node.attachArtifacts,
          pipelineRef: { pipelineId: pipeline.pipelineId, nodeId: node.id, attempt: (node.attempt || 0) + 1 },
        });
        const w = res.workers[0];
        node.state = "running";
        node.attempt = (node.attempt || 0) + 1;
        node.turn = w.turnCount || 1;
        node.startedAt = w.startedAt || nowIso();
        node.error = null;
        dirty = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Concurrency cap exceeded")) {
          // Leave as 'ready' — will dispatch automatically once a slot frees up!
          break;
        }
        node.state = "failed";
        node.finishedAt = nowIso();
        node.error = msg;
        dirty = true;
      }
    }

    const summary = summarizePipelineStatus(pipeline);
    pipeline.status = summary.overall;
    pipeline.counts = summary.counts;
    pipeline.updatedAt = nowIso();

    if (dirty || !pipeline.counts) {
      writeJsonAtomic(pFile, pipeline);
    }
    return pipeline;
  });
}

export function tickSwarmPipelines(dataDir, swarmId) {
  const all = listPipelines(dataDir, swarmId);
  const results = [];
  for (const p of all) {
    if (p.status === "completed" || p.status === "cancelled") {
      results.push(p);
      continue;
    }
    const updated = tickPipeline(dataDir, swarmId, p.pipelineId);
    if (updated) results.push(updated);
  }
  return results;
}

export function createPipeline(dataDir, { swarmId, name, nodes, title, goal, cwd }) {
  validateDag(nodes);
  const swarm = resolveSwarm(dataDir, swarmId, {
    title: title || name || "Codex Pipeline",
    goal: goal || "",
    cwd: cwd || process.cwd(),
  });

  const pipelineId = makePipelineId();
  const normalizedNodes = nodes.map((n) => ({
    id: n.id,
    workerName: n.name || n.id,
    role: n.role || null,
    brief: String(n.brief).trim(),
    dependsOn: Array.isArray(n.dependsOn) ? [...new Set(n.dependsOn)] : [],
    inheritReports: n.inheritReports !== false,
    fromWorkers: Array.isArray(n.fromWorkers) ? n.fromWorkers : [],
    attachArtifacts: Array.isArray(n.attachArtifacts) ? n.attachArtifacts : [],
    cwd: n.cwd || null,
    mode: n.mode || "exec",
    sandbox: n.sandbox || "read-only",
    worktree: Boolean(n.worktree),
    worktreeStrategy: n.worktreeStrategy || (n.worktree ? "managed" : null),
    model: n.model || null,
    reasoningEffort: n.reasoningEffort || null,
    profile: n.profile || null,
    addDirs: Array.isArray(n.addDirs) ? n.addDirs : [],
    state: "pending",
    attempt: 0,
    turn: null,
    completedTurn: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  }));

  const pipeline = {
    schemaVersion: 1,
    pipelineId,
    swarmId: swarm.swarmId,
    name: (name || pipelineId).trim(),
    status: "running",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    nodes: normalizedNodes,
  };

  fs.mkdirSync(pipelinesDir(dataDir, swarm.swarmId), { recursive: true });
  writeJsonAtomic(pipelinePath(dataDir, swarm.swarmId, pipelineId), pipeline);
  appendBoardPost(dataDir, swarm.swarmId, {
    from: "coordinator",
    to: "all",
    kind: "system",
    body: `Pipeline "${pipeline.name}" (${pipelineId}) created with ${normalizedNodes.length} node(s): ${normalizedNodes.map((n) => n.id).join(", ")}`,
  });

  return tickPipeline(dataDir, swarm.swarmId, pipelineId);
}

export function cancelPipeline(dataDir, { swarmId, pipelineId }) {
  const swarm = resolveSwarm(dataDir, swarmId);
  const pFile = pipelinePath(dataDir, swarm.swarmId, pipelineId);
  const lockPath = path.join(pipelinesDir(dataDir, swarm.swarmId), `.${pipelineId}.lock`);
  return withFileLock(lockPath, () => {
    const pipeline = readJsonSafe(pFile);
    if (!pipeline) throw new Error(`Pipeline "${pipelineId}" not found.`);
    for (const node of pipeline.nodes) {
      if (node.state === "pending" || node.state === "ready") {
        node.state = "cancelled";
        node.finishedAt = nowIso();
      }
    }
    const summary = summarizePipelineStatus(pipeline);
    pipeline.status = summary.overall;
    pipeline.counts = summary.counts;
    pipeline.updatedAt = nowIso();
    writeJsonAtomic(pFile, pipeline);
    return pipeline;
  });
}

export function retryPipelineNodes(dataDir, { swarmId, pipelineId, nodeIds = [] }) {
  const swarm = resolveSwarm(dataDir, swarmId);
  const pFile = pipelinePath(dataDir, swarm.swarmId, pipelineId);
  const lockPath = path.join(pipelinesDir(dataDir, swarm.swarmId), `.${pipelineId}.lock`);

  withFileLock(lockPath, () => {
    const pipeline = readJsonSafe(pFile);
    if (!pipeline) throw new Error(`Pipeline "${pipelineId}" not found.`);
    const targetSet = Array.isArray(nodeIds) && nodeIds.length > 0 ? new Set(nodeIds) : null;
    for (const node of pipeline.nodes) {
      const eligible = node.state === "failed" || node.state === "blocked" || node.state === "cancelled";
      if (!eligible) continue;
      if (!targetSet || targetSet.has(node.id)) {
        node.state = "pending";
        node.error = null;
        node.finishedAt = null;
      }
    }
    pipeline.status = "running";
    pipeline.updatedAt = nowIso();
    writeJsonAtomic(pFile, pipeline);
  });

  return tickPipeline(dataDir, swarm.swarmId, pipelineId);
}
