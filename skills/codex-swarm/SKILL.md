---
name: codex-swarm
description: Run zero-DAG Codex CLI swarms in Antigravity over a persistent codex app-server v2 process, coordinating parallel workers through a shared #seq board, channels, live dynamicTools, managed Git worktrees, and a live dashboard.
---

# Codex Swarm Coordinator Guide

A Codex swarm runs local Codex threads inside one persistent `codex app-server` v2 process, collaborating over a shared `#seq` board. You are the coordinator: the user talks to you, and workers talk to you and to each other on the board.

| Tool | Purpose |
| --- | --- |
| `codex_swarm` | `title`, `status`, `models`, `set_tier` |
| `codex_worker_add` | Spawn worker(s) (`name`, `brief`, `n`, `tasks`, `fork`, `channels`, `workspace`, `sandbox`, `model`, `effort`) |
| `codex_worker_control` | `model` (hot-swap preserving history), `kill` (permanent + worktree/thread cleanup) |
| `codex_swarm_ops` | `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `merge_check`, `integrate` |
| `codex_post_message` | Post to the board (`text`, optional `channel`, `swarmId`) |
| `codex_read_board` | Read posts (`since`, `seqs`, `limit`, `channel`) or the cursor table (`status: true`) |
| `codex_swarm_wait` | Event-driven wait (`since`, `mentions_only`, `timeoutSec` up to 145s over MCP) |
| `codex_swarm_dashboard` | Open or refresh the live Overview / Board / Members pane (`swarmId?`) |

## Your role: do not do the work

Technical work goes to the Codex swarm — code edits, investigations, builds, tests, Docker/Unity verifications, and review fixes all go to Codex workers. Your job as coordinator is to split work, brief workers, judge what comes back, integrate worktrees, and keep the user informed. Keep your own turns short so you stay responsive; only do quick read-only lookups yourself.

Check `codex_swarm{action:"status"}` before dispatching. Global capacity comes from the active quota tier (`plus`: 4, `pro100`: 12, `pro200`: 20, `pro500`: 24, `unlimited`: 24) or `CODEX_SWARM_MAX_CONCURRENT`; excess turns wait in the global FIFO slot pool. Switch tiers via `codex_swarm{action:"set_tier", tier}`, the dashboard, `--cli set_tier`, or `CODEX_SWARM_TIER`.

## Start the swarm

1. Name the swarm: `codex_swarm{action:"title", title:"Parser rewrite", cwd:"<abs-repo-path>"}` (pass `newSwarm: true` for a fresh swarm; pass `swarmId` when working with multiple swarms).
2. Add workers via `codex_worker_add` named for their job (`parser`, `verifier`, `docs` — never `agent-1`; lowercase `a-z0-9_-`, max 24 chars; `all`, `coordinator`, `system`, `monitor`, `coordinator-*` are reserved):

```json
{
  "name": "parser",
  "workspace": "worktree",
  "brief": "You own src/parser.js. Fix empty input without changing tests. Run `node --test test/parser.test.js`, then post `@verifier [done] <summary + test output>`."
}
```

- Pass `tasks` (distinct slices) or `n` (homogeneous copies, up to 24) to spawn `<name>-1`..`<name>-<k>` in one call. `@<name>` and `kill{name:"<name>"}` target the whole group.
- Every brief is public (`@<name> <brief>` is posted to the board) and is everything a fresh worker sees. State owned files, off-limits files, checks to run, and who to `@mention` on completion.
- Omit `model` to inherit `~/.codex/config.toml` unless the user asks for another model (`codex_swarm{action:"models"}` lists available models and best-effort rate limits). Pass `effort` (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`) when depth matters.
- Pass `fork: "<worker>"` on `add` to branch a new Codex thread from a `waiting` or `stopped` worker in the same swarm, keeping its conversation history and `dynamicTools` (`fork: "coordinator"` is unsupported).
- Open `codex_swarm_dashboard({ swarmId })` after dispatch. To show goal and outcome cards in Overview, write `<dataDir>/swarms/<swarmId>/plan.json`:

```json
{
  "goal": { "title": "Parser rewrite", "line": "Fix empty input, verify, and integrate." },
  "tasks": { "parser": "Fix src/parser.js", "verifier": "Verify diffs and tests" },
  "threads": [{ "id": "t-parser", "title": "Parser fix", "goal": "Empty input handled cleanly.", "tasks": ["parser", "verifier"] }]
}
```

Never put status or blockers in `plan.json` — the dashboard derives them live from member states and board posts.

## Workspaces, sandboxes, and integration

