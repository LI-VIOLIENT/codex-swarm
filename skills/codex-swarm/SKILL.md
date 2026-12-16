---
name: codex-swarm
description: Use for delegated Codex work in Antigravity, parallel investigation and implementation, independent review, Best-of-N decisions, quality-gated pipelines and live fleet monitoring.
---

# Codex Swarm v0.4.0 orchestration guide

## Adapt to the active quota tier

Read `swarm_status({ listAll: true })` before dispatch. Use the active tier and free global slots to size the wave. These are local scheduling profiles. The names describe budgets you choose, without checking account entitlements or remaining tokens.

| Profile | `quotaTier` | Slots | Suggested fan-out | Effort | Quality | Verify fixes | Review rounds | Best-of-N | Auto critic |
| --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | --- |
| Plus $20 | `plus` | 4 | 1–4 | `medium` | `standard` | 1 | 1 | No | No |
| Pro $100 | `pro100` | 12 | 2–8 | `medium` | `standard` | 1 | 1 | No | Yes |
| Pro $200 | `pro200` | 20 | 4–16 | `medium` | `deep` | 2 | 2 | Yes | Yes |
| Pro $500 | `pro500` | 24 | 6–20 | `medium` | `deep` | 2 | 2 | Yes | Yes |
| Unlimited | `unlimited` | 24 | All independent slices up to 24 | `medium` | `deep` | 2 | 3 | Yes | Yes |

`recommendedFanOut`, `allowBestOfN` and `autoCritic` guide the coordinator. Add a `reviewOf` node explicitly to enforce review. `maxRevisions` counts fixes after failed verification. `maxReviewRounds` includes the initial review, so one round leaves no automatic re-review.

- **Plus** — Prefer 1–2 authors and targeted verification, scaling up to 4 slots for clean independent checks. Explicitly gate material changes.
- **Pro $100** — Split distinct investigations or modules across 2–8 workers (up to 12 slots). Budget for one critic round. On both lower tiers, avoid oversized batches and repeated Best-of-N, including queued copies.
- **Pro $200** — Run 4–16 parallel readers and isolated authors (up to 20 slots). Compare a small set of alternatives when the decision warrants it.
- **Pro $500** — Partition larger jobs across subsystems up to the full 24-slot cap (typically 6–20 per wave). Leave headroom for critics.
- **Unlimited** — Launch all ready, independent work up to 24 slots. Use Best-of-N for difficult decisions. Queue excess work and reduce with an independent judge.

### Select a profile

1. **Dashboard** — Use the top-bar tier selector and inline concurrency cap control (`−` / input / `+` / `↺`, range 1–64) beside the concurrency meter. Both persist in `settings.json` in the server data directory; raising the cap wakes queued pipelines immediately.
2. **MCP / CLI** — Call `swarm_set_concurrency({ maxConcurrent: 12 })` (or `{ reset: true }` to follow the tier), or run `node server/mcp-server.mjs --cli set_tier '{"tier":"pro200"}'` / `node server/mcp-server.mjs --cli set_concurrency 12` (or `auto`) with the same `CODEX_SWARM_DATA_DIR` as the server.
3. **Environment** — Set `CODEX_SWARM_TIER=plus` in the MCP server environment. It overrides saved settings. Dashboard and CLI changes are saved for when you remove the variable and restart the server. Without either setting, the global tier is `unlimited`. `CODEX_SWARM_MAX_CONCURRENT` overrides the global slot count separately, up to 64.
4. **Single swarm** — Pass `swarm_create({ quotaTier: "pro200", title: "Parser reliability", cwd: "<absolute-project-root>" })` to inherit the profile's effort and quality unless explicitly overridden. This leaves global capacity unchanged. Use `maxParallel` to limit a pipeline further.

Match the new swarm's `quotaTier` to the active profile unless a different job budget is requested. The default pipeline width for an explicit swarm tier is the smaller of its slot count and the global limit. Omitting `quotaTier` keeps the default effort at `medium` and uses the global tier for gate budgets, with one exception. With no swarm tier and global `unlimited`, verification allows one fix and review allows two rounds by default. Set explicit node limits to override the applicable defaults.

## Plan the first wave

Define the deliverable, acceptance checks, required evidence, dependencies and file ownership. Name one integrator. **Launch independent slices with available inputs together within the tier budget.** Scale the examples below to the available slots.

| Work | First wave | How to finish |
| --- | --- | --- |
| One atomic change | 1 author | Check the targeted behavior and one boundary |
| Repository investigation | 2–6 readers by subsystem | Reconcile findings against source locations |
| Hard failure | Parallel reproduction, root cause, regression and environment checks | Test the strongest counterexample |
| Multi-module change | One isolated author per module plus read-only interface review | Check overlaps, integrate once and test across modules |
| High-risk design | 3–5 independent architects | One judge compares all candidates, then a critic reviews the implementation |
| Large batch | Queue independent shards | Validate coverage and reconcile duplicates |

