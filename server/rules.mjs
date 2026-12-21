import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

export const MAX_RULES_BYTES = 24_000;
export const MAX_WORKER_RULES_BYTES = 4_000;
export const RULES_FRONTMATTER = "---\ntrigger: always_on\n---\n";
export const DEFAULT_RULES_TITLE = "# Codex Swarm Personal Rules (Local Overrides)";
export const COORDINATOR_SECTION = "## Coordinator Rules";
export const WORKER_SECTION = "## Worker Rules";

const WORKER_HEADING_RE = /^##\s+(?:Worker\s+Rules|Worker\s*规则)\s*$/i;
const COORDINATOR_HEADING_RE = /^##\s+(?:Coordinator\s+Rules|Coordinator\s*规则|个人自定义规则)\s*$/i;
const SECTION_BOUNDARY_RE = /^#{1,2}\s+/;
const ANY_HEADING_RE = /^#{1,6}\s/;
const BULLET_RE = /^[-*]\s+(.*\S)\s*$/;
const FENCE_RE = /^(`{3,}|~{3,})/;
const YAML_MAPPING_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|"[^"]+"|'[^']+')\s*:/;

function normalizeText(raw) {
  return String(raw ?? "").replace(/\uFEFF/g, "").replace(/\r\n?/g, "\n");
}

function stripLeadingBlankLines(text) {
  return text.replace(/^(?:[ \t]*\n)+/, "");
}

function isYamlFrontmatter(interior) {
  let hasMapping = false;
  for (const line of String(interior ?? "").split("\n")) {
    if (line.trim() === "") continue;
    if (/^[ \t]+/.test(line)) continue;
    if (line.startsWith("#")) continue;
    if (YAML_MAPPING_RE.test(line)) { hasMapping = true; continue; }
    return false;
  }
  return hasMapping;
}

function nextFenceState(line, fence) {
  const match = String(line).match(FENCE_RE);
  if (!fence) return match ? { ch: match[1][0], len: match[1].length } : null;
  if (match && match[1][0] === fence.ch && match[1].length >= fence.len && /^[ \t]*$/.test(line.slice(match[1].length))) return null;
  return fence;
}

export function resolveCustomRulesPath({ pluginRoot, rulesFile } = {}) {
  return path.resolve(rulesFile || process.env.CODEX_SWARM_RULES_FILE || path.join(pluginRoot || PLUGIN_ROOT, "rules", "AGENTS.local.md"));
}

export function stripFrontmatter(raw) {
  const text = stripLeadingBlankLines(normalizeText(raw));
  const match = text.match(/^---[ \t]*\n([\s\S]*?)\n?---[ \t]*(?:\n|$)/);
  if (!match || !isYamlFrontmatter(match[1])) return { frontmatter: null, body: text };
  return { frontmatter: match[0].replace(/\n$/, "").trimEnd(), body: text.slice(match[0].length) };
}

export function formatRulesFile(body) {
  const trimmed = normalizeText(body).trim();
  if (!trimmed) return "";
  return `${RULES_FRONTMATTER}\n${trimmed}\n`;
}

function truncateUtf8Lines(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const lines = text.split("\n");
  const kept = [];
  let bytes = 0;
  for (const line of lines) {
    const add = (kept.length ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (bytes + add > maxBytes) break;
    kept.push(line);
    bytes += add;
  }
  if (kept.length) return kept.join("\n").trimEnd();
  let out = "";
  let used = 0;
  for (const ch of Array.from(lines[0] || "")) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out.trimEnd();
}

export function extractWorkerRulesSection(body) {
  const lines = normalizeText(body).split("\n");
  const collected = [];
  let active = false;
  let fence = null;
  for (const line of lines) {
    const fenceLine = FENCE_RE.test(line);
    const wasInFence = fence !== null;
    fence = nextFenceState(line, fence);
    const inCode = wasInFence || fenceLine || fence !== null;
    if (!inCode) {
      if (WORKER_HEADING_RE.test(line)) { active = true; continue; }
      if (active && SECTION_BOUNDARY_RE.test(line)) break;
    }
    if (active) collected.push(line);
  }
  const section = collected.join("\n").trim();
  if (!section) return "";
  return truncateUtf8Lines(section, MAX_WORKER_RULES_BYTES);
}

function stripBoldTitle(text) {
  return String(text ?? "").replace(/^\*\*[^*]+\*\*:\s*/, "");
}

const normalizeRuleKey = (text) => String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

export function parseRuleItems(body) {
  const lines = normalizeText(body).split("\n");
  const items = [];
  let section = "coordinator";
  let fence = null;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const fenceLine = FENCE_RE.test(line);
    const wasInFence = fence !== null;
    fence = nextFenceState(line, fence);
    const inCode = wasInFence || fenceLine || fence !== null;
    if (inCode) continue;
    if (WORKER_HEADING_RE.test(line)) { section = "worker"; continue; }
    if (COORDINATOR_HEADING_RE.test(line) || SECTION_BOUNDARY_RE.test(line)) { section = "coordinator"; continue; }
    const match = line.match(BULLET_RE);
    if (!match) continue;
    let text = match[1].trim();
    let end = lineIndex + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end]) && !FENCE_RE.test(lines[end])) {
      text += ` ${lines[end].trim()}`;
      end++;
    }
    items.push({ index: items.length + 1, section, text, lineIndex });
    lineIndex = end - 1;
  }
  return items;
}

function collectBulletBlocks(body) {
  return parseRuleItems(body).map(({ text, lineIndex }) => ({ text, lineIndex }));
}

function normalizeBodyText(lines) {
  const out = [];
  for (const rawLine of lines) {
    const line = String(rawLine).replace(/\s+$/, "");
    if (line.trim() === "" && (out.length === 0 || out[out.length - 1].trim() === "")) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  return out.join("\n");
}

function assertRulesSize(fullText) {
  const bytes = Buffer.byteLength(fullText, "utf8");
  if (bytes > MAX_RULES_BYTES) {
    throw new Error(`Custom rules exceed ${MAX_RULES_BYTES} bytes (${bytes} bytes; max ${MAX_RULES_BYTES}). Shorten the rules and try again.`);
  }
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function getCustomRules(opts = {}) {
  const filePath = resolveCustomRulesPath(opts);
  let raw = "";
  let exists = false;
  let updatedAt = null;
  try {
    raw = fs.readFileSync(filePath, "utf8");
    exists = true;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (exists) {
    try { updatedAt = fs.statSync(filePath).mtime.toISOString(); } catch {}
  }
  const body = stripFrontmatter(raw).body.trim();
  return {
    path: filePath,
    exists,
    content: raw,
    body,
    workerRules: extractWorkerRulesSection(body),
    items: parseRuleItems(body),
    bytes: Buffer.byteLength(raw, "utf8"),
    maxBytes: MAX_RULES_BYTES,
    updatedAt,
  };
}

export function setCustomRules({ content } = {}, opts = {}) {
  if (typeof content !== "string") throw new Error("content must be a string.");
  const filePath = resolveCustomRulesPath(opts);
  let bodyText = normalizeText(content);
  while (true) {
    const parsed = stripFrontmatter(bodyText);
    if (parsed.frontmatter === null) { bodyText = parsed.body; break; }
    bodyText = parsed.body;
  }
  const body = bodyText.trim();
  if (!body) {
    fs.rmSync(filePath, { force: true });
    return { ...getCustomRules(opts), deleted: true };
  }
  const fullText = formatRulesFile(body);
  assertRulesSize(fullText);
  writeAtomic(filePath, fullText);
  return { ...getCustomRules(opts), saved: true };
}

function cleanRuleInput(rule) {
  return normalizeText(rule).trim().replace(/^[-*](?:\s+|$)/, "").trim();
}

function buildBulletLines(rule, title) {
  const cleaned = cleanRuleInput(rule);
  const ruleLines = cleaned.split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);
  const rawTitle = typeof title === "string" ? title : title != null ? String(title) : "";
  const cleanTitle = normalizeText(rawTitle).replace(/\s+/g, " ").trim();
  const prefix = cleanTitle ? `**${cleanTitle}**: ` : "";
  return [`- ${prefix}${ruleLines[0]}`, ...ruleLines.slice(1).map((line) => `  ${line}`)];
}

function isDuplicateRule(body, rule, bulletLines) {
  const keys = new Set();
  const add = (text) => { const key = normalizeRuleKey(text); if (key) keys.add(key); };
  for (const block of collectBulletBlocks(body)) {
    add(block.text);
    add(stripBoldTitle(block.text));
  }
  const lines = normalizeText(body).split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceLine = FENCE_RE.test(line);
    const wasInFence = fence !== null;
    fence = nextFenceState(line, fence);
    const inCode = wasInFence || fenceLine || fence !== null;
    if (inCode) continue;
    if (/^[-*]\s+/.test(line)) {
      let end = i + 1;
      while (end < lines.length && /^\s+\S/.test(lines[end]) && !FENCE_RE.test(lines[end])) end++;
      i = end - 1;
      continue;
    }
    if (/^\s+\S/.test(line)) continue;
    const trimmed = line.trim();
    if (!trimmed || ANY_HEADING_RE.test(trimmed)) continue;
    add(trimmed);
    add(stripBoldTitle(trimmed));
  }
  const contentLines = bulletLines.map((line, i) => (i === 0 ? line.replace(/^[-*]\s+/, "") : line.trim()));
  const fullKey = normalizeRuleKey(contentLines.join(" "));
  const plainKey = normalizeRuleKey(`${stripBoldTitle(contentLines[0])}${contentLines.length > 1 ? ` ${contentLines.slice(1).join(" ")}` : ""}`);
  const ruleKey = normalizeRuleKey(rule);
  return keys.has(fullKey) || keys.has(plainKey) || keys.has(ruleKey);
}

function appendBulletToSection(body, { heading, headingRe, bulletLines }) {
  let lines = normalizeText(body).trim();
  lines = lines ? lines.split("\n") : [];
  let headingIdx = -1;
  {
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceLine = FENCE_RE.test(line);
      const wasInFence = fence !== null;
      fence = nextFenceState(line, fence);
      const inCode = wasInFence || fenceLine || fence !== null;
      if (!inCode && headingRe.test(line)) { headingIdx = i; break; }
    }
  }
  if (headingIdx === -1) {
    if (!lines.length) {
      lines = [DEFAULT_RULES_TITLE, "", heading];
    } else {
      while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
      lines.push("", heading);
    }
    headingIdx = lines.length - 1;
  }
  let nextHeading = lines.length;
  {
    let fence = null;
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const fenceLine = FENCE_RE.test(line);
      const wasInFence = fence !== null;
      fence = nextFenceState(line, fence);
      const inCode = wasInFence || fenceLine || fence !== null;
      if (!inCode && SECTION_BOUNDARY_RE.test(line)) { nextHeading = i; break; }
    }
  }
  let insertAt = nextHeading;
  while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === "") insertAt--;
  lines.splice(insertAt, 0, ...bulletLines);
  const afterIdx = insertAt + bulletLines.length;
  if (afterIdx < lines.length && lines[afterIdx].trim() !== "") lines.splice(afterIdx, 0, "");
  return normalizeBodyText(lines);
}

export function addCustomRule({ rule, title, scope = "coordinator" } = {}, opts = {}) {
  if (typeof rule !== "string" || !rule.trim()) throw new Error("rule must be a non-empty string.");
  const cleanedRule = cleanRuleInput(rule);
  if (!cleanedRule) throw new Error("rule must be a non-empty string.");
  if (scope !== "coordinator" && scope !== "worker") throw new Error('scope must be "coordinator" or "worker".');
  const filePath = resolveCustomRulesPath(opts);
  const current = getCustomRules(opts);
  const bulletLines = buildBulletLines(cleanedRule, title);
  if (isDuplicateRule(current.body, cleanedRule, bulletLines)) {
    return { ...getCustomRules(opts), added: false, duplicate: true };
  }
  const heading = scope === "worker" ? WORKER_SECTION : COORDINATOR_SECTION;
  const headingRe = scope === "worker" ? WORKER_HEADING_RE : COORDINATOR_HEADING_RE;
  const nextBody = appendBulletToSection(current.body, { heading, headingRe, bulletLines });
  const fullText = formatRulesFile(nextBody);
  assertRulesSize(fullText);
  writeAtomic(filePath, fullText);
  return { ...getCustomRules(opts), added: true, duplicate: false };
}

function pruneEmptyAutoSections(lines) {
  const out = [];
  let i = 0;
  let fence = null;
  while (i < lines.length) {
    const line = lines[i];
    const fenceLine = FENCE_RE.test(line);
    const wasInFence = fence !== null;
    const nextFence = nextFenceState(line, fence);
    const inCode = wasInFence || fenceLine || nextFence !== null;
    fence = nextFence;
    if (inCode) {
      out.push(line);
      i++;
      continue;
    }
    if (WORKER_HEADING_RE.test(line) || COORDINATOR_HEADING_RE.test(line)) {
      let j = i + 1;
      let innerFence = null;
      while (j < lines.length) {
        const candidate = lines[j];
        const candidateFence = FENCE_RE.test(candidate);
        const candidateWasInFence = innerFence !== null;
        const candidateNextFence = nextFenceState(candidate, innerFence);
        const candidateInCode = candidateWasInFence || candidateFence || candidateNextFence !== null;
        innerFence = candidateNextFence;
        if (!candidateInCode && SECTION_BOUNDARY_RE.test(candidate)) break;
        j++;
      }
      const hasContent = lines.slice(i + 1, j).some((l) => l.trim() !== "");
      if (!hasContent) { i++; continue; }
    }
    out.push(line);
    i++;
  }
  return out;
}

function hasMeaningfulRulesContent(lines) {
  let fence = null;
  for (const line of lines) {
    const fenceLine = FENCE_RE.test(line);
    const wasInFence = fence !== null;
    fence = nextFenceState(line, fence);
    const inCode = wasInFence || fenceLine || fence !== null;
    if (inCode) return true;
    const trimmed = line.trim();
    if (trimmed && !ANY_HEADING_RE.test(trimmed)) return true;
  }
  return false;
}

export function removeCustomRule({ index, match } = {}, opts = {}) {
  const hasIndex = index !== undefined && index !== null;
  const hasMatch = typeof match === "string" && match.trim() !== "";
  if (!hasIndex && !hasMatch) throw new Error('Provide either "index" (1-based) or "match" to remove a rule.');
  const filePath = resolveCustomRulesPath(opts);
  const current = getCustomRules(opts);
  const items = current.items;
  let item = null;
  if (hasIndex) {
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 1) throw new Error('"index" must be a positive integer (1-based).');
    item = items.find((it) => it.index === idx) || null;
    if (!item) throw new Error(`No rule found at index ${idx} (${items.length} rule(s) present).`);
  } else {
    const needle = match.trim().toLowerCase();
    item = items.find((it) => it.text.toLowerCase().includes(needle)) || null;
    if (!item) throw new Error(`No rule matches "${match.trim()}".`);
  }
  const block = collectBulletBlocks(current.body).find((b) => b.lineIndex === item.lineIndex);
  const removedText = block?.text || item.text;
  const lines = current.body.split("\n");
  let end = item.lineIndex + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
  lines.splice(item.lineIndex, end - item.lineIndex);
  const nextLines = normalizeBodyText(pruneEmptyAutoSections(lines)).split("\n");
  if (!hasMeaningfulRulesContent(nextLines)) {
    fs.rmSync(filePath, { force: true });
    return { ...getCustomRules(opts), removed: removedText };
  }
  const fullText = formatRulesFile(nextLines.join("\n"));
  assertRulesSize(fullText);
  writeAtomic(filePath, fullText);
  return { ...getCustomRules(opts), removed: removedText };
}

export function resetCustomRules(opts = {}) {
  const filePath = resolveCustomRulesPath(opts);
  fs.rmSync(filePath, { force: true });
  return { ...getCustomRules(opts), reset: true };
}
