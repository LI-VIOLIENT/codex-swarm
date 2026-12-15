import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ARTIFACT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const REPORT_ID_RE = /^report-([a-z0-9][a-z0-9_-]{0,31})-t(\d+)$/;
const TERMINAL_STATUSES = new Set(["waiting", "failed", "killed", "cancelled", "succeeded", "completed"]);
const FAILURE_STATUSES = new Set(["failed", "killed", "cancelled"]);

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
  if (fs.existsSync(objPath)) {
    if (sha256File(objPath).sha256 !== digest) {
      throw new Error(`Corrupt artifact object at ${objPath}.`);
    }
  } else {
    const tmp = `${objPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, buf);
    try {
      fs.renameSync(tmp, objPath);
    } catch (err) {
      // A concurrent publisher may have installed the same immutable object.
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(objPath) || sha256File(objPath).sha256 !== digest) throw err;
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
  if (Buffer.isBuffer(content)) {
    // Git patches can contain non-UTF-8 bytes in tracked text files.
    buf = content;
  } else if (typeof content === "string") {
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
function synthesizeLegacyWorkerArtifact(wDir, swarmId, workerName, turn, meta) {
  const lastFile = path.join(wDir, `turn-${turn}.last.md`);
  if (!fs.existsSync(lastFile)) return null;
  const { sha256, bytes } = sha256File(lastFile);
  return {
    schemaVersion: 0,
    legacy: true,
    kind: "worker-report",
    artifactId: `report-${workerName}-t${turn}`,
    title: `@${workerName} Turn ${turn} Report`,
    producer: { swarmId, worker: workerName, turn },
    outcome: turn === (meta.turnCount ?? 1) && FAILURE_STATUSES.has(meta.status)
      ? meta.status : "succeeded",
    source: `workers/${workerName}/turn-${turn}.last.md`,
    sourceAbsPath: lastFile,
    objectAbsPath: lastFile,
    readablePath: lastFile,
    sha256,
    bytes,
    mediaType: "text/markdown",
    summary: meta?.lastSummary || "",
    summaryTruncated: bytes > 700,
    createdAt: meta?.finishedAt || meta?.startedAt || nowIso(),
  };
}

// A report manifest may be published before the runner commits terminal meta.
// Apply the same turn boundary to explicit IDs, fromWorkers and legacy files.
function reportForTurn(dataDir, swarmId, name, turn, meta, {
  manifest = null, verifyBytes = false, allowFailed = false,
} = {}) {
  const label = `Upstream worker "@${name}" turn ${turn}`;
  const latest = meta?.turnCount ?? 1;
  if (!meta || !Number.isSafeInteger(latest) || !Number.isSafeInteger(turn) || turn < 1 || turn > latest) {
    throw new Error(`${label} has no completed report.`);
  }
  const current = turn === latest;
  if (current && !TERMINAL_STATUSES.has(meta.status)) {
    throw new Error(`${label} is still ${meta.status} and has no committed report.`);
  }

  const sDir = path.join(dataDir, "swarms", swarmId);
  const wDir = path.join(sDir, "workers", name);
  const prefix = path.join(wDir, `turn-${turn}`);
  const artifactId = `report-${name}-t${turn}`;
  const specPath = `${prefix}.spec.json`;
  const handoffPath = `${prefix}.handoff.json`;
  const resultPath = `${prefix}.result.json`;
  const spec = readJsonSafe(specPath);
  const handoff = readJsonSafe(handoffPath);
  const result = readJsonSafe(resultPath);
  if (fs.existsSync(specPath) && (!spec || typeof spec !== "object" || Array.isArray(spec) ||
      (spec.turn != null && spec.turn !== turn))) {
    throw new Error(`${label} has an invalid or mismatched spec.`);
  }
  // The runner writes the handoff before committing the result. A later
  // reservation must never turn an interrupted publication into a success.
  const requiresResult = spec?.schemaVersion >= 3 || fs.existsSync(resultPath);
  if (fs.existsSync(handoffPath) && (!handoff || handoff.artifactId !== artifactId ||
      (requiresResult && (!/^[a-f0-9]{64}$/.test(handoff.sha256) ||
        !Number.isSafeInteger(handoff.bytes) || handoff.bytes < 0)) ||
      (handoff.outcome !== "succeeded" && !FAILURE_STATUSES.has(handoff.outcome)) ||
      (handoff.producer && (handoff.producer.swarmId !== swarmId ||
        handoff.producer.worker !== name || handoff.producer.turn !== turn)))) {
    throw new Error(`${label} has an invalid or mismatched handoff.`);
  }
  if (requiresResult) {
    if (!result) throw new Error(`${label} has a missing or invalid terminal result.`);
    if (result.turn !== turn || result.reportArtifactId !== artifactId ||
        typeof result.reportSha256 !== "string" || !/^[a-f0-9]{64}$/.test(result.reportSha256) ||
        (handoff && result.reportSha256 !== handoff.sha256) ||
        (manifest && result.reportSha256 !== manifest.sha256) ||
        (spec?.reservationId != null && result.reservationId !== spec.reservationId) ||
        (spec?.dispatchId != null && result.dispatchId !== spec.dispatchId) ||
        (current && meta.reservationId != null && result.reservationId !== meta.reservationId)) {
      throw new Error(`${label} has a mismatched terminal result.`);
    }
    if (result.outcome !== "succeeded" && !(allowFailed && FAILURE_STATUSES.has(result.outcome))) {
      throw new Error(`${label} has no successful terminal result (${result.outcome || "unknown"}).`);
    }
  }

  let report = handoff;
  if (!report && result) {
    // Recovery after a missing handoff requires a receipt pinned to report bytes.
    report = {
      ...manifest, artifactId, kind: "worker-report", producer: { swarmId, worker: name, turn },
      outcome: result.outcome, sha256: result.reportSha256, object: `artifacts/objects/${result.reportSha256}`,
    };
  }
  if (!report) {
    // A pre-upgrade turn can belong to a worker resumed under v0.4.
    const oldSpec = !current && spec && (spec.schemaVersion ?? 1) < 3;
    if (meta.schemaVersion >= 3 && !oldSpec) {
      throw new Error(`${label} has no committed handoff or result.`);
    }
    if (!manifest) return synthesizeLegacyWorkerArtifact(wDir, swarmId, name, turn, meta);
    report = manifest;
  }
  const localObject = report.object && path.join(sDir, report.object);
  const readablePath = [localObject, report.objectAbsPath, report.sourceAbsPath, `${prefix}.last.md`]
    .find((file) => file && fs.existsSync(file));
  if (!readablePath) throw new Error(`${label} report file is missing.`);
  const failure = [current && meta.status, result?.outcome, report.outcome].find((s) => FAILURE_STATUSES.has(s));
  const resolved = { ...report, outcome: failure || report.outcome, readablePath };
  if (verifyBytes || (!handoff && result) || readablePath !== localObject) {
    const { sha256, bytes } = sha256File(readablePath);
    if ((report.sha256 != null && report.sha256 !== sha256) || (report.bytes != null && report.bytes !== bytes)) {
      throw new Error(`${label} failed report integrity validation.`);
    }
    Object.assign(resolved, { sha256, bytes });
  }
  return resolved;
}

export function listSwarmArtifacts(dataDir, swarmId) {
  const byId = new Map();
  const wRoot = path.join(dataDir, "swarms", swarmId, "workers");
  const metas = new Map();
  function listedReport(name, turn, manifest = null) {
    if (!metas.has(name)) metas.set(name, readJsonSafe(path.join(wRoot, name, "meta.json")));
    try {
      return reportForTurn(dataDir, swarmId, name, turn, metas.get(name), { manifest });
    } catch {
      // Uncommitted or invalid turns must not appear as legacy reports.
      return null;
    }
  }
  const mDir = manifestsDir(dataDir, swarmId);
  if (fs.existsSync(mDir)) {
    for (const f of fs.readdirSync(mDir)) {
      if (!f.endsWith(".json")) continue;
      const m = readJsonSafe(path.join(mDir, f));
      if (typeof m?.artifactId !== "string") continue;
      const match = m.artifactId.match(REPORT_ID_RE);
      const item = match && m.kind === "worker-report" ? listedReport(match[1], Number(match[2]), m) : m;
      if (item) byId.set(m.artifactId, item);
    }
  }

  // Also surface legacy v0.2 completed reports dynamically (read-only!)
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
          const report = listedReport(wName, turn);
          if (report && report.bytes > 0) byId.set(aid, report);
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
  const match = artifactId.match(REPORT_ID_RE);
  if (match && (!manifest || manifest.kind === "worker-report")) {
    const meta = readJsonSafe(path.join(dataDir, "swarms", swarmId, "workers", match[1], "meta.json"));
    const report = reportForTurn(dataDir, swarmId, match[1], Number(match[2]), meta, { manifest });
    if (report) return report;
  }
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
          allowFailed: ref?.allowFailed === true,
        };

  if (typeof norm.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(norm.name)) {
    throw new Error("Each fromWorkers reference must specify a worker 'name'.");
  }
  if (typeof norm.swarmId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(norm.swarmId)) {
    throw new Error("Invalid upstream swarmId.");
  }
  const sDir = path.join(dataDir, "swarms", norm.swarmId);
  const wDir = path.join(sDir, "workers", norm.name);
  const meta = readJsonSafe(path.join(wDir, "meta.json"));
  if (!meta) {
    throw new Error(`Upstream worker "@${norm.name}" not found in swarm "${norm.swarmId}".`);
  }

  const latest = meta.turnCount ?? 1;
  const turn = norm.turn ?? (TERMINAL_STATUSES.has(meta.status) ? latest : latest - 1);
  if (!turn && norm.turn == null) {
    throw new Error(`Upstream worker "@${norm.name}" is still ${meta.status} and has no completed report yet.`);
  }
  const label = `Upstream worker "@${norm.name}" turn ${turn}`;
  const report = reportForTurn(dataDir, norm.swarmId, norm.name, turn, meta, {
    verifyBytes: true, allowFailed: norm.allowFailed,
  });
  if (!report) throw new Error(`${label} has no completed report file.`);
  if (!norm.allowFailed && report.outcome !== "succeeded") {
    throw new Error(`${label} ${report.outcome || "has no successful handoff"}. Pass allowFailed:true to attach failed output explicitly.`);
  }
  const { readablePath, bytes, sha256 } = report;
  if (!norm.allowFailed && !bytes) throw new Error(`${label} has an empty report.`);
  return {
    artifactId: report.artifactId,
    swarmId: norm.swarmId,
    worker: norm.name,
    turn,
    kind: report.kind || "worker-report",
    title: report.title || `@${norm.name} Turn ${turn} Report`,
    readablePath,
    sourcePath: report.sourceAbsPath || path.join(wDir, `turn-${turn}.last.md`),
    sha256,
    bytes,
    outcome: report.outcome,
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
export function readFilePageUtf8(filePath, { offsetBytes = 0, maxBytes = 16384, knownSha256 = null } = {}) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  const fullHash = knownSha256 ?? sha256File(filePath).sha256;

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