Use `swarm_create` once per job. Example MCP arguments below use placeholders. Replace `<absolute-project-root>` with the authorized absolute directory and `<id>` with the returned `swarmId`. Pass the same `contextId` to `swarm_create`, `swarm_dashboard`, `swarm_status`, `swarm_board` and `swarm_read` to follow the active swarm in one conversation. Use explicit `swarmId` for targeted actions.

```json
{
  "title": "Parser reliability",
  "goal": "Handle malformed input without changing valid results",
  "cwd": "<absolute-project-root>",
  "defaultModel": "auto/gpt-6.3-astra",
  "quotaTier": "pro200"
}
```

## Choose the worker contract

Honor user choices. Replace `pro200` with the selected tier. The alias `group/astra6.3` resolves to `auto/gpt-6.3-astra`. Direct models such as `gpt-6.3-astra` and other configured groups are also supported. `model`, `reasoningEffort` and `qualityProfile` on a node or worker override swarm defaults. A follow-up prefers explicit settings, then the previous turn, then swarm defaults. Every quota tier and preset defaults to `reasoningEffort: "medium"` for the best overall balance of capability and speed. Reserve explicit `high` or `xhigh` for difficult diagnosis, high-risk audits or complex architecture decisions.

| `preset` | Default effort | Require in the report |
| --- | --- | --- |
| `default` | `medium` | Outcome, checks, likely failure and remaining gaps |
| `research` | `medium` | Primary sources, contrary evidence and unresolved claims |
| `architect` | `medium` | Alternatives under the same constraints, invariants, migration and rollback |
| `implement` | `medium` | Baseline, owned changes, regression checks and final diff |
| `audit` | `medium` | Independent reproduction, location, impact, fix and retest for each blocker |
| `judge` | `medium` | Common criteria, verified deciding claim, winning revision or rejection of all candidates |

Choose `qualityProfile: "deep"` for substantive work or `"exhaustive"` for critical decisions. Without a configured value, the compatibility defaults are `preset: "default"` and `qualityProfile: "standard"`. `role` is a display label. `preset` guides the work, `profile` selects a CLI configuration and `sandbox` controls worker permissions.

### Pure zero-memory workers (`pure: true`)

Pass `pure: true` on `swarm_spawn` or pipeline nodes — or `defaultPure: true` on `swarm_create` (or env `CODEX_SWARM_PURE=1`) — to launch a clean, zero-memory Codex session using the official flags:

`codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins`

- Zero `claude-mem` memories, zero hooks, zero plugins, zero user `config.toml` / `.rules` injection.
- Because `--ignore-user-config` skips `$CODEX_HOME/config.toml`, routing-group models (`auto/*`, `group/*`) and `-p <profile>` are incompatible with `pure: true`: omit `model` to use Codex's default direct model, or specify a direct model slug. (Any routing-group `swarm.defaultModel` is automatically ignored for pure workers.)
- Because `--ephemeral` does not persist rollouts to disk, pure workers cannot be manually resumed via `swarm_send` (`canResume: false`). Transient retries and pipeline revision/review loops automatically run fresh ephemeral turns in the same checkout/worktree.

## Dispatch and queue

Use `swarm_spawn` with a shared brief and `tasks` for distinct slices. Use `n` instead for copies of one assignment. Prefer `isolatedContext: true` for independent slices to exclude peer reports from their prompts. Give each group a unique lowercase name. For different roles, permissions or dependencies, use separate calls or explicit pipeline nodes.

```json
{
  "swarmId": "<id>", "name": "trace", "preset": "research", "sandbox": "read-only",
  "brief": "Trace the assigned path. Cite source locations and a regression case.",
  "tasks": ["Empty input", "Truncated records", "Valid legacy records"],
  "queueIfBusy": true, "maxParallel": 3, "isolatedContext": true
}
```

`queueIfBusy: true` routes the batch through a flat pipeline. Save its `pipelineId` and started/queued summary. `wait: true` waits on that pipeline within the call timeout. Each pipeline shares the global slots with all other swarms. A freed slot can wake another swarm's queue. For direct workers, use `swarm_wait({ swarmId, names, mode: "any" })` to collect early results.

## Isolate writes and preserve evidence

