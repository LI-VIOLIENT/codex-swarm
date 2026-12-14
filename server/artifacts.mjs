import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ARTIFACT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;

function nowIso() {
  return new Date().toISOString();
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function validateArtifactId(id) {
  if (typeof id !== "string" || !ARTIFACT_ID_RE.test(id) || id.includes("..")) {
    throw new Error(
      `Invalid artifactId "${id}". Use 1-96 chars [a-zA-Z0-9._-], starting with alphanumeric.`
    );
  }
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return { sha256: sha256Buffer(buf), bytes: buf.length };
}

export function artifactsRoot(dataDir, swarmId) {
  return path.join(dataDir, "swarms", swarmId, "artifacts");
}

function objectsDir(dataDir, swarmId) {
  return path.join(artifactsRoot(dataDir, swarmId), "objects");
}

function manifestsDir(dataDir, swarmId) {
  return path.join(artifactsRoot(dataDir, swarmId), "manifests");
}

function storeImmutableObject(dataDir, swarmId, buf) {
  const digest = sha256Buffer(buf);
  const objDir = objectsDir(dataDir, swarmId);
  fs.mkdirSync(objDir, { recursive: true });
  const objPath = path.join(objDir, digest);
  if (!fs.existsSync(objPath)) {
    const tmp = `${objPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, buf);
    try {
      fs.renameSync(tmp, objPath);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
  return {
    sha256: digest,
    bytes: buf.length,
    objectAbsPath: objPath,
    objectRelPath: `artifacts/objects/${digest}`,
  };
}

/**
 * Publish a worker's completed report immutably (content-addressed object + manifest + turn-N.handoff.json).
 */
export function publishWorkerReport({
  dataDir,
  swarmId,
  workerName,
  turn,
  lastMessageFile,
  outcome,
  summary,
  summaryTruncated = false,
  inputs = [],
  git = null,
}) {
  const sDir = path.join(dataDir, "swarms", swarmId);
  const wDir = path.join(sDir, "workers", workerName);
  const artifactId = `report-${workerName}-t${turn}`;
  const buf = fs.existsSync(lastMessageFile)
    ? fs.readFileSync(lastMessageFile)
    : Buffer.from(String(summary || ""), "utf8");
  const obj = storeImmutableObject(dataDir, swarmId, buf);

  const manifest = {
    schemaVersion: 1,
    kind: "worker-report",
    artifactId,
    title: `@${workerName} Turn ${turn} Report`,
    producer: {
      swarmId,
      worker: workerName,
      turn,
    },
    outcome: outcome || "succeeded",
    source: `workers/${workerName}/turn-${turn}.last.md`,
    sourceAbsPath: lastMessageFile,
    object: obj.objectRelPath,
    objectAbsPath: obj.objectAbsPath,
    sha256: obj.sha256,
    bytes: obj.bytes,
    mediaType: "text/markdown",
    summary: String(summary || ""),
    summaryTruncated: Boolean(summaryTruncated),
    inputs: Array.isArray(inputs) ? inputs : [],
    git: git || null,
    createdAt: nowIso(),
  };

  writeJsonAtomic(path.join(manifestsDir(dataDir, swarmId), `${artifactId}.json`), manifest);
  writeJsonAtomic(path.join(wDir, `turn-${turn}.handoff.json`), manifest);
  return manifest;
}

/**
 * Publish a named artifact into the swarm's shared blackboard (either inline text or from an existing file).
 */
export function publishNamedArtifact(
  dataDir,
  swarmId,
  { artifactId, title, kind = "document", content, sourcePath, producer = { role: "coordinator" }, mediaType = "text/markdown" }
) {
  validateArtifactId(artifactId);
  let buf;
  let resolvedSource = null;
  if (typeof content === "string") {
    buf = Buffer.from(content, "utf8");
  } else if (sourcePath) {
    const abs = path.resolve(sourcePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Artifact source file not found or not a regular file: ${abs}`);
    }
    buf = fs.readFileSync(abs);
    resolvedSource = abs;
  } else {
    throw new Error("Either 'content' or 'sourcePath' is required to publish an artifact.");
  }

  const obj = storeImmutableObject(dataDir, swarmId, buf);
  const preview = buf.toString("utf8", 0, Math.min(buf.length, 600)).trim();
  const manifest = {
    schemaVersion: 1,
    kind,
    artifactId,
    title: (title || artifactId).trim(),
    producer: { swarmId, ...producer },
    outcome: "published",
    source: resolvedSource,
    object: obj.objectRelPath,
    objectAbsPath: obj.objectAbsPath,
    sha256: obj.sha256,
    bytes: obj.bytes,
    mediaType,
    summary: preview,
    summaryTruncated: buf.length > 600,
    createdAt: nowIso(),
  };
  writeJsonAtomic(path.join(manifestsDir(dataDir, swarmId), `${artifactId}.json`), manifest);
  return manifest;
}

