import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HARD_MAX_CONCURRENT = 24;

const tier = (id, label, shortLabel, maxConcurrent, recommendedFanOut, defaultReasoningEffort) =>
  Object.freeze({ id, label, shortLabel, maxConcurrent, recommendedFanOut, defaultReasoningEffort });

export const QUOTA_TIERS = Object.freeze({
  plus: tier("plus", "Plus ($20/mo)", "Plus · 4路", 4, "1-4", "medium"),
  pro100: tier("pro100", "Pro ($100/mo)", "Pro $100 · 12路", 12, "2-8", "medium"),
  pro200: tier("pro200", "Pro ($200/mo)", "Pro $200 · 20路", 20, "4-16", "high"),
  pro500: tier("pro500", "Pro ($500/mo)", "Pro $500 · 24路", 24, "6-20", "high"),
  unlimited: tier("unlimited", "Unlimited / Pool", "Unlimited · 24路", 24, "all independent slices (up to 24)", "high"),
});

export function listQuotaTiers() {
  return Object.values(QUOTA_TIERS);
}

export function normalizeQuotaTier(raw) {
  const key = typeof raw === "string" || typeof raw === "number" ? String(raw).trim().toLowerCase() : "";
  if (Object.hasOwn(QUOTA_TIERS, key)) return key;
  if (/^\$?20$/.test(key)) return "plus";
  const pro = /^(?:pro[-_]|\$)?(100|200|500)$/.exec(key);
  if (pro) return `pro${pro[1]}`;
  if (["infinite", "abundant", "max"].includes(key)) return "unlimited";
  throw new Error(`Invalid quotaTier. Expected one of ${Object.keys(QUOTA_TIERS).join(", ")}.`);
}

function readSettings(dataDir) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error("Invalid settings.json. Expected a JSON object.");
    }
    return settings;
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
}

export function getQuotaTierConfig(dataDir) {
  if (process.env.CODEX_SWARM_TIER !== undefined) {
    return { ...QUOTA_TIERS[normalizeQuotaTier(process.env.CODEX_SWARM_TIER)], source: "env" };
  }
  const saved = dataDir ? readSettings(dataDir).quotaTier : undefined;
  if (saved !== undefined) return { ...QUOTA_TIERS[normalizeQuotaTier(saved)], source: "settings" };
  return { ...QUOTA_TIERS.unlimited, source: "default" };
}

export function setQuotaTier(dataDir, tierName) {
  const quotaTier = normalizeQuotaTier(tierName);
  const settings = { ...readSettings(dataDir), quotaTier, updatedAt: new Date().toISOString() };
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "settings.json");
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const active = getQuotaTierConfig(dataDir);
  return active.source === "env" ? { ...active, savedTier: quotaTier } : active;
}

export function getMaxConcurrent(dataDir = null, tierCfg = null) {
  const parsed = Number.parseInt(process.env.CODEX_SWARM_MAX_CONCURRENT ?? "", 10);
  if (Number.isInteger(parsed) && parsed >= 1) return Math.min(parsed, HARD_MAX_CONCURRENT);
  return (tierCfg ?? getQuotaTierConfig(dataDir)).maxConcurrent;
}
