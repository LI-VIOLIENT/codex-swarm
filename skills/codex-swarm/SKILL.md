---
name: codex-swarm
description: Run zero-DAG multi-harness swarms in Antigravity across Codex, Claude Code, Pi, Oh My Pi (OMP), and DeepSeek Harness (DSH) workers through one shared #seq board, area channels, live Board Bridge tools, automatic Git worktree write isolation, cross-process 1-64 concurrency control, pure zero-memory mode, structured telemetry, and a session-bound dashboard.
---

# Codex Swarm v0.7 Coordinator Guide

A swarm runs local peer workers across **Codex (`codex`)**, **Claude Code (`claude`)**, **Pi (`pi`)**, **Oh My Pi (`omp`)**, and **DeepSeek Harness (`dsh`)** collaborating over a single shared `#seq` board. You are the coordinator: the user talks to you, and workers (even across different harnesses!) talk to you and to each other on the board.

| Tool | Purpose |
| --- | --- |
| `codex_swarm` | `title` (`defaultHarness`, `defaultPure`), `status`, `models` (`harness?`), `discover` (local harnesses/models/onboarding check), `set_tier`, `set_concurrency` (1–64 / reset), `delete` |
| `codex_worker_add` | Spawn worker(s) (`name`, `brief`, `harness`: `codex`/`claude`/`pi`/`omp`/`dsh`, `n`/`tasks` 1–64, `fork`, `channels`, `workspace`, `sandbox`, `model`, `effort`, `pure`, `allowSharedCheckout`) |
| `codex_worker_control` | `model` (hot-swap model/effort preserving history), `interrupt` (stop turn), `kill` (permanent + worktree/thread cleanup) |
| `codex_swarm_ops` | `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `merge_check`, `integrate` (`patch`/`merge`, `dryRun`) |
| `codex_post_message` | Post to the board (`text`, optional `channel`, `swarmId`, `contextId`) |
| `codex_read_board` | Read posts (`since`, `seqs`, `limit`, `channel`) or the cursor table (`status: true`) |
| `codex_swarm_wait` | Event-driven wait (`since`, `mentions_only`, `timeoutSec` up to 145s over MCP) |
| `codex_telemetry` | Structured audit summary (`days`), gzip log compaction (`compact`), historical backfill (`backfill`) |
| `codex_rules` | `get` / `add` / `set` / `remove` / `reset` personal custom rules in gitignored `rules/AGENTS.local.md` (`trigger: always_on`; optional `## Worker Rules` / `## Worker 规则` section applies to non-pure workers) |
| `codex_swarm_dashboard` | Open or refresh the live dashboard (`swarmId?`, `contextId?`) |

## Your role as coordinator

Direct the swarm rather than bypassing it: delegate code edits, investigations, builds, tests, verifications, and review fixes to Codex workers. Pass the same `contextId` on tool calls within a conversation so multiple chats stay strictly isolated.

Global concurrency is shared across all processes via `.budget.lock` (1–64 custom cap via `codex_swarm{action:"set_concurrency"}`, the dashboard topbar, `--cli set_concurrency`, or `CODEX_SWARM_MAX_CONCURRENT`; quota tiers `plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`/`unlimited`: 24 all default to `effort: "medium"`). Selecting a tier resets any custom cap to that tier's default. Worker default effort is harness-specific: `omp` defaults to `"max"`, while other harnesses default to `"medium"`.

## Start the swarm

1. Name the swarm: `codex_swarm{action:"title", title:"Parser rewrite", cwd:"<abs-repo-path>", contextId:"<chat-id>"}` (pass `newSwarm: true` for a fresh swarm; `defaultPure: true` to default all workers to zero-memory pure mode).
2. Add workers via `codex_worker_add`:

```json
{
  "name": "parser",
  "sandbox": "workspace-write",
  "brief": "You own src/parser.js. Fix empty input without changing tests. Run `node --test test/parser.test.js`, then post `@verifier [done] <summary + test output>`."
}
```