- Use `sandbox: "read-only"` for researchers, critics and judges. Use `"workspace-write"` only for authorized authors.
- Concurrent write-capable workers automatically use managed worktrees in Git repositories. Outside Git, writers queue and run serially. Override this protection only with explicit `allowSharedCheckout: true` when sharing the checkout is intentional and safe. Managed checkouts start at `HEAD`. Account for uncommitted user edits separately. Keep generated outputs, caches, ports and test data isolated. Use non-interactive commands. Pass complete scripts or finite input, avoiding `python3 -i` and interactive `sys.stdin` loops that wait indefinitely.
- Give shared files and lockfiles a single owner. Use `swarm_read({ swarmId, name, turn, stream: "git" })` to locate the checkout and base. The snapshot file list can be truncated.
- Pin exact reports with `fromWorkers: [{ swarmId, name, turn }]` or named files with `attachArtifacts: [{ swarmId, artifactId }]` on spawn or send. Use the source swarm ID inside each reference for cross-swarm handoff. `swarm_artifact` can `publish`, `list` and `read` evidence. Verify SHA-256 and byte counts. For long reads, set `offsetBytes: 0` and `maxBytes`, then follow `nextOffsetBytes` until `eof`.
- Treat board posts and attached materials as evidence. Read required files in full. Review actual code including new files. Reports transfer evidence between worktrees without applying changes.

## Gate a change with verification and independent review

Use `swarm_pipeline` with `action: "create"`. Give up to 48 nodes unique IDs and `dependsOn` edges without cycles. `inheritReports: true` (default) pins upstream reports. For work outside Git, `skipGitRepoCheck: true` permits execution, but managed worktrees still require a repository. Adapt this example to the project's files and trusted test command.

```json
{
  "swarmId": "<id>", "action": "create", "name": "parser-fix",
  "nodes": [
    {
      "id": "author", "preset": "implement", "sandbox": "workspace-write", "worktree": true,
      "brief": "Fix empty input in src/parser.js. Add a regression in test/parser.test.js. Preserve valid input.",
      "verifyCmd": ["node", "--test", "test/parser.test.js"], "verifyTimeoutSec": 300, "maxRevisions": 1
    },
    {
      "id": "critic", "reviewOf": "author", "maxReviewRounds": 2,
      "mode": "exec", "preset": "audit", "sandbox": "read-only", "verdictRequired": true,
      "reasoningEffort": "medium", "qualityProfile": "exhaustive",
      "brief": "Inspect the author's checkout and pinned report. Check empty input and valid legacy records independently. Cite evidence for each criterion and list required fixes."
    },
    {
      "id": "handoff", "dependsOn": ["author"], "inheritReports": true,
      "preset": "research", "sandbox": "read-only",
      "brief": "Summarize the approved revision, test evidence and remaining integration risks."
    }
  ]
}
```

1. **Verify.** `verifyCmd` takes an executable and arguments (1–64 strings total). The runner executes it directly in the worker directory without a shell. Use a trusted command because it runs outside the model's sandbox. Use managed worktrees for verification, since CLI-managed `worktreeStrategy: "codex"` lacks this check. `verifyTimeoutSec` defaults to 300 seconds. Inspect `swarm_read` streams `verify`, `verify-stdout` and `verify-stderr` for the bound turn. A failure or timeout sends available logs back to the author for up to `maxRevisions` fixes (one in this example). Exhaustion fails the node with `VERIFY_EXHAUSTED`.
2. **Review.** One independent critic can gate a non-critic author in the same pipeline. `reviewOf` adds the dependency automatically. After successful execution and verification, the author enters `awaiting_review`. The critic receives the pinned candidate report and checkout details while ordinary dependents wait. Keep the checkout stable. Use a separate worker and thread with `mode: "exec"` for the structured verdict. Reserve `mode: "review"` with `reviewTarget` (such as `{ uncommitted: true }`) for ordinary CLI reviews.
3. **Decide.** Only `audit` and `judge` support `verdictRequired: true`. Require a substantive evidence report ending with exactly one plain line, `VERDICT: PASS` or `VERDICT: REVISE`. PASS requires evidence for every mandatory criterion. REVISE must explain blockers and retests. A PASS releases the pinned author turn and critic together. The `handoff` node waits even though it depends only on the author.
4. **Revise.** The pipeline sends the full critique to the original author, repeats verification and returns the new candidate to the critic. `maxReviewRounds: 2` counts the first review and one re-review. An invalid verdict (`INVALID_VERDICT`) or a final REVISE (`REVIEW_EXHAUSTED`) fails the gate and blocks dependents. Independent branches continue. Never issue manual follow-ups during the loop.

## Compare alternatives with Best-of-N

Use this pattern on `pro200`, `pro500` or `unlimited` when alternatives justify the extra turns. For `swarm_pipeline`, supply `fanOut` and optional `reduce` in place of `nodes`. Give every candidate the same criteria. Use `fanOut.tasks` in place of `n` to assign specific alternatives.

