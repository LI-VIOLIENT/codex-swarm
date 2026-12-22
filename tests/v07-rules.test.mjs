import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeTool, TOOLS } from "../server/mcp-server.mjs";
import {
  addCustomRule,
  extractWorkerRulesSection,
  formatRulesFile,
  getCustomRules,
  MAX_RULES_BYTES,
  MAX_WORKER_RULES_BYTES,
  parseRuleItems,
  removeCustomRule,
  resetCustomRules,
  resolveCustomRulesPath,
  RULES_FRONTMATTER,
  setCustomRules,
  stripFrontmatter,
} from "../server/rules.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";

const MCP_SERVER = path.resolve(import.meta.dirname, "..", "server", "mcp-server.mjs");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rulesPaths(dir) {
  const rulesFile = path.join(dir, "rules", "AGENTS.local.md");
  return { rulesFile, opts: { rulesFile } };
}

async function waitFor(fn, timeoutMs = 8_000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("1. getCustomRules on missing file, addCustomRule initializes frontmatter, and deduplicates", (t) => {
  const dir = mkTmp("cs-rules-1-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { rulesFile, opts } = rulesPaths(dir);

  const before = getCustomRules(opts);
  assert.equal(before.path, path.resolve(rulesFile));
  assert.equal(before.exists, false);
  assert.equal(before.content, "");
  assert.equal(before.body, "");
  assert.equal(before.workerRules, "");
  assert.deepEqual(before.items, []);
  assert.equal(before.bytes, 0);
  assert.equal(before.maxBytes, MAX_RULES_BYTES);
  assert.equal(before.updatedAt, null);

  const added = addCustomRule({ rule: "OMP 完成后须经 Self(Neon) 审核", title: "Review Gate" }, opts);
  assert.equal(added.added, true);
  assert.equal(added.duplicate, false);
  assert.equal(added.exists, true);
  const raw = fs.readFileSync(rulesFile, "utf8");
  assert.ok(raw.startsWith("---\ntrigger: always_on\n---\n\n"));
  assert.ok(raw.includes("# Codex Swarm Personal Rules (Local Overrides)"));
  assert.ok(raw.includes("## Coordinator Rules"));
  assert.ok(raw.includes("- **Review Gate**: OMP 完成后须经 Self(Neon) 审核"));
  assert.equal(added.items.length, 1);
  assert.equal(added.items[0].section, "coordinator");
  assert.equal(added.items[0].index, 1);
  assert.equal(added.items[0].text, "**Review Gate**: OMP 完成后须经 Self(Neon) 审核");
  assert.ok(added.updatedAt);

  // Duplicate with different whitespace/casing and a different title must not mutate the file.
  const dup = addCustomRule({ rule: "  omp 完成后须经   self(neon) 审核  ", title: "Other Title" }, opts);
  assert.equal(dup.added, false);
  assert.equal(dup.duplicate, true);
  assert.equal(fs.readFileSync(rulesFile, "utf8"), raw);

  // Duplicate against free-form prose body lines.
  assert.equal(setCustomRules({ content: "Always cite exact file paths.\n" }, opts).saved, true);
  const dupProse = addCustomRule({ rule: "always cite exact FILE paths." }, opts);
  assert.equal(dupProse.added, false);
  assert.equal(dupProse.duplicate, true);

  // Validation errors and atomic writes (no leftover temp files).
  assert.throws(() => addCustomRule({ rule: "   " }, opts), /non-empty string/);
  assert.throws(() => addCustomRule({ rule: "x", scope: "crew" }, opts), /scope must be/);
  assert.deepEqual(fs.readdirSync(path.dirname(rulesFile)), ["AGENTS.local.md"]);
});

test("2. coordinator vs worker scope, worker section extraction (English & Chinese), and 4000-byte truncation", (t) => {
  const dir = mkTmp("cs-rules-2-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { opts } = rulesPaths(dir);

  addCustomRule({ rule: "Coordinator prefer terse output" }, opts);
  addCustomRule({ rule: "Worker run tests before done", title: "Verify", scope: "worker" }, opts);
  let res = getCustomRules(opts);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].section, "coordinator");
  assert.equal(res.items[0].text, "Coordinator prefer terse output");
  assert.equal(res.items[1].section, "worker");
  assert.equal(res.items[1].text, "**Verify**: Worker run tests before done");
  assert.ok(res.body.includes("## Coordinator Rules"));
  assert.ok(res.body.includes("## Worker Rules"));
  assert.equal(res.workerRules, "- **Verify**: Worker run tests before done");
  assert.ok(!res.workerRules.includes("Coordinator prefer terse output"));

  // Chinese headings are recognized for both sections.
  setCustomRules({
    content: "# 标题\n\n## 个人自定义规则\n- 保持简洁\n\n## Worker 规则\n- 修改前先读代码\n- 结束时汇报验证命令\n",
  }, opts);
  res = getCustomRules(opts);
  assert.equal(res.workerRules, "- 修改前先读代码\n- 结束时汇报验证命令");
  assert.equal(res.items.find((it) => it.text === "保持简洁").section, "coordinator");
  assert.equal(res.items.find((it) => it.text === "修改前先读代码").section, "worker");

  // Heading matching is case-insensitive and stops at the next level-2 heading.
  assert.equal(extractWorkerRulesSection("## worker rules\n- A\n## Next\n- B"), "- A");
  assert.equal(extractWorkerRulesSection("## Worker 规则\n- 规则一\n### Sub\n- 嵌套\n## Other\n- x"), "- 规则一\n### Sub\n- 嵌套");
  assert.equal(extractWorkerRulesSection("## Coordinator Rules\n- x"), "");
  assert.equal(extractWorkerRulesSection(""), "");
  assert.equal(extractWorkerRulesSection("## Worker Rules\n- keep\n# Top Heading\n- drop"), "- keep");
  const h1Items = parseRuleItems("## Worker Rules\n- worker bullet\n# Top Heading\n- coordinator bullet");
  assert.deepEqual(h1Items.map((it) => [it.section, it.text]), [["worker", "worker bullet"], ["coordinator", "coordinator bullet"]]);

  // Headings and bullets inside fenced code blocks are ignored.
  const fencedWorker = extractWorkerRulesSection("## Worker Rules\n- real rule\n```md\n# Not a boundary\n## Not a section\n- fake rule\n```\n- after fence");
  assert.ok(fencedWorker.includes("- real rule"));
  assert.ok(fencedWorker.includes("# Not a boundary"));
  assert.ok(fencedWorker.includes("- fake rule"));
  assert.ok(fencedWorker.includes("- after fence"));
  assert.equal(extractWorkerRulesSection("```md\n## Worker Rules\n- fake\n```\n## Coordinator Rules\n- real"), "");
  assert.equal(extractWorkerRulesSection("## Worker Rules\n- tilde keep\n~~~\n# Nope\n- fake\n~~~\n- tilde after"), "- tilde keep\n~~~\n# Nope\n- fake\n~~~\n- tilde after");
  const fenceItems = parseRuleItems("## Coordinator Rules\n```md\n- not a rule\n## Worker Rules\n- fake\n```\n- real rule");
  assert.deepEqual(fenceItems.map((it) => [it.section, it.text]), [["coordinator", "real rule"]]);

  // Worker section truncates on a line boundary under 4,000 bytes.
  const longLines = Array.from({ length: 200 }, (_, i) => `- worker rule line ${String(i).padStart(3, "0")} ${"x".repeat(30)}`);
  const extracted = extractWorkerRulesSection(`## Worker Rules\n${longLines.join("\n")}`);
  const extractedBytes = Buffer.byteLength(extracted, "utf8");
  assert.ok(extractedBytes <= MAX_WORKER_RULES_BYTES);
  assert.ok(extractedBytes > MAX_WORKER_RULES_BYTES - 80);
  assert.ok(extracted.split("\n").every((line) => longLines.includes(line)), "truncation must end on complete line boundaries");

  // A single oversized line still respects the byte cap without splitting UTF-8 code points.
  const singleLine = extractWorkerRulesSection(`## Worker Rules\n${"规".repeat(3000)}`);
  assert.ok(Buffer.byteLength(singleLine, "utf8") <= MAX_WORKER_RULES_BYTES);
  assert.equal(Buffer.byteLength(singleLine, "utf8") % 3, 0);
  assert.ok(singleLine.length > 0);

  // Section locators ignore fenced fake headings and H1 boundaries stop insertion.
  setCustomRules({
    content: "# Title\n\n```md\n## Worker Rules\n- sample bullet\n```\n\n## Coordinator Rules\n- real coordinator rule\n",
  }, opts);
  const addedWorker = addCustomRule({ rule: "real worker rule", scope: "worker" }, opts);
  assert.equal(addedWorker.added, true);
  assert.ok(addedWorker.body.includes("```md\n## Worker Rules\n- sample bullet\n```"));
  assert.ok(addedWorker.body.endsWith("## Worker Rules\n- real worker rule"));
  assert.deepEqual(addedWorker.items.map((it) => [it.section, it.text]), [
    ["coordinator", "real coordinator rule"],
    ["worker", "real worker rule"],
  ]);

  setCustomRules({ content: "## Worker Rules\n- worker one\n# Top Heading\n- not worker\n" }, opts);
  const updated = addCustomRule({ rule: "worker two", scope: "worker" }, opts);
  assert.ok(updated.body.includes("- worker one\n- worker two\n\n# Top Heading"));
  assert.deepEqual(updated.items.map((it) => [it.section, it.text]), [
    ["worker", "worker one"],
    ["worker", "worker two"],
    ["coordinator", "not worker"],
  ]);

  setCustomRules({ content: "## Coordinator Rules\n```\n- use omp\n```\n" }, opts);
  const addedAfterFence = addCustomRule({ rule: "use omp" }, opts);
  assert.equal(addedAfterFence.added, true, "bullets inside code fences must not dedupe real rules");
  assert.equal(addedAfterFence.items.length, 1);
  assert.equal(addedAfterFence.items[0].text, "use omp");
});

test("3. removeCustomRule by 1-based index and case-insensitive match, cleanup, and prose preservation", (t) => {
  const dir = mkTmp("cs-rules-3-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { rulesFile, opts } = rulesPaths(dir);

  addCustomRule({ rule: "First rule", title: "One" }, opts);
  addCustomRule({ rule: "Second rule" }, opts);
  addCustomRule({ rule: "Worker rule alpha", scope: "worker" }, opts);

  let state = getCustomRules(opts);
  assert.deepEqual(state.items.map((it) => [it.index, it.section, it.text]), [
    [1, "coordinator", "**One**: First rule"],
    [2, "coordinator", "Second rule"],
    [3, "worker", "Worker rule alpha"],
  ]);

  let res = removeCustomRule({ index: 2 }, opts);
  assert.equal(res.removed, "Second rule");
  assert.equal(res.items.length, 2);
  assert.deepEqual(res.items.map((it) => it.index), [1, 2]);
  assert.ok(!res.body.includes("Second rule"));

  res = removeCustomRule({ match: "worker RULE Alpha" }, opts);
  assert.equal(res.removed, "Worker rule alpha");
  assert.equal(res.items.length, 1);
  assert.ok(!res.body.includes("Worker rule alpha"));
  assert.ok(!res.body.includes("## Worker Rules"), "empty worker section is pruned");
  assert.ok(res.exists);

  res = removeCustomRule({ index: 1 }, opts);
  assert.equal(res.removed, "**One**: First rule");
  assert.equal(res.exists, false);
  assert.equal(res.items.length, 0);
  assert.equal(fs.existsSync(rulesFile), false);

  assert.throws(() => removeCustomRule({}, opts), /Provide either/);
  assert.throws(() => removeCustomRule({ index: 1 }, opts), /No rule found/);
  assert.throws(() => removeCustomRule({ match: "nope" }, opts), /No rule matches/);
  addCustomRule({ rule: "Only rule" }, opts);
  assert.throws(() => removeCustomRule({ index: 9 }, opts), /No rule found at index 9/);

  // User prose is preserved when the last bullet is removed.
  setCustomRules({ content: "# Notes\n\nKeep this prose.\n\n## Coordinator Rules\n- Temporary bullet\n" }, opts);
  res = removeCustomRule({ match: "temporary" }, opts);
  assert.equal(res.exists, true);
  assert.equal(res.removed, "Temporary bullet");
  assert.ok(res.body.includes("Keep this prose."));
  assert.ok(res.body.includes("# Notes"));
  assert.ok(!res.body.includes("Temporary bullet"));
  assert.ok(!res.body.includes("## Coordinator Rules"));

  // Multi-line bullet continuation lines are removed with the bullet.
  setCustomRules({ content: "## Coordinator Rules\n- Multi line first\n  continuation line\n" }, opts);
  res = removeCustomRule({ index: 1 }, opts);
  assert.equal(res.exists, false);
  assert.equal(fs.existsSync(rulesFile), false);

  // parseRuleItems includes continuation lines, so remove-by-match works on the second line.
  setCustomRules({ content: "## Coordinator Rules\n- First line of rule\n  second line target\n- Other rule\n" }, opts);
  const parsed = getCustomRules(opts);
  assert.equal(parsed.items[0].text, "First line of rule second line target");
  assert.equal(parsed.items[1].text, "Other rule");
  res = removeCustomRule({ match: "SECOND LINE TARGET" }, opts);
  assert.equal(res.removed, "First line of rule second line target");
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, "Other rule");

  // Continuation lines must not false-positive dedupe against short new rules.
  setCustomRules({ content: "## Coordinator Rules\n- Follow all repository rules carefully\n  carefully\n" }, opts);
  const continuationAdded = addCustomRule({ rule: "carefully" }, opts);
  assert.equal(continuationAdded.added, true);
  assert.equal(continuationAdded.items.length, 2);
});

test("4. setCustomRules frontmatter normalization, empty deletion, 24KB limit, helpers, and reset", (t) => {
  const dir = mkTmp("cs-rules-4-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { rulesFile, opts } = rulesPaths(dir);

  assert.equal(resolveCustomRulesPath({ pluginRoot: dir }), path.resolve(path.join(dir, "rules", "AGENTS.local.md")));
  assert.equal(resolveCustomRulesPath({ rulesFile: path.join(dir, "custom.md") }), path.resolve(path.join(dir, "custom.md")));
  const prevEnv = process.env.CODEX_SWARM_RULES_FILE;
  process.env.CODEX_SWARM_RULES_FILE = path.join(dir, "env.md");
  try {
    assert.equal(resolveCustomRulesPath({ pluginRoot: dir }), path.resolve(path.join(dir, "env.md")));
    assert.equal(resolveCustomRulesPath({ rulesFile: path.join(dir, "explicit.md") }), path.resolve(path.join(dir, "explicit.md")));
  } finally {
    if (prevEnv === undefined) delete process.env.CODEX_SWARM_RULES_FILE;
    else process.env.CODEX_SWARM_RULES_FILE = prevEnv;
  }

  assert.equal(RULES_FRONTMATTER, "---\ntrigger: always_on\n---\n");
  const stripped = stripFrontmatter("---\ntrigger: always_on\n---\n\n# Title\n\nBody\n");
  assert.ok(stripped.frontmatter.includes("trigger: always_on"));
  assert.equal(stripped.body.trim(), "# Title\n\nBody");
  assert.equal(formatRulesFile("  \n "), "");
  assert.equal(formatRulesFile("# Title"), "---\ntrigger: always_on\n---\n\n# Title\n");

  // BOM/CRLF/leading blank lines are normalized before frontmatter parsing.
  const crlfStripped = stripFrontmatter("\uFEFF\r\n---\r\ntrigger: always_on\r\n---\r\n\r\n# CRLF Title\r\n");
  assert.ok(crlfStripped.frontmatter.includes("trigger: always_on"));
  assert.equal(crlfStripped.body.trim(), "# CRLF Title");
  assert.equal(stripFrontmatter("\n\n---\ntrigger: always_on\n---\nBody").body.trim(), "Body");

  // YAML-shaped frontmatter with comments/indented lists is stripped; Markdown between horizontal rules is not.
  const yamlRich = stripFrontmatter("---\n# comment\ntrigger: always_on\ntags:\n  - a\n  - b\n---\nBody\n");
  assert.ok(yamlRich.frontmatter.includes("trigger: always_on"));
  assert.equal(yamlRich.body.trim(), "Body");
  const horizontalRules = "---\nNot a mapping, just markdown prose\n\nSecond paragraph\n---\n\nAfter";
  const hrParsed = stripFrontmatter(horizontalRules);
  assert.equal(hrParsed.frontmatter, null);
  assert.ok(hrParsed.body.startsWith("---\nNot a mapping, just markdown prose"));
  assert.equal(stripFrontmatter("---\n# Just a heading\n---\nBody").frontmatter, null);
  assert.equal(stripFrontmatter("---\ntrigger: always_on\nplain paragraph line\n---\nBody").frontmatter, null);

  // Auto-prepend frontmatter when missing.
  let res = setCustomRules({ content: "# Rules\n\n- Do the thing\n" }, opts);
  assert.equal(res.saved, true);
  assert.equal(res.exists, true);
  let raw = fs.readFileSync(rulesFile, "utf8");
  assert.equal(raw.match(/trigger: always_on/g)?.length, 1);
  assert.ok(raw.startsWith("---\ntrigger: always_on\n---\n\n# Rules"));
  assert.equal(res.body, "# Rules\n\n- Do the thing");
  assert.equal(res.items[0].text, "Do the thing");

  // Pasted frontmatter is normalized down to a single canonical block.
  res = setCustomRules({ content: "---\ntrigger: always_on\n---\n\n## Coordinator Rules\n- Rule A\n" }, opts);
  raw = fs.readFileSync(rulesFile, "utf8");
  assert.equal(raw.match(/trigger: always_on/g)?.length, 1);
  assert.ok(raw.includes("- Rule A"));
  assert.ok(!stripFrontmatter(raw).body.includes("trigger: always_on"));

  res = setCustomRules({ content: "---\ntrigger: always_on\n---\n---\ntrigger: always_on\n---\n\n## Coordinator Rules\n- Rule B\n" }, opts);
  raw = fs.readFileSync(rulesFile, "utf8");
  assert.equal(raw.match(/trigger: always_on/g)?.length, 1);
  assert.ok(raw.includes("- Rule B"));
  assert.ok(!stripFrontmatter(raw).body.includes("trigger: always_on"));

  // CRLF and leading blank lines in pasted frontmatter normalize cleanly to LF.
  res = setCustomRules({ content: "\r\n---\r\ntrigger: always_on\r\n---\r\n\r\n## Coordinator Rules\r\n- CRLF Rule\r\n" }, opts);
  raw = fs.readFileSync(rulesFile, "utf8");
  assert.equal(raw.includes("\r"), false);
  assert.equal(raw.match(/trigger: always_on/g)?.length, 1);
  assert.ok(raw.includes("- CRLF Rule"));

  // A body that starts with Markdown horizontal rules must be preserved, not mistaken for frontmatter.
  res = setCustomRules({ content: horizontalRules }, opts);
  raw = fs.readFileSync(rulesFile, "utf8");
  assert.equal(raw.match(/trigger: always_on/g)?.length, 1);
  assert.ok(raw.includes("---\nNot a mapping, just markdown prose"));
  assert.ok(raw.includes("Second paragraph"));
  assert.equal(res.body, horizontalRules);

  // Reject > 24,000 bytes without touching the existing file.
  const huge = `## Coordinator Rules\n- ${"x".repeat(MAX_RULES_BYTES)}\n`;
  assert.throws(() => setCustomRules({ content: huge }, opts), /exceed 24000 bytes/);
  assert.equal(fs.readFileSync(rulesFile, "utf8"), raw);
  const nearLimit = setCustomRules({ content: `## Coordinator Rules\n- ${"y".repeat(MAX_RULES_BYTES - 100)}\n` }, opts);
  assert.equal(nearLimit.saved, true);
  assert.ok(nearLimit.bytes <= MAX_RULES_BYTES);
  assert.throws(() => addCustomRule({ rule: "z".repeat(MAX_RULES_BYTES) }, opts), /exceed 24000 bytes/);
  assert.equal(fs.readFileSync(rulesFile, "utf8").match(/z{10}/), null);

  // Empty body (including frontmatter-only content) deletes the file.
  res = setCustomRules({ content: "---\ntrigger: always_on\n---\n\n   " }, opts);
  assert.equal(res.deleted, true);
  assert.equal(res.exists, false);
  assert.equal(fs.existsSync(rulesFile), false);
  res = setCustomRules({ content: "" }, opts);
  assert.equal(res.deleted, true);
  assert.equal(res.exists, false);

  // Reset is idempotent.
  setCustomRules({ content: "## Coordinator Rules\n- Reset me\n" }, opts);
  assert.equal(fs.existsSync(rulesFile), true);
  const reset = resetCustomRules(opts);
  assert.equal(reset.reset, true);
  assert.equal(reset.exists, false);
  assert.equal(fs.existsSync(rulesFile), false);
  assert.equal(resetCustomRules(opts).reset, true);
});

test("5. codex_rules, app_get_rules, app_save_rules, and CLI dispatcher via executeTool", async (t) => {
  const dir = mkTmp("cs-rules-5-");
  const dataDir = path.join(dir, "data");
  const { rulesFile, opts } = rulesPaths(dir);
  const rt = new SwarmRuntime(dataDir, { rulesFile });
  t.after(async () => {
    await rt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
  const rulesTool = byName.get("codex_rules");
  assert.ok(rulesTool, "codex_rules must be registered in TOOLS");
  assert.deepEqual(rulesTool.inputSchema.properties.action.enum, ["get", "add", "set", "remove", "reset"]);
  assert.deepEqual(rulesTool.inputSchema.required, ["action"]);
  assert.deepEqual(rulesTool.inputSchema.properties.scope.enum, ["coordinator", "worker"]);
  assert.ok(rulesTool.inputSchema.properties.index);
  assert.deepEqual(byName.get("app_get_rules")._meta.ui.visibility, ["app"]);
  assert.deepEqual(byName.get("app_save_rules")._meta.ui.visibility, ["app"]);
  assert.deepEqual(Object.keys(byName.get("app_save_rules").inputSchema.properties).sort(), ["action", "content", "rule", "scope", "title"]);

  let out = await executeTool(rt, "codex_rules", { action: "get" });
  assert.equal(out.structuredContent.exists, false);
  assert.equal(out.structuredContent.path, path.resolve(rulesFile));
  assert.match(out.text, /not configured/);

  out = await executeTool(rt, "codex_rules", { action: "add", rule: "Use codex for shell-heavy work", title: "Routing", scope: "coordinator" });
  assert.equal(out.structuredContent.added, true);
  assert.equal(out.structuredContent.path, path.resolve(rulesFile));
  assert.match(out.text, /Added rule/);

  out = await executeTool(rt, "codex_rules", { action: "add", rule: "Use codex for shell-heavy work", title: "Routing", scope: "coordinator" });
  assert.equal(out.structuredContent.added, false);
  assert.equal(out.structuredContent.duplicate, true);
  assert.match(out.text, /Duplicate rule ignored/);

  out = await executeTool(rt, "codex_rules", { action: "add", rule: "Worker must run tests", scope: "worker" });
  assert.equal(out.structuredContent.workerRules, "- Worker must run tests");

  out = await executeTool(rt, "app_get_rules", {});
  assert.equal(out.structuredContent.exists, true);
  assert.equal(out.structuredContent.items.length, 2);
  assert.match(out.text, /bytes/);

  out = await executeTool(rt, "app_save_rules", { content: "## Coordinator Rules\n- Dashboard edited rule\n" });
  assert.equal(out.structuredContent.saved, true);
  assert.equal(out.structuredContent.body, "## Coordinator Rules\n- Dashboard edited rule");

  out = await executeTool(rt, "app_save_rules", { action: "add", rule: "Added via app tool", title: "UI", scope: "coordinator" });
  assert.equal(out.structuredContent.added, true);
  assert.ok(out.structuredContent.body.includes("- **UI**: Added via app tool"));

  out = await executeTool(rt, "codex_rules", { action: "set", content: "## Worker Rules\n- Worker rule via codex_rules\n" });
  assert.equal(out.structuredContent.saved, true);
  assert.equal(out.structuredContent.workerRules, "- Worker rule via codex_rules");

  out = await executeTool(rt, "codex_rules", { action: "remove", match: "worker rule via" });
  assert.equal(out.structuredContent.removed, "Worker rule via codex_rules");
  assert.equal(out.structuredContent.exists, false);

  out = await executeTool(rt, "app_save_rules", { action: "add", rule: "Temp rule" });
  assert.equal(out.structuredContent.added, true);
  out = await executeTool(rt, "app_save_rules", { action: "reset" });
  assert.equal(out.structuredContent.reset, true);
  assert.equal(out.structuredContent.exists, false);

  await assert.rejects(() => executeTool(rt, "codex_rules", { action: "bogus" }), /Unsupported codex_rules action/);
  await assert.rejects(() => executeTool(rt, "app_save_rules", { action: "bogus" }), /Unsupported app_save_rules action/);

  // CLI mode dispatches codex_rules through executeTool with CODEX_SWARM_RULES_FILE isolation.
  const cliEnv = { ...process.env, CODEX_SWARM_RULES_FILE: rulesFile };
  const cliDataDir = path.join(dir, "cli-data");
  const cliAdd = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", cliDataDir, "--cli", "codex_rules", JSON.stringify({ action: "add", rule: "CLI rule" })], { encoding: "utf8", env: cliEnv });
  assert.equal(cliAdd.status, 0, cliAdd.stderr);
  assert.match(cliAdd.stdout, /Added rule/);
  const cliGet = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", cliDataDir, "--cli", "codex_rules", JSON.stringify({ action: "get" })], { encoding: "utf8", env: cliEnv });
  assert.equal(cliGet.status, 0, cliGet.stderr);
  assert.match(cliGet.stdout, /Custom rules:/);
  assert.match(cliGet.stdout, /CLI rule/);
  const cliAliasGet = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", cliDataDir, "--cli", "rules", JSON.stringify({ action: "get" })], { encoding: "utf8", env: cliEnv });
  assert.equal(cliAliasGet.status, 0, cliAliasGet.stderr);
  assert.match(cliAliasGet.stdout, /Custom rules:/);
  assert.match(cliAliasGet.stdout, /CLI rule/);
  const cliAliasAdd = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", cliDataDir, "--cli", "rules", JSON.stringify({ action: "add", rule: "Alias added rule" })], { encoding: "utf8", env: cliEnv });
  assert.equal(cliAliasAdd.status, 0, cliAliasAdd.stderr);
  assert.match(cliAliasAdd.stdout, /Added rule/);
  const cliHelp = spawnSync(process.execPath, [MCP_SERVER, "--cli", "--help"], { encoding: "utf8" });
  assert.equal(cliHelp.status, 0, cliHelp.stderr);
  assert.match(cliHelp.stdout, /^codex-swarm v0\.7\.1 CLI/);
});

test("6. SwarmRuntime injects custom worker rules into non-pure workers only, never pure workers", async () => {
  const dir = mkTmp("cs-rules-6-");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const { rulesFile, opts } = rulesPaths(dir);
  const captured = [];
  const mockDriver = {
    async runTurn(input) {
      captured.push(input);
      return {
        status: "completed",
        error: null,
        postedDuringTurn: false,
        progressItems: 0,
        commandCount: 0,
        startupRitualCount: 0,
        interactiveHangSuspected: false,
        threadId: `mock-${input.workerName}`,
        finalAnswer: `${input.workerName} done`,
      };
    },
    async close() {},
  };
  const rt = new SwarmRuntime(dataDir, { dshDriver: mockDriver, rulesFile });
  try {
    setCustomRules({
      content: "## Coordinator Rules\n- Coordinator-only rule\n\n## Worker 规则\n- 修改前先阅读相关代码\n- 完成后汇报测试结果\n",
    }, opts);
    const meta = rt.setTitle({ title: "Rules Injection", cwd: workDir, contextId: "ctx-rules" });
    const swarmId = meta.swarmId;

    rt.addWorkers(swarmId, "coordinator", { name: "w-normal", harness: "dsh", brief: "Normal task" });
    rt.addWorkers(swarmId, "coordinator", { name: "w-pure", harness: "dsh", pure: true, brief: "Pure task" });
    await waitFor(() => {
      const session = rt.board.sessions.get(swarmId);
      return captured.length >= 2 && session.members["w-normal"].state === "waiting" && session.members["w-pure"].state === "waiting";
    });

    const normal = captured.find((entry) => entry.workerName === "w-normal");
    const pure = captured.find((entry) => entry.workerName === "w-pure");
    assert.ok(normal && pure);
    assert.equal(normal.pure, false);
    assert.equal(pure.pure, true);

    assert.ok(normal.instructions.includes("## Custom Worker Rules (from AGENTS.local.md)"));
    assert.ok(normal.instructions.includes("- 修改前先阅读相关代码"));
    assert.ok(normal.instructions.includes("- 完成后汇报测试结果"));
    assert.ok(!normal.instructions.includes("Coordinator-only rule"), "coordinator rules must not leak into workers");
    assert.ok(!normal.instructions.includes("## Worker 规则"), "injected block uses the normalized heading");

    assert.ok(!pure.instructions.includes("Custom Worker Rules"));
    assert.ok(!pure.instructions.includes("修改前先阅读相关代码"));
    assert.ok(!pure.instructions.includes("Coordinator-only rule"));

    // When only coordinator rules exist, non-pure workers must not get a custom-rules block.
    setCustomRules({ content: "## Coordinator Rules\n- Only coordinator\n" }, opts);
    rt.addWorkers(swarmId, "coordinator", { name: "w-plain", harness: "dsh", brief: "Plain task" });
    await waitFor(() => {
      const session = rt.board.sessions.get(swarmId);
      return captured.some((entry) => entry.workerName === "w-plain") && session.members["w-plain"].state === "waiting";
    });
    const plain = captured.find((entry) => entry.workerName === "w-plain");
    assert.ok(plain);
    assert.ok(!plain.instructions.includes("Custom Worker Rules"));
    assert.ok(!plain.instructions.includes("Only coordinator"));
  } finally {
    await rt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7. SwarmRuntime tolerates a directory rulesFile without crashing non-pure workers", async () => {
  const dir = mkTmp("cs-rules-7-");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  const rulesDir = path.join(dir, "rules-dir");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(rulesDir, { recursive: true });
  const captured = [];
  const mockDriver = {
    async runTurn(input) {
      captured.push(input);
      return {
        status: "completed",
        error: null,
        postedDuringTurn: false,
        progressItems: 0,
        commandCount: 0,
        startupRitualCount: 0,
        interactiveHangSuspected: false,
        threadId: `mock-${input.workerName}`,
        finalAnswer: `${input.workerName} done`,
      };
    },
    async close() {},
  };
  const rt = new SwarmRuntime(dataDir, { dshDriver: mockDriver, rulesFile: rulesDir });
  try {
    const meta = rt.setTitle({ title: "Rules Directory Fallback", cwd: workDir, contextId: "ctx-rules-dir" });
    rt.addWorkers(meta.swarmId, "coordinator", { name: "w-dir", harness: "dsh", brief: "Work without rules" });
    await waitFor(() => captured.some((e) => e.workerName === "w-dir") && rt.board.sessions.get(meta.swarmId).members["w-dir"].state === "waiting");
    const input = captured.find((e) => e.workerName === "w-dir");
    assert.ok(input.instructions.includes("You are @w-dir"));
    assert.ok(!input.instructions.includes("Custom Worker Rules"));
    assert.equal(rt.board.sessions.get(meta.swarmId).members["w-dir"].lastError, null);
  } finally {
    await rt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("8. addCustomRule strips leading bullet markers from rules and collapses newlines in titles", (t) => {
  const dir = mkTmp("cs-rules-8-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { opts } = rulesPaths(dir);

  let res = addCustomRule({ rule: "- keep it simple", title: "Rule\nTitle" }, opts);
  assert.equal(res.added, true);
  assert.equal(res.items[0].text, "**Rule Title**: keep it simple");
  res = addCustomRule({ rule: "* star bullet rule" }, opts);
  assert.equal(res.items[1].text, "star bullet rule");
  res = addCustomRule({ rule: "  -   spaced bullet  " }, opts);
  assert.equal(res.items[2].text, "spaced bullet");
  assert.ok(!res.body.includes("- - "));
  assert.throws(() => addCustomRule({ rule: "- " }, opts), /non-empty string/);
});

test("9. codex_swarm discover reports local ready/missing harnesses, default models, and onboarding status", async () => {
  const dir = mkTmp("cs-discover-9-");
  const dataDir = path.join(dir, "data");
  const rulesFile = path.join(dir, "AGENTS.local.md");
  const fakeBin = path.join(dir, "fake-bin");
  fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(fakeBin, 0o755);

  const rt = new SwarmRuntime(dataDir, {
    rulesFile,
    dshDriver: {
      listModels: () => ({ harness: "dsh", defaultModel: "deepseek-v4.1-flash-1214", models: [{ slug: "deepseek-v4.1-flash-1214", isDefault: true }] }),
      async close() {},
    },
  });
  rt.getHarnesses = () => ({
    codex: { id: "codex", label: "Codex", available: false, bin: null },
    claude: { id: "claude", label: "Claude", available: false, bin: null },
    pi: { id: "pi", label: "Pi", available: false, bin: null },
    omp: { id: "omp", label: "OMP", available: false, bin: null },
    dsh: { id: "dsh", label: "DSH", available: true, bin: fakeBin },
  });
  try {
    const before = await executeTool(rt, "codex_swarm", { action: "discover" });
    assert.ok(before.text.includes("Local Harness Discovery (1/5 ready)"));
    assert.ok(before.text.includes("- dsh (DSH): ready | defaultModel=deepseek-v4.1-flash-1214"));
    assert.ok(before.text.includes("- omp (OMP): missing"));
    assert.ok(before.text.includes("first-run onboarding recommended"));
    assert.deepEqual(before.structuredContent.readyHarnesses, ["dsh"]);
    assert.equal(before.structuredContent.missingHarnesses.length, 4);
    assert.equal(before.structuredContent.onboardingRecommended, true);
    assert.equal(before.structuredContent.rules.hasPersonalRules, false);
    assert.equal(before.structuredContent.rules.hasRoutingRules, false);

    // Non-routing personal rules alone still keep onboarding recommended.
    await executeTool(rt, "codex_rules", { action: "add", rule: "Always review diffs before merge." });
    const mid = await executeTool(rt, "codex_swarm", { action: "discover" });
    assert.equal(mid.structuredContent.rules.hasPersonalRules, true);
    assert.equal(mid.structuredContent.rules.hasRoutingRules, false);
    assert.equal(mid.structuredContent.onboardingRecommended, true);
    assert.ok(mid.text.includes("no harness routing rule yet -> first-run onboarding recommended"));

    // Persisting personal harness routing rules marks onboarding as complete.
    await executeTool(rt, "codex_rules", { action: "add", rule: "Use dsh for batch read-only tasks." });
    const after = await executeTool(rt, "codex_swarm", { action: "discover" });
    assert.equal(after.structuredContent.onboardingRecommended, false);
    assert.equal(after.structuredContent.rules.hasPersonalRules, true);
    assert.equal(after.structuredContent.rules.hasRoutingRules, true);
    assert.equal(after.structuredContent.rules.ruleCount, 2);
    assert.ok(after.text.includes("configured, 2 rule(s)"));
  } finally {
    await rt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