/**
 * Synthesize a legacy v0.2 artifact descriptor on-demand without mutating disk.
 */
function synthesizeLegacyWorkerArtifact(dataDir, swarmId, workerName, turn) {
  const wDir = path.join(dataDir, "swarms", swarmId, "workers", workerName);
  const lastFile = path.join(wDir, `turn-${turn}.last.md`);
  if (!fs.existsSync(lastFile)) return null;
  const meta = readJsonSafe(path.join(wDir, "meta.json"));
  const { sha256, bytes } = sha256File(lastFile);
  return {
    schemaVersion: 0,
    legacy: true,
    kind: "worker-report",
    artifactId: `report-${workerName}-t${turn}`,
    title: `@${workerName} Turn ${turn} Report`,
    producer: { swarmId, worker: workerName, turn },
    outcome: meta?.status === "failed" ? "failed" : "succeeded",
    source: `workers/${workerName}/turn-${turn}.last.md`,
    sourceAbsPath: lastFile,
    objectAbsPath: lastFile,
    sha256,
    bytes,
    mediaType: "text/markdown",
    summary: meta?.lastSummary || "",
    summaryTruncated: bytes > 700,
    createdAt: meta?.finishedAt || meta?.startedAt || nowIso(),
  };
}

export function listSwarmArtifacts(dataDir, swarmId) {
  const byId = new Map();
  const mDir = manifestsDir(dataDir, swarmId);
  if (fs.existsSync(mDir)) {
    for (const f of fs.readdirSync(mDir)) {
      if (!f.endsWith(".json")) continue;
      const m = readJsonSafe(path.join(mDir, f));
      if (m?.artifactId) byId.set(m.artifactId, m);
    }
  }

  // Also surface legacy v0.2 completed reports dynamically (read-only!)
  const wRoot = path.join(dataDir, "swarms", swarmId, "workers");
  if (fs.existsSync(wRoot)) {
    for (const wName of fs.readdirSync(wRoot)) {
      const wDir = path.join(wRoot, wName);
      if (!fs.statSync(wDir).isDirectory()) continue;
      for (const f of fs.readdirSync(wDir)) {
        const match = f.match(/^turn-(\d+)\.last\.md$/);
        if (!match) continue;
        const turn = Number.parseInt(match[1], 10);
        const aid = `report-${wName}-t${turn}`;
        if (!byId.has(aid)) {
          const synth = synthesizeLegacyWorkerArtifact(dataDir, swarmId, wName, turn);
          if (synth && synth.bytes > 0) byId.set(aid, synth);
        }
      }
    }
  }

  return [...byId.values()].sort((a, b) =>
    (b.createdAt || "").localeCompare(a.createdAt || "")
  );
}

export function resolveArtifact(dataDir, swarmId, artifactId) {
  validateArtifactId(artifactId);
  const mPath = path.join(manifestsDir(dataDir, swarmId), `${artifactId}.json`);
  const manifest = readJsonSafe(mPath);
  if (manifest) {
    const absPath =
      (manifest.objectAbsPath && fs.existsSync(manifest.objectAbsPath) && manifest.objectAbsPath) ||
      (manifest.object && path.join(dataDir, "swarms", swarmId, manifest.object)) ||
      manifest.sourceAbsPath;
    if (!absPath || !fs.existsSync(absPath)) {
      throw new Error(`Artifact "${artifactId}" backing file is missing.`);
    }
    return { ...manifest, readablePath: absPath };
  }

  // Fallback for legacy report-<worker>-t<turn>
  const repMatch = artifactId.match(/^report-([a-z0-9][a-z0-9_-]{0,31})-t(\d+)$/);
  if (repMatch) {
    const synth = synthesizeLegacyWorkerArtifact(
      dataDir,
      swarmId,
      repMatch[1],
      Number.parseInt(repMatch[2], 10)
    );
    if (synth) return { ...synth, readablePath: synth.objectAbsPath };
  }

  throw new Error(`Artifact "${artifactId}" not found in swarm "${swarmId}".`);
}

