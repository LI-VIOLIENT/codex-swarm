import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_CONCURRENT_LIMIT = 64;

export const QUOTA_TIERS = Object.freeze({
  plus: Object.freeze({
    id: "plus", label: "Plus ($20/mo)", shortLabel: "Plus · 4路",
    maxConcurrent: 4, recommendedFanOut: "1-4",
    defaultReasoningEffort: "medium", defaultQualityProfile: "standard",
    defaultMaxRevisions: 1, defaultMaxReviewRounds: 1, allowBestOfN: false, autoCritic: false,
  }),
  pro100: Object.freeze({
    id: "pro100", label: "Pro ($100/mo)", shortLabel: "Pro $100 · 12路",
    maxConcurrent: 12, recommendedFanOut: "2-8",
    defaultReasoningEffort: "medium", defaultQualityProfile: "standard",
    defaultMaxRevisions: 1, defaultMaxReviewRounds: 1, allowBestOfN: false, autoCritic: true,
  }),
  pro200: Object.freeze({
    id: "pro200", label: "Pro ($200/mo)", shortLabel: "Pro $200 · 20路",
    maxConcurrent: 20, recommendedFanOut: "4-16",
    defaultReasoningEffort: "medium", defaultQualityProfile: "deep",
    defaultMaxRevisions: 2, defaultMaxReviewRounds: 2, allowBestOfN: true, autoCritic: true,
  }),
  pro500: Object.freeze({
    id: "pro500", label: "Pro ($500/mo)", shortLabel: "Pro $500 · 24路",
    maxConcurrent: 24, recommendedFanOut: "6-20",
    defaultReasoningEffort: "medium", defaultQualityProfile: "deep",
    defaultMaxRevisions: 2, defaultMaxReviewRounds: 2, allowBestOfN: true, autoCritic: true,
  }),
  unlimited: Object.freeze({
    id: "unlimited", label: "Unlimited / Pool", shortLabel: "Unlimited · 24路",
    maxConcurrent: 24, recommendedFanOut: "all independent slices (up to 24)",
    defaultReasoningEffort: "medium", defaultQualityProfile: "deep",
    defaultMaxRevisions: 2, defaultMaxReviewRounds: 3, allowBestOfN: true, autoCritic: true,
  }),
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
  const file = path.join(dataDir, "settings.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
  // Never replace unreadable settings or silently raise a broken cap to 24.
  const settings = JSON.parse(raw);
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Invalid settings.json. Expected a JSON object.");
  }
  return settings;
}

export function getQuotaTierConfig(dataDir) {
  const env = process.env.CODEX_SWARM_TIER;
  if (env !== undefined) return { ...QUOTA_TIERS[normalizeQuotaTier(env)], source: "env" };
  const saved = dataDir ? readSettings(dataDir).quotaTier : undefined;
  if (saved !== undefined) return { ...QUOTA_TIERS[normalizeQuotaTier(saved)], source: "settings" };
  return { ...QUOTA_TIERS.unlimited, source: "default" };
}

function writeSettings(dataDir, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "settings.json");
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function normalizeMaxConcurrent(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || ["auto", "tier", "default", "reset"].includes(trimmed)) return null;
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid maxConcurrent. Expected an integer between 1 and ${MAX_CONCURRENT_LIMIT}, or null to follow the quota tier.`);
    }
    raw = Number.parseInt(trimmed, 10);
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_CONCURRENT_LIMIT) {
    throw new Error(`Invalid maxConcurrent. Expected an integer between 1 and ${MAX_CONCURRENT_LIMIT}, or null to follow the quota tier.`);
  }
  return raw;
}

export function getMaxConcurrentConfig(dataDir = null, quotaTier = null) {
  const tier = quotaTier ?? getQuotaTierConfig(dataDir);
  const savedRaw = dataDir ? readSettings(dataDir).maxConcurrent : undefined;
  const customMaxConcurrent = savedRaw === undefined || savedRaw === null ? null : normalizeMaxConcurrent(savedRaw);
  const envRaw = process.env.CODEX_SWARM_MAX_CONCURRENT;
  if (envRaw !== undefined) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return {
        maxConcurrent: Math.min(parsed, MAX_CONCURRENT_LIMIT),
        source: "env",
        tierDefault: tier.maxConcurrent,
        customMaxConcurrent,
        limit: MAX_CONCURRENT_LIMIT,
      };
    }
  }
  if (customMaxConcurrent !== null) {
    return {
      maxConcurrent: customMaxConcurrent,
      source: "settings",
      tierDefault: tier.maxConcurrent,
      customMaxConcurrent,
      limit: MAX_CONCURRENT_LIMIT,
    };
  }
  return {
    maxConcurrent: tier.maxConcurrent,
    source: "tier",
    tierDefault: tier.maxConcurrent,
    customMaxConcurrent: null,
    limit: MAX_CONCURRENT_LIMIT,
  };
}

export function getMaxConcurrent(dataDir = null, quotaTier = null) {
  return getMaxConcurrentConfig(dataDir, quotaTier).maxConcurrent;
}

export function setQuotaTier(dataDir, tier) {
  const quotaTier = normalizeQuotaTier(tier);
  const settings = { ...readSettings(dataDir), quotaTier, updatedAt: new Date().toISOString() };
  // Explicitly selecting a tier applies that tier's default concurrency cap.
  delete settings.maxConcurrent;
  writeSettings(dataDir, settings);
  const active = getQuotaTierConfig(dataDir);
  return active.source === "env" ? { ...active, savedTier: quotaTier } : active;
}

export function setMaxConcurrent(dataDir, raw) {
  const custom = normalizeMaxConcurrent(raw);
  const settings = { ...readSettings(dataDir), updatedAt: new Date().toISOString() };
  if (custom === null) delete settings.maxConcurrent;
  else settings.maxConcurrent = custom;
  writeSettings(dataDir, settings);
  const active = getMaxConcurrentConfig(dataDir);
  return active.source === "env" ? { ...active, savedMaxConcurrent: custom } : active;
}