- `workspace: "inherit"` (default) defaults `sandbox` to `"read-only"` — right for readers, verifiers, and auditors. Pass `sandbox: "workspace-write"` when editing disjoint files directly in `inherit` without shared build/VCS locks.
- `workspace: "worktree"` (alias `"share"`) creates a managed Git checkout at `HEAD` (`swarm/<shortId>/<name>`) and defaults `sandbox` to `"workspace-write"`. Use it whenever 2+ parallel authors touch overlapping files or locked builds/VCS (`cargo`, `bazel`, `git`).
- `sandbox: "danger-full-access"`: macOS `workspace-write` blocks host Unix sockets (e.g. Docker/OrbStack, Unity UPM) and network access with `EPERM`. Never fall back to running builds or verifications yourself on the host — spawn a dedicated verification worker in the swarm with `sandbox: "danger-full-access"` so all execution stays delegated and visible in the dashboard.
- `kill` permanently deletes managed worktrees. Before killing authors, wait until they are `waiting` or `stopped`:
  1. Run `codex_swarm_ops{action:"merge_check"}` (read-only pairwise check across committed, staged, unstaged, and untracked paths).
  2. Preview with `codex_swarm_ops{action:"integrate", dryRun: true}`, then apply with `codex_swarm_ops{action:"integrate"}`.
  3. Default `strategy: "patch"` applies tracked binary diffs and untracked files with pre-flight conflict checks (writing nothing on conflict). `strategy: "merge"` merges clean committed branches via `git merge --no-ff`.
  4. Run combined cross-slice tests in the integrated repository.

## Board, channels, and addressing

Worker states in `codex_swarm{action:"status"}` and `codex_read_board{status:true}`:
- `waiting`: asleep on the board, costing nothing until mentioned.
- `working`: running a turn.
- `stopped`: unloaded after a restart; a post naming it resumes its Codex thread.
- `killed`: permanent; killed names cannot be reused.

Addressing rules:
- `@name` wakes one worker (or numbered group `<name>-1..k`).
- `@#channel` wakes subscribers of that channel plus coordinator (`@#main` is rejected).
- `@all` wakes every live worker; reserve it for swarm-wide rules or interfaces.
- Treat `@mentions` as wakeup doorbells, never CCs. On peer handoffs (`author <-> verifier`), tell workers to tag only the next peer; tag `@coordinator` for final deliverables, blockers, or decisions.
- Cite prior posts by `#seq` (`@verifier check #4 and #6`) instead of copy-pasting summaries.
- Mentioning a `working` worker attempts live `turn/steer` into its active turn and queues cleanly for the next turn if the turn is finishing.

Channels:
- Everyone is in `main`; coordinator sees all channels. With 8+ workers or 2+ independent areas, create area channels:
  `codex_swarm_ops{action:"channel", op:"create", channel:"parser", topic:"lexer and parser"}`
- Add workers with `channels: ["parser"]`; their brief and default posts go to their first non-`main` channel. Keep `main` for cross-area asks and final results.
- Manage membership with `op: "list" | "subscribe" | "unsubscribe" | "archive"`. Use `codex_read_board{channel:"*"}` to read all channels.

Worker `dynamicTools` and auto-post fallback:
- Every worker has in-process `post_message`, `read_board`, and scoped `swarm` (`status`, `models`, `add` helpers without sandbox escalation, `model`/`kill` self or owned helpers, scoped `channel`).
- Killing a worker does not kill its helpers (`orphanedHelpers` is returned so you can clean them up).
- If a worker finishes a turn in plain text without calling `post_message`, the runtime auto-posts its final answer (`autoPosted: true`, prefixing `@<addedBy> ` when it has zero `@mentions`).

## Verifiers, waiting, recovery, and shutdown

- Add a read-only verifier when changes need independent checks across slices. A verifier inspects diffs and tests, posts cited defects to owning `@name`s, never edits product files, and re-runs the full suite after fixes.
- Park with `codex_swarm_wait{since: <last seq you read>}` (not the board head) instead of polling `codex_read_board`. Default `mentions_only: true` wakes on mentions; `false` wakes on any post.
- MCP `codex_swarm_wait` caps at 145s. For longer runs, start one background CLI watcher (up to 3600s, same `CODEX_SWARM_DATA_DIR`):

```bash
node server/mcp-server.mjs --cli codex_swarm_wait '{"swarmId":"<id>","since":<N>,"timeoutSec":1800}'
```

- Transient quota, `429`, `5xx`, and disconnect failures auto-retry with backoff after Codex's internal retries. Non-retryable errors (`404`, `401`, policy, context limit) fail fast and notify `@<addedBy>`.
- To change models or recover from quota exhaustion, call `codex_worker_control{action:"model", name, model, effort, reason}` on a `waiting` or `stopped` worker — it preserves thread history and resumes automatically if its last turn failed or wakeups are pending. Do not `kill` and re-`add` just to switch models.
- Zero-token stall detector: the server runs a deterministic monitor (`agent: "monitor"` — never add a `monitor` or `narrator` worker). It catches results missing `@coordinator`, unread coordinator posts, unanswered `@mentions` (re-pinging the worker once before escalating), deadlocks, and all-idle swarms. Do not reply to `monitor`; act on the cited `#seq`s.
- Close out by posting `[done] <summary>` with no `@mentions` so the swarm records `doneAt` and the stall detector goes dormant. Kill finished workers to remove worktrees and delete Codex threads (forked children are deleted before parents automatically).
