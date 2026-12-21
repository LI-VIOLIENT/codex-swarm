import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HARNESSES = Object.freeze(["codex", "claude", "pi", "omp", "dsh"]);

export const HARNESS_META = Object.freeze({
  codex: { id: "codex", label: "Codex", bin: "codex", envBin: "CODEX_BIN" },
  claude: { id: "claude", label: "Claude", bin: "claude", envBin: "CLAUDE_BIN" },
  pi: { id: "pi", label: "Pi", bin: "pi", envBin: "PI_BIN" },
  omp: { id: "omp", label: "OMP", bin: "omp", envBin: "OMP_BIN" },
  dsh: { id: "dsh", label: "DSH", bin: "dsh", envBin: "DSH_BIN" },
});

const HARNESS_ALIASES = Object.freeze({
  codex: "codex",
  "codex-cli": "codex",
  openai: "codex",
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  cc: "claude",
  pi: "pi",
  "pi-agent": "pi",
  omp: "omp",
  "oh-my-pi": "omp",
  ohmypi: "omp",
  dsh: "dsh",
  deepseek: "dsh",
  "deepseek-harness": "dsh",
});

export function normalizeHarness(raw, fallback = "codex") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESSES.join(", ")}.`);
  const key = raw.trim().toLowerCase();
  const resolved = HARNESS_ALIASES[key];
  if (!resolved) throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESSES.join(", ")}.`);
  return resolved;
}

export function normalizeEffortForHarness(harness, effort) {
  const e = typeof effort === "string" ? effort.trim().toLowerCase() : "medium";
  if (!e) return "medium";
  if (harness === "claude" || harness === "dsh") {
    if (e === "ultra") return "max";
    if (["low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  if (harness === "pi" || harness === "omp") {
    if (e === "ultra") return "max";
    if (["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  return e;
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinary(binName, { explicit = null, envVar = null, extraPaths = [] } = {}) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (envVar && process.env[envVar]) candidates.push(process.env[envVar]);
  for (const c of candidates) {
    if (path.isAbsolute(c) || c.includes(path.sep)) {
      if (isExecutableFile(c)) return c;
    } else {
      const found = findInPath(c);
      if (found) return found;
    }
  }
  const fromPath = findInPath(binName);
  if (fromPath) return fromPath;
  const home = os.homedir();
  const fallbackDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".pi", "agent", "bin"),
    path.join(home, ".omp", "agent", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...extraPaths,
  ];
  for (const dir of fallbackDirs) {
    const p = path.join(dir, process.platform === "win32" ? `${binName}.exe` : binName);
    if (isExecutableFile(p)) return p;
  }
  return explicit || (envVar && process.env[envVar]) || binName;
}

function findInPath(name) {
  const pathEnv = process.env.PATH || "";
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(p)) return p;
    }
  }
  return null;
}

export function detectHarnesses(overrides = {}) {
  const result = {};
  for (const h of HARNESSES) {
    const meta = HARNESS_META[h];
    const explicit = overrides[`${h}Bin`] || null;
    const resolved = resolveBinary(meta.bin, { explicit, envVar: meta.envBin });
    const available = isExecutableFile(resolved);
    result[h] = {
      id: h,
      label: meta.label,
      available,
      bin: resolved,
    };
  }
  return result;
}
