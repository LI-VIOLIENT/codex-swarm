import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { publishNamedArtifact } from "./artifacts.mjs";

const LOG_LIMIT = 2 * 1024 * 1024;

export function validateVerifyCmd(argv) {
  if (argv == null) return null;
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64) {
    throw new Error("verifyCmd must be an argv array of 1 to 64 strings.");
  }
  for (const [index, arg] of argv.entries()) {
    if (typeof arg !== "string" || arg.length > 8192 || arg.includes("\0")) {
      throw new Error(`verifyCmd[${index}] must be a string of at most 8192 characters without NUL bytes.`);
    }
    if (!index && !arg.trim()) throw new Error("verifyCmd[0] must name a non-empty executable.");
  }
  return [...argv];
}

function verificationEnv() {
  const paths = [
    path.dirname(process.execPath), path.join(os.homedir(), ".npm-global", "bin"),
    path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
    "/usr/bin", "/bin", ...(process.env.PATH || "").split(path.delimiter),
  ].filter((part) => path.isAbsolute(part));
  return { ...process.env, PATH: [...new Set(paths)].join(path.delimiter) };
}

function runCommand(argv, cwd, timeoutSec, signal, logs) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ status: "cancelled" });
    const grouped = process.platform !== "win32";
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd, env: verificationEnv(), shell: false, stdio: ["ignore", "pipe", "pipe"],
        detached: grouped, windowsHide: true,
      });
    } catch (err) {
      return resolve({ status: "spawn_error", error: err.message });
    }

    let stopped = null;
    let error = null;
    function stop(status, err) {
      if (stopped) return;
      stopped = status;
      error = err?.message;
      // Kill the whole POSIX process group, including grandchildren that
      // might otherwise keep the pipes open after their parent exits.
      if (child.pid) {
        try {
          if (grouped) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timed_out"), timeoutSec * 1000);
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("error", (err) => stop("spawn_error", err));
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve({
        status: stopped || (exitCode === 0 ? "passed" : "failed"),
        exitCode: stopped === "spawn_error" ? null : exitCode,
        signal: exitSignal, error,
      });
    });
    for (const log of logs) {
      const stream = child[log.stream];
      stream.on("error", (err) => stop("failed", err));
      stream.on("data", (chunk) => {
        // Keep draining both pipes after truncation so a noisy test can finish.
        const length = Math.min(chunk.length, LOG_LIMIT - log.bytes);
        if (length < chunk.length) log.truncated = true;
        if (!length) return;
        try {
          fs.writeFileSync(log.fd, chunk.subarray(0, length));
          log.bytes += length;
          if (log.preview.length < 600) {
            log.preview += chunk.toString("utf8", 0, Math.min(length, 600 - log.preview.length));
          }
        } catch (err) {
          stop("failed", err);
        }
      });
    }
  });
}

export async function runVerification({
  dataDir, swarmId, workerName, turn, reservationId, pipelineRef = null,
  argv, cwd, timeoutSec = 300, signal = null, publishArtifact = true,
}) {
  argv = validateVerifyCmd(argv);
  if (!argv) throw new Error("Verification requires a verifyCmd.");
  if (typeof swarmId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(swarmId) ||
      typeof workerName !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(workerName) ||
      !Number.isSafeInteger(turn) || turn < 1) {
    throw new Error("Verification requires a valid swarmId, workerName and positive turn.");
  }
  if (typeof cwd !== "string" || !cwd.trim()) throw new Error("Verification requires a working directory.");
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec * 1000 > 2 ** 31 - 1) {
    throw new Error("Verification timeoutSec must be positive and fit a Node timer.");
  }
  if (signal != null && !(signal instanceof AbortSignal)) throw new Error("Expected an AbortSignal.");

  const dir = path.join(dataDir, "swarms", swarmId, "workers", workerName);
  fs.mkdirSync(dir, { recursive: true });
  const prefix = path.join(dir, `turn-${turn}.verify`);
  const logs = ["stdout", "stderr"].map((stream) => ({
    stream, file: `${prefix}.${stream}.log`, bytes: 0, preview: "", truncated: false, artifactId: null,
  }));
  const start = performance.now();
  let run;
  try {
    for (const log of logs) log.fd = fs.openSync(log.file, "w");
    run = await runCommand(argv, cwd, timeoutSec, signal, logs);
  } finally {
    for (const log of logs) if (log.fd != null) fs.closeSync(log.fd);
  }
  const durationMs = Math.round(performance.now() - start);
  for (const log of logs) {
    if (!publishArtifact || !log.bytes) continue;
    const artifact = publishNamedArtifact(dataDir, swarmId, {
      artifactId: `verify-${workerName}-t${turn}-${log.stream === "stdout" ? "out" : "err"}`,
      kind: "verification-log", mediaType: "text/plain", sourcePath: log.file,
      producer: { worker: workerName, turn },
    });
    log.artifactId = artifact.artifactId;
  }
  const result = {
    schemaVersion: 1, pipelineId: pipelineRef?.pipelineId ?? null, nodeId: pipelineRef?.nodeId ?? null,
    turn, reservationId: reservationId ?? null, argv, cwd,
    status: run.status, exitCode: run.exitCode ?? null, signal: run.signal ?? null,
    timedOut: run.status === "timed_out", durationMs,
    stdoutArtifactId: logs[0].artifactId, stderrArtifactId: logs[1].artifactId,
    truncated: logs.some((log) => log.truncated),
    errorPreview: run.status === "passed" ? null :
      (run.error || logs[1].preview || logs[0].preview || `Verification ${run.status}`).slice(0, 600),
    finishedAt: new Date().toISOString(),
  };
  const tmp = `${prefix}.${process.pid}.${process.hrtime.bigint()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, `${prefix}.json`);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return result;
}