/**
 * Resolve a `fromWorkers` entry (string name OR { swarmId?, name, turn?, allowFailed? }).
 */
export function resolveWorkerReport(dataDir, defaultSwarmId, ref) {
  const norm =
    typeof ref === "string"
      ? { swarmId: defaultSwarmId, name: ref, turn: null, allowFailed: false }
      : {
          swarmId: ref?.swarmId || defaultSwarmId,
          name: ref?.name || ref?.worker,
          turn: ref?.turn ?? null,
          allowFailed: Boolean(ref?.allowFailed),
        };

  if (!norm.name) {
    throw new Error("Each fromWorkers reference must specify a worker 'name'.");
  }
  const sDir = path.join(dataDir, "swarms", norm.swarmId);
  const wDir = path.join(sDir, "workers", norm.name);
  const meta = readJsonSafe(path.join(wDir, "meta.json"));
  if (!meta) {
    throw new Error(`Upstream worker "@${norm.name}" not found in swarm "${norm.swarmId}".`);
  }

  let turn = norm.turn;
  if (turn === null || turn === undefined) {
    // Pick latest turn that has a completed handoff/report file
    const maxTurn = meta.turnCount || 1;
    if (meta.status === "running" || meta.status === "starting") {
      // Allow referencing previous completed turn if turn > 1, otherwise fail explicitly
      turn = maxTurn > 1 ? maxTurn - 1 : null;
    } else {
      turn = maxTurn;
    }
    if (!turn) {
      throw new Error(
        `Upstream worker "@${norm.name}" in swarm "${norm.swarmId}" is still ${meta.status} and has no completed report yet.`
      );
    }
  }

  if (meta.status === "failed" && turn === meta.turnCount && !norm.allowFailed) {
    throw new Error(
      `Upstream worker "@${norm.name}" turn ${turn} failed. Pass allowFailed:true to attach failed output explicitly.`
    );
  }

  const handoffPath = path.join(wDir, `turn-${turn}.handoff.json`);
  const handoff = readJsonSafe(handoffPath);
  if (handoff) {
    const readablePath =
      (handoff.objectAbsPath && fs.existsSync(handoff.objectAbsPath) && handoff.objectAbsPath) ||
      (handoff.sourceAbsPath && fs.existsSync(handoff.sourceAbsPath) && handoff.sourceAbsPath) ||
      path.join(wDir, `turn-${turn}.last.md`);
    if (!fs.existsSync(readablePath)) {
      throw new Error(`Upstream report file missing for "@${norm.name}" turn ${turn}.`);
    }
    return {
      artifactId: handoff.artifactId,
      swarmId: norm.swarmId,
      worker: norm.name,
      turn,
      kind: handoff.kind || "worker-report",
      title: handoff.title || `@${norm.name} Turn ${turn} Report`,
      readablePath,
      sourcePath: handoff.sourceAbsPath || path.join(wDir, `turn-${turn}.last.md`),
      sha256: handoff.sha256,
      bytes: handoff.bytes,
      outcome: handoff.outcome,
    };
  }

  const legacy = synthesizeLegacyWorkerArtifact(dataDir, norm.swarmId, norm.name, turn);
  if (!legacy) {
    throw new Error(
      `No completed report file found for upstream worker "@${norm.name}" turn ${turn} in swarm "${norm.swarmId}".`
    );
  }
  return {
    artifactId: legacy.artifactId,
    swarmId: norm.swarmId,
    worker: norm.name,
    turn,
    kind: legacy.kind,
    title: legacy.title,
    readablePath: legacy.objectAbsPath,
    sourcePath: legacy.sourceAbsPath,
    sha256: legacy.sha256,
    bytes: legacy.bytes,
    outcome: legacy.outcome,
  };
}