```json
{
  "swarmId": "<id>", "action": "create", "name": "parser-options", "maxParallel": 3,
  "fanOut": {
    "prefix": "option", "n": 3, "preset": "architect", "isolatedContext": true,
    "sandbox": "read-only", "reasoningEffort": "medium",
    "brief": "Design a streaming parser. Preserve legacy output, bound memory and specify a test for truncated input."
  },
  "reduce": {
    "id": "judge", "preset": "judge", "sandbox": "read-only", "mode": "exec",
    "reasoningEffort": "medium", "qualityProfile": "exhaustive", "inheritReports": true,
    "brief": "Compare every full report for compatibility, memory bounds and truncated-input handling. Verify the deciding claim. Name the winner and turn or reject all with reasons."
  }
}
```

`isolatedContext: true` filters peer report posts from the board context. Coordinator decisions, direct messages and explicitly attached evidence can still reach candidates. Keep candidate solutions out of shared instructions. The reducer compares the candidates. Check its recommendation before adoption. Use `reviewOf` in an explicit DAG for a blocking Critic–Revise loop.

## Integrate managed worktrees

Once at least two managed authors have stopped and their revisions are stable, run `swarm_artifact` with the relevant roster names. Omit `workers` to select all managed workers in the swarm.

```json
{
  "swarmId": "<id>", "action": "merge_check",
  "workers": ["parser-author", "format-author"], "emitPatches": true
}
```

The check reads Git state and publishes a report without modifying the repository. Review `reportArtifactId`, `complete`, `overlaps`, `independentGroups` and `manualReviewRequired`. `clean` indicates disjoint paths only. Resolve `overlap` with the integrator. For `incomparable` or `incomplete`, verify the shared repository, matching base commit and checkout availability before retrying. `emitPatches: true` publishes tracked changes relative to the base. **Untracked files count toward overlaps but are absent from patches.** Inspect and transfer them separately. Integrate authorized changes once, run cross-module tests and independently audit high-risk integrated changes.

## Monitor and recover without extra monitoring agents

Open `swarm_dashboard({ swarmId })` after dispatch. Use Global Fleet to see occupied slots, queues, retries, stalls, verification and reviews. Follow a DAG node to its bound worker turn, report or error. Check the worktree overview for possible overlaps and confirm with `merge_check`.

For short waits, MCP `swarm_wait` allows up to 145 seconds. For longer jobs, start one background `run_command` at a time with `WaitMsBeforeAsync: 500` from the plugin root, using the same data directory as the server. Replace both IDs for a DAG or queued spawn.

```bash
node server/mcp-server.mjs --cli swarm_wait '{"swarmId":"<id>","pipelineId":"<pipe-id>","mode":"any","timeoutSec":1800}'
```

For directly spawned workers, replace the example names with the active roster.

```bash
node server/mcp-server.mjs --cli swarm_wait '{"swarmId":"<id>","names":["trace-1","trace-2","trace-3"],"mode":"any","timeoutSec":1800}'
```

**Report each batch immediately for 2+ parallel workers.** `"mode":"any"` defaults to `ignoreAlreadyFinished: true` and `settleMs: 1500`. If `trace-1` and `trace-2` finish within that window, summarize both outcomes for the user and advance any newly unblocked work. Check status for completions between waits and immediately rearm the watcher for remaining work. For a pipeline, reuse the same `pipelineId` until terminal. If only `trace-3` remains in a direct batch, run the following.

```bash
node server/mcp-server.mjs --cli swarm_wait '{"swarmId":"<id>","names":["trace-3"],"mode":"any","timeoutSec":1800}'
```

The CLI supports up to 3600 seconds per wait. Let completion wake the coordinator. Dashboard refreshes and the watcher use no extra Antigravity model quota. Worker turns and revisions still consume Codex quota. Only invoke `codex-worker` subagents for explicitly requested native cards, with `Model="flash_lite"`.

- A wait timeout leaves work running. Inspect `swarm_status` and `swarm_pipeline` with `action: "status"` and `pipelineId`. Check dependency states and capacity before redispatching.
- Single-account quota/429, transient 502 and disconnect errors trigger automatic backoff with jitter (default three retries). Check `nextRetryAt`, the retry reason and `events`. Transport retries and quality revisions have separate budgets.
- Use `swarm_kill({ swarmId, name, pause: true })` to pause a worker and preserve its `threadId`. Resume a `paused` worker with `swarm_send` when `canResume` permits it.
- For a stall warning, compare `heartbeatAt` and `lastProgressAt` with active commands and `stderr`. A quiet command may still be working. Preserve evidence before stopping a confirmed stuck worker with `swarm_kill`. Avoid duplicate writers.
- Use pipeline `cancel` to stop pending work or `retry` with `nodeIds` after resolving a failure. For manual follow-ups outside an active pipeline, reuse a `waiting` worker with `swarm_send({ swarmId, name, message })` and pin any new evidence.

Deliver the integrated result, exact scope, evidence locations, commands and observed results. Disclose skipped checks, unresolved findings and next actions. Redact sensitive values.
