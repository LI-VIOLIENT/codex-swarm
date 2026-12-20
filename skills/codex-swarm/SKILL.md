---
name: codex-swarm
description: Run zero-DAG Codex CLI swarms in Antigravity over persistent codex app-server v2 plus pure zero-memory exec mode, coordinating parallel workers through a shared #seq board, area channels, live dynamicTools, automatic write isolation, cross-process 1-64 concurrency control, managed Git worktree integration, structured telemetry, and a session-bound dashboard.
---

# Codex Swarm v0.6 Coordinator Guide

A Codex swarm runs local Codex threads inside a persistent `codex app-server` v2 process (or clean zero-memory `codex exec` when `pure: true`), collaborating over a shared `#seq` board. You are the coordinator: the user talks to you, and workers talk to you and to each other on the board.

| Tool | Purpose |
| --- | --- |
| `codex_swarm` | `title`, `status`, `models`, `set_tier`, `set_concurrency` (1–64 / reset), `delete` |
| `codex_worker_add` | Spawn worker(s) (`name`, `brief`, `n`/`tasks` 1–64, `fork`, `channels`, `workspace`, `sandbox`, `model`, `effort`, `pure`, `allowSharedCheckout`) |
| `codex_worker_control` | `model` (hot-swap model/effort preserving history), `interrupt` (stop turn), `kill` (permanent + worktree/thread cleanup) |
| `codex_swarm_ops` | `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `merge_check`, `integrate` (`patch`/`merge`, `dryRun`) |
| `codex_post_message` | Post to the board (`text`, optional `channel`, `swarmId`, `contextId`) |
| `codex_read_board` | Read posts (`since`, `seqs`, `limit`, `channel`) or the cursor table (`status: true`) |
| `codex_swarm_wait` | Event-driven wait (`since`, `mentions_only`, `timeoutSec` up to 145s over MCP) |
| `codex_telemetry` | Structured audit summary (`days`), gzip log compaction (`compact`), historical backfill (`backfill`) |
| `codex_swarm_dashboard` | Open or refresh the live dashboard (`swarmId?`, `contextId?`) |

## Your role as coordinator

Direct the swarm rather than bypassing it: delegate code edits, investigations, builds, tests, verifications, and review fixes to Codex workers. Pass the same `contextId` on tool calls within a conversation so multiple chats stay strictly isolated.

Global concurrency is shared across all processes via `.budget.lock` (1–64 custom cap via `codex_swarm{action:"set_concurrency"}`, the dashboard topbar, `--cli set_concurrency`, or `CODEX_SWARM_MAX_CONCURRENT`; quota tiers `plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`/`unlimited`: 24 all default to `effort: "medium"`). Selecting a tier resets any custom cap to that tier's default.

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
- Every worker defaults to `effort: "medium"`. Reserve `high` / `xhigh` for deep diagnosis or critical audits.
- Pass `fork: "<worker>"` on `codex_worker_add` to branch a warm Codex thread from a `waiting` or `stopped` non-pure worker.

### Pure zero-memory workers (`pure: true`)

Pass `pure: true` on `codex_worker_add` — or `defaultPure: true` on `codex_swarm{action:"title"}` (or `CODEX_SWARM_PURE=1`) — to launch a clean, zero-memory Codex session:

`codex exec --ephemeral --ignore-user-config --ignore-rules --disable hooks --disable memories --disable plugins`

- Zero `claude-mem` memories, zero hooks, zero plugins, zero user `config.toml` / `.rules` injection.
- Routing-group models (`auto/*`, `group/*`) and `-p <profile>` are incompatible with `--ignore-user-config`: omit `model` for the default direct model or pass a direct model slug (inherited routing-group `defaultModel` is automatically stripped).
- Pure workers are strictly one-shot (`canResume: false`, cannot be forked or model-swapped).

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