export function resolveAttachments(dataDir, defaultSwarmId, { fromWorkers = [], attachArtifacts = [] } = {}) {
  const pinned = [];
  const seen = new Set();

  if (Array.isArray(fromWorkers)) {
    for (const ref of fromWorkers) {
      const resolved = resolveWorkerReport(dataDir, defaultSwarmId, ref);
      const key = `${resolved.swarmId}:${resolved.artifactId}:${resolved.sha256}`;
      if (!seen.has(key)) {
        seen.add(key);
        pinned.push(resolved);
      }
    }
  }

  if (Array.isArray(attachArtifacts)) {
    for (const ref of attachArtifacts) {
      const sId = (typeof ref === "object" && ref?.swarmId) || defaultSwarmId;
      const aId = typeof ref === "string" ? ref : ref?.artifactId;
      if (!aId) throw new Error("Each attachArtifacts entry must specify 'artifactId'.");
      const resolved = resolveArtifact(dataDir, sId, aId);
      const key = `${sId}:${resolved.artifactId}:${resolved.sha256}`;
      if (!seen.has(key)) {
        seen.add(key);
        pinned.push({
          artifactId: resolved.artifactId,
          swarmId: sId,
          worker: resolved.producer?.worker || null,
          turn: resolved.producer?.turn || null,
          kind: resolved.kind || "document",
          title: resolved.title || resolved.artifactId,
          readablePath: resolved.readablePath,
          sourcePath: resolved.sourceAbsPath || resolved.source || resolved.readablePath,
          sha256: resolved.sha256,
          bytes: resolved.bytes,
          outcome: resolved.outcome || "published",
        });
      }
    }
  }

  return pinned;
}

/**
 * UTF-8-safe byte pagination: never splits a multi-byte CJK/emoji sequence across page boundaries.
 */
export function readFilePageUtf8(filePath, { offsetBytes = 0, maxBytes = 16384 } = {}) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  const fullHash = sha256File(filePath).sha256;

  const start = Math.max(0, Math.min(Number.parseInt(offsetBytes, 10) || 0, totalBytes));
  const limit = Math.max(256, Math.min(Number.parseInt(maxBytes, 10) || 16384, 65536));

  if (start >= totalBytes) {
    return {
      offsetBytes: start,
      nextOffsetBytes: totalBytes,
      totalBytes,
      eof: true,
      sha256: fullHash,
      content: "",
    };
  }

  const rawRead = Math.min(limit, totalBytes - start);
  const buf = Buffer.allocUnsafe(rawRead);
  const fd = fs.openSync(filePath, "r");
  let got = 0;
  try {
    got = fs.readSync(fd, buf, 0, rawRead, start);
  } finally {
    fs.closeSync(fd);
  }

  // If not at EOF, trim up to 3 trailing bytes if we landed mid-UTF-8 character
  let validEnd = got;
  if (start + got < totalBytes && got > 0) {
    // Walk back past UTF-8 continuation bytes (10xxxxxx = 0x80..0xBF)
    let i = got - 1;
    let contCount = 0;
    while (i >= 0 && (buf[i] & 0xc0) === 0x80 && contCount < 3) {
      i--;
      contCount++;
    }
    if (i >= 0) {
      const lead = buf[i];
      let expectedLen = 1;
      if ((lead & 0xe0) === 0xc0) expectedLen = 2;
      else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
      else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
      const actualLen = got - i;
      if (actualLen < expectedLen) {
        validEnd = i;
      }
    }
  }
  // Safety fallback if somehow a tiny buffer had only incomplete lead bytes
  if (validEnd === 0 && got > 0) validEnd = got;

  const nextOffsetBytes = start + validEnd;
  return {
    offsetBytes: start,
    nextOffsetBytes,
    totalBytes,
    eof: nextOffsetBytes >= totalBytes,
    sha256: fullHash,
    content: buf.subarray(0, validEnd).toString("utf8"),
  };
}