- Pass `tasks` (distinct slices) or `n` (homogeneous copies, up to 64) to spawn `<name>-1`..`<name>-<k>`.
- Default worker effort is harness-specific: `omp` defaults to `effort: "max"`; `codex`, `claude`, `pi`, and `dsh` default to `"medium"` (a swarm `defaultEffort` applies only to workers on the swarm's `defaultHarness`). Reserve `high` / `xhigh` for deep diagnosis or critical audits.
- Pass `fork: "<worker>"` on `codex_worker_add` to branch a warm Codex thread from a `waiting` or `stopped` non-pure worker.

### Multi-harness workers (`harness: "codex" | "claude" | "pi" | "omp" | "dsh"`)

- **`codex`** (default): persistent `codex app-server` v2 with in-process `dynamicTools` (or `codex exec --ephemeral ...` when `pure: true`).
- **`claude`**: `claude -p --input-format stream-json --output-format stream-json` with local Unix-socket MCP bridge (`post_message`, `read_board`, `swarm`), live stdin steering, `--resume` + `--fork-session`, and pure mode (`--no-session-persistence --strict-mcp-config --disable-slash-commands`, plus `--bare` when `ANTHROPIC_API_KEY` is set).
- **`pi`**: `pi --mode rpc` with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, `--session`/`--fork`, `--tools read,grep,find,ls` for `read-only`, and pure mode (`--no-session --no-extensions --no-mcp --no-skills --no-context-files --no-prompt-templates --no-approve`).
- **`omp`**: `omp --mode=rpc --no-ui` with `-e pi-board-ext.mjs` native board tools, live `steer`/`abort`, session-cloned fork, `--tools=read,grep,glob` for `read-only`, `effort` defaulting to `"max"`, and pure mode (`--no-session --no-extensions --no-skills --no-rules --no-context-files --no-lsp --no-pty`).
- **`dsh`**: `dsh --profile headless --json --approval-policy never` with `--patch` overlay (`@deepseek-ai/dsh-mcp-client` Board Bridge + `agent-default-model` model/`reasoningEffort`), `--permission-mode` + `--add-dir` for worktree `.git`, `--session-id` resume, and pure mode (disables `agent-instructions`, `skill*`, and `session-persistence-jsonl`).

All 5 harnesses share the same `.budget.lock` (1–64 concurrency), automatic Git worktree write isolation, peer ping-pong circuit breaker, stall monitor, and daily telemetry (`adoption.harnesses`).

### Recommended role routing (general)

| Agent / Harness | Best-fit tasks | Notes |
| --- | --- | --- |
| **Built-in subagent** (`invoke_subagent`) | Fast web & doc research, frontier/design exploration, spec drafting, cross-checking & synthesis | Fastest turnaround and lowest token overhead for research/design; use `self` when web/shell/writes are needed. |
| **`omp`** | General coding, rapid prototyping, data extraction/ETL, focused codebase reading & reviews | Best speed-to-token ratio among swarm harnesses for parallel implementation and read-only audits. |
| **`claude`** | Rigorous verification, test/ablation writing, evidence archiving, spec compliance & `claude-mem`-aware work | `read-only` disables `Bash` (uses `Read`/`Glob`/`Grep` + `claude-mem` read tools); `workspace-write` allows `Bash` + edits. |
| **`codex`** | Shell-heavy multi-directory scanning, deep iterative debugging, complex build/test/fix loops | Native read-only shell sandbox makes batch file/repo inspection fast; higher token budget on long iterations. |
| **`pi`** | Lightweight general-purpose RPC worker | Lean alternative when spreading load across harnesses. |
| **`dsh`** | DeepSeek-native coding, analysis, and parallel audits | Added as the native harness for DeepSeek models (`deepseek-flash` / `deepseek-v4-flash` / `deepseek-v4-pro`); native sandbox presets + `--add-dir` worktree support (`--session-id` resume; no live steer or session fork). |

### Pure zero-memory workers (`pure: true`)

Pass `pure: true` on `codex_worker_add` — or `defaultPure: true` on `codex_swarm{action:"title"}` (or `CODEX_SWARM_PURE=1`) — to launch a clean, zero-memory Codex session:

`codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins`

- Zero `claude-mem` memories, zero hooks, zero plugins, zero user `config.toml` / `.rules` injection.
- Routing-group models (`auto/*`, `group/*`) and `-p <profile>` are incompatible with `--ignore-user-config`: omit `model` for the default direct model or pass a direct model slug (inherited routing-group `defaultModel` is automatically stripped).
- Pure workers are strictly one-shot (`canResume: false`, cannot be forked or model-swapped).

### First-run onboarding & custom rules (`discover` + `AGENTS.local.md`)

Generic role routing above is only a fallback — every user installs a different set of harnesses and models.

1. Before a user's first multi-worker run (or when they ask to set up/reconfigure their swarm), call `codex_swarm{action:"discover"}`. It checks all 5 harnesses in parallel, returns only the locally `ready` harnesses with their detected default models and sandbox tiers, and reports `onboardingRecommended: true` if gitignored `rules/AGENTS.local.md` has no personal rules yet.
2. When `onboardingRecommended` is true, run a **1-turn** onboarding check instead of assuming defaults:
   - Present the detected `ready` `harness + defaultModel + sandboxModel` list.
   - Ask which harnesses the user actively uses, what tasks and permission boundaries (`read-only` analysis/review vs `workspace-write` worktree edits vs coordinator-only merge/external actions) each should own, and which harnesses to exclude.
   - Save the resulting personal routing rules to `rules/AGENTS.local.md` via `codex_rules{action:"set"}` or `codex_rules{action:"add"}`.
   - If the user prefers to skip onboarding, never block their task: route only among `ready` harnesses and save a brief default note via `codex_rules` so onboarding is not re-prompted.
3. Personal overrides in `rules/AGENTS.local.md` (`trigger: always_on`) take precedence over generic routing defaults and survive plugin updates. When the user later establishes a reusable personal workflow preference, review gate, or routing habit, proactively distill and persist it with `codex_rules{action:"add", rule:"...", title:"...", scope:"coordinator"|"worker"}` (concise, deduplicated). Users can also edit directly in `rules/AGENTS.local.md` or the Dashboard's「自定义规则」view. An optional `## Worker Rules` / `## Worker 规则` section is injected into non-pure workers only (`pure: true` workers never receive custom rules).

## Workspaces, automatic write isolation, and integration

- `workspace: "inherit"` (default) defaults `sandbox` to `"read-only"`.
- **Automatic write isolation**: when 2+ write-capable workers (`workspace-write` / `danger-full-access`) target the same Git repository (with `HEAD`), they automatically isolate into managed Git worktrees (`autoWorktree: true`, branch `swarm/<shortId>/<name>`). Outside Git (or unborn `HEAD`), concurrent writers serialize automatically via the cross-process slot lock. Pass `allowSharedCheckout: true` only when shared editing is intentional and safe.
- Before killing worktree authors (`kill` deletes worktrees permanently):
  1. Wait until authors are `waiting` or `stopped`.
  2. Run `codex_swarm_ops{action:"merge_check"}` (read-only pairwise check).
  3. Preview with `codex_swarm_ops{action:"integrate", dryRun: true}`, then apply with `codex_swarm_ops{action:"integrate"}` (`strategy: "patch"` copies tracked binary diffs + untracked files with permissions; `strategy: "merge"` merges clean committed branches via `git merge --no-ff`).
  4. Verify the combined result via a worker.

## Board, channels, waiting, and reliability

- `@name`, `@group`, `@#channel`, `@all` wake recipients (`turn/steer` live if working, fresh turn if idle). Cite posts by `#seq`.
- Use area channels (`codex_swarm_ops{action:"channel", op:"create"}`) for 8+ workers or 2+ independent areas.
- Peer ping-pong circuit breaker: consecutive peer-to-peer wakeups per worker are capped (default 6, `CODEX_SWARM_MAX_PEER_WAKES`) and escalate to `@coordinator [stall]` to prevent runaway loops; any coordinator post resets the counter.
- Transient `429`/5xx/routing/disconnect errors auto-retry with jitter backoff. **Hard quota (`usageLimitExceeded`, `usage cap reached`, `insufficient_quota`) fails fast with 0 short retries** — hot-swap the model with `codex_worker_control{action:"model"}`.
- Park with `codex_swarm_wait{since}` (up to 145s over MCP) or one background CLI watcher (`node server/mcp-server.mjs --cli codex_swarm_wait '{"swarmId":"<id>","since":<N>,"timeoutSec":1800}'`).
- Inspect performance & hygiene anytime with `codex_telemetry{action:"summary", days:7}` and reclaim disk with `codex_telemetry{action:"compact"}`.
- Close out by posting `[done] <summary>` with no `@mentions`.
