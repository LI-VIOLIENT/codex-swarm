import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMaxConcurrent } from "./quota-tiers.mjs";

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 5_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Cross-process atomic mkdir file lock with dead-owner reclamation.
 */
export function withFileLock(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  const token = crypto.randomBytes(8).toString("hex");
  const ownerFile = path.join(lockPath, "owner.json");
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (err?.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockPath);
          const owner = readJsonSafe(ownerFile);
          const ownerAlive = owner?.pid ? isPidAlive(owner.pid) : false;
          const corruptAndStale = !owner?.pid && Date.now() - stat.mtimeMs > LOCK_STALE_MS;
          if ((owner?.pid && !ownerAlive) || corruptAndStale) {
            const claim = path.join(lockPath, ".reaping");
            try {
              fs.mkdirSync(claim);
            } catch (claimErr) {
              if (claimErr?.code === "EEXIST" && Date.now() - fs.statSync(claim).mtimeMs > LOCK_STALE_MS) {
                try { fs.rmdirSync(claim); } catch {}
              }
              sleepSync(20);
              continue;
            }
            const fresh = readJsonSafe(ownerFile);
            if (fs.statSync(lockPath).ino === stat.ino && fresh?.token === owner?.token && !isPidAlive(fresh?.pid)) {
              const retired = `${lockPath}.${token}.stale`;
              fs.renameSync(lockPath, retired);
              fs.rmSync(retired, { recursive: true, force: true });
            } else {
              try { fs.rmdirSync(claim); } catch {}
            }
            continue;
          }
        } catch {
          continue;
        }
        sleepSync(20);
        continue;
      }
      throw err;
    }
  }

  if (!acquired) {
    throw Object.assign(new Error(`Timed out acquiring lock: ${lockPath}`), { code: "LOCK_TIMEOUT" });
  }

  try {
    return fn();
  } finally {
    try {
      const currentOwner = readJsonSafe(ownerFile);
      if (currentOwner?.token === token) {
        fs.rmSync(lockPath, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
  }
}

/**
 * Cross-process concurrency & write-checkout slot registry backed by `.budget.lock` + `.slots.json`.
 * Shares the global 1..64 concurrency budget across Antigravity windows, MCP servers, and CLI runs,
 * and serializes concurrent writers targeting the same non-Git directory.
 */
export class CrossProcessSlotPool {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.lockPath = path.join(this.dataDir, ".budget.lock");
    this.slotsFile = path.join(this.dataDir, ".slots.json");
    this.localActive = new Set();
    this.waiters = [];
    this._pollTimer = null;
  }

  max() {
    return getMaxConcurrent(this.dataDir);
  }

  _readLiveSlotsLocked() {
    const raw = readJsonSafe(this.slotsFile, { slots: {} });
    const slots = raw?.slots && typeof raw.slots === "object" ? { ...raw.slots } : {};
    let pruned = false;
    for (const [k, entry] of Object.entries(slots)) {
      if (!entry || !isPidAlive(entry.pid)) {
        delete slots[k];
        pruned = true;
      }
    }
    if (pruned) writeJsonAtomic(this.slotsFile, { schemaVersion: 1, slots, updatedAt: new Date().toISOString() });
    return slots;
  }

  _writeSlotsLocked(slots) {
    writeJsonAtomic(this.slotsFile, { schemaVersion: 1, slots, updatedAt: new Date().toISOString() });
  }

  listGlobalSlots() {
    try {
      return withFileLock(this.lockPath, () => Object.values(this._readLiveSlotsLocked()));
    } catch {
      return [];
    }
  }

  findActiveWriterConflict(canonicalRoot, { excludeKey = null } = {}) {
    if (!canonicalRoot) return null;
    try {
      return withFileLock(this.lockPath, () => {
        const slots = this._readLiveSlotsLocked();
        for (const [key, entry] of Object.entries(slots)) {
          if (excludeKey && key === excludeKey) continue;
          if (!entry.isWriter) continue;
          if (entry.checkoutRoot === canonicalRoot) return entry;
        }
        return null;
      });
    } catch {
      return null;
    }
  }

  stats() {
    const globalSlots = this.listGlobalSlots();
    const max = this.max();
    return {
      active: globalSlots.length,
      localActive: this.localActive.size,
      max,
      queued: this.waiters.length,
    };
  }

  _tryClaim(entry) {
    return withFileLock(this.lockPath, () => {
      const slots = this._readLiveSlotsLocked();
      if (slots[entry.key] && slots[entry.key].pid === process.pid) {
        return { claimed: true, reason: null };
      }
      const cap = this.max();
      if (Object.keys(slots).length >= cap) {
        return { claimed: false, reason: "global_capacity" };
      }
      if (entry.serializeDir) {
        for (const [k, s] of Object.entries(slots)) {
          if (k !== entry.key && s.isWriter && s.serializeDir === entry.serializeDir) {
            return { claimed: false, reason: "serialized_non_git_writer" };
          }
        }
      }
      slots[entry.key] = {
        key: entry.key,
        pid: process.pid,
        swarmId: entry.swarmId || null,
        name: entry.name || null,
        isWriter: Boolean(entry.isWriter),
        checkoutRoot: entry.checkoutRoot || null,
        serializeDir: entry.serializeDir || null,
        startedAt: new Date().toISOString(),
      };
      this._writeSlotsLocked(slots);
      this.localActive.add(entry.key);
      return { claimed: true, reason: null };
    });
  }

  acquire(key, signal, meta = {}) {
    if (signal?.aborted) return Promise.reject(new Error("Aborted"));
    const descriptor = { key, ...meta };
    if (!this.waiters.length) {
      const attempt = this._tryClaim(descriptor);
      if (attempt.claimed) return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        ...descriptor,
        signal,
        reason: "global_capacity",
        resolve,
        onAbort: () => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          this._syncPollTimer();
          reject(new Error("Aborted"));
        },
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.waiters.push(entry);
      this.drain();
      this._syncPollTimer();
    });
  }

  release(key) {
    this.localActive.delete(key);
    try {
      withFileLock(this.lockPath, () => {
        const slots = this._readLiveSlotsLocked();
        if (slots[key] && slots[key].pid === process.pid) {
          delete slots[key];
          this._writeSlotsLocked(slots);
        }
      });
    } catch { /* ignore */ }
    this.drain();
  }

  releaseAllLocal() {
    if (!this.localActive.size) return;
    const keys = [...this.localActive];
    this.localActive.clear();
    try {
      withFileLock(this.lockPath, () => {
        const slots = this._readLiveSlotsLocked();
        let changed = false;
        for (const k of keys) {
          if (slots[k] && slots[k].pid === process.pid) {
            delete slots[k];
            changed = true;
          }
        }
        if (changed) this._writeSlotsLocked(slots);
      });
    } catch { /* ignore */ }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  queueReasonFor(key) {
    const w = this.waiters.find((entry) => entry.key === key);
    return w ? w.reason : null;
  }

  drain() {
    if (!this.waiters.length) {
      this._syncPollTimer();
      return;
    }
    const remaining = [];
    for (const entry of this.waiters) {
      if (entry.signal?.aborted) continue;
      let attempt;
      try {
        attempt = this._tryClaim(entry);
      } catch {
        attempt = { claimed: false, reason: "lock_timeout" };
      }
      if (attempt.claimed) {
        entry.signal?.removeEventListener("abort", entry.onAbort);
        entry.resolve();
      } else {
        entry.reason = attempt.reason || "global_capacity";
        remaining.push(entry);
      }
    }
    this.waiters = remaining;
    this._syncPollTimer();
  }

  _syncPollTimer() {
    if (this.waiters.length && !this._pollTimer) {
      this._pollTimer = setInterval(() => this.drain(), 400);
      this._pollTimer.unref?.();
    } else if (!this.waiters.length && this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}
