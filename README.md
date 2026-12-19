# Codex Swarm v0.5.0

Codex Swarm is a zero-DAG, native-swarm Antigravity plugin for parallel local OpenAI Codex CLI workers. Workers share a `#seq` message board with channels, run concurrently inside one persistent `codex app-server --stdio` v2 process, collaborate mid-turn through in-process `dynamicTools`, and stream live status to an Antigravity MCP App dashboard.

## Architecture

- Persistent `codex app-server` v2 engine: one lazy-started `codex app-server --stdio --disable apps` process multiplexes all worker threads (`experimentalApi: true`), eliminating per-turn CLI startup, file polling, and lockfiles. Omitting `model` inherits `~/.codex/config.toml`.
- In-process `dynamicTools` with auto-post fallback: workers call `post_message`, `read_board`, and scoped `swarm` over JSON-RPC with strict ACLs (no sandbox escalation, helper ownership checks). If a worker ends a turn in plain text without calling `post_message`, the runtime auto-posts its final answer (`autoPosted: true`, prefixing `@<addedBy> ` when unaddressed).
- Channels, mentions, and mid-turn steering: swarms start with `main` and support area channels (`#parser`, `#ui`). `@name`, `@prefix`, `@#channel`, and `@all` wake idle workers in <1ms over an in-memory event bus, steer active turns via `turn/steer` (queuing on completion races), and resume `stopped` threads after restarts.
- Warm `fork` and model hot-swap: `codex_worker_add{fork:"<worker>"}` branches a `waiting`/`stopped` worker's thread with its history and `dynamicTools`. `codex_worker_control{action:"model"}` switches a `waiting`/`stopped` worker's model or effort without losing conversation history and auto-resumes failed or pending work.
- Zero-token stall detection: a deterministic server monitor (`agent: "monitor"`) inspects the cursor table across 5 cases (results without `@coordinator`, unread coordinator posts, unanswered `@mentions` with 1 re-ping before escalation, channel/chain deadlocks, and all-idle swarms), with anti-spam throttling and automatic dormancy on `[done] <summary>`.

## Install

Requires Node.js 20+, an authenticated `codex` CLI, and Antigravity. Managed worktrees require Git and a repository with a `HEAD` commit. The server has zero external npm runtime dependencies; the dashboard ships prebuilt.

```bash
codex login status
agy plugin install https://github.com/LI-VIOLIENT/codex-swarm
```

Or run `/plugin install https://github.com/LI-VIOLIENT/codex-swarm` in Antigravity, or clone into your global plugins folder:

```bash
git clone https://github.com/LI-VIOLIENT/codex-swarm.git ~/.gemini/config/plugins/codex-swarm
```

## MCP Tools

Eight slim model-facing tools are exposed by `mcp_config.json` (five separate `app_*` tools serve the dashboard with `visibility: ["app"]` and are hidden from the model):

| Tool | Purpose |
| --- | --- |
| `codex_swarm` | `title`, `status`, `models`, `set_tier` |
| `codex_worker_add` | Spawn worker(s) (`n`/`tasks`/`fork`/`workspace`/`sandbox`/`channels`/`model`/`effort`) |
| `codex_worker_control` | `model` (hot-swap), `kill` (permanent + worktree/thread cleanup) |
| `codex_swarm_ops` | `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `merge_check`, `integrate` |
| `codex_post_message` | Post to `main` or an area channel with `@name`, `@prefix`, `@#channel`, or `@all` mentions |
| `codex_read_board` | Read posts by `since`, `seqs`, or `channel` (`"*"` for all), or inspect the cursor table (`status: true`) |
| `codex_swarm_wait` | Event-driven wait for matching board posts (up to 145s over MCP, up to 3600s via `--cli codex_swarm_wait`) |
| `codex_swarm_dashboard` | Open or refresh the live MCP App dashboard (Overview, Board, Members, lazy Worker Inspector) |

## Quickstart

> Run a Codex swarm to fix the parser and formatter in parallel managed worktrees, have a read-only verifier check both diffs and tests, run `merge_check` and `integrate`, and open the dashboard.

Typical coordinator loop: `codex_swarm{action:"title"}` -> optional `codex_swarm_ops{action:"channel", op:"create"}` -> `codex_worker_add` -> `codex_swarm_dashboard` -> `codex_swarm_wait{since}` -> `codex_read_board{since}` -> `codex_swarm_ops{action:"merge_check"}` + `codex_swarm_ops{action:"integrate"}` -> `codex_post_message{text:"[done] ..."}` -> `codex_worker_control{action:"kill", name:"all"}`. See [skills/codex-swarm/SKILL.md](skills/codex-swarm/SKILL.md) for the full coordinator workflow.

## Worktrees & Integration

On `codex_worker_add`, `sandbox` defaults to `"read-only"` when `workspace` is `"inherit"` and `"workspace-write"` when `workspace` is `"worktree"` (alias `"share"`). Managed worktrees check out `HEAD` on `swarm/<shortId>/<name>` under `<dataDir>/worktrees/`.

Once authors are `waiting` or `stopped`, run `codex_swarm_ops{action:"merge_check"}` for a read-only pairwise overlap check across committed, staged, unstaged, and untracked paths (honoring `core.ignorecase` and file/directory prefix collisions). Then preview with `codex_swarm_ops{action:"integrate", dryRun: true}` and apply with `codex_swarm_ops{action:"integrate"}`:

- `strategy: "patch"` (default): validates and applies tracked binary diffs plus untracked files, blocks symlink escapes and collisions, and writes nothing on conflict.
- `strategy: "merge"`: pre-checks with `git merge-tree` and merges clean committed branches via `git merge --no-ff`.

Always land changes before `codex_worker_control{action:"kill"}`, which removes worktrees and deletes forked Codex threads child-before-parent.

## Quota Tiers & Environment

All swarms share one global FIFO `SlotPool`. Quota tiers are local concurrency presets stored in `<dataDir>/settings.json`:

| Tier | Shared Slots | Suggested Effort |
| --- | ---: | --- |
| `plus` | 4 | `medium` |
| `pro100` | 12 | `medium` |
| `pro200` | 20 | `high` |
| `pro500` | 24 | `high` |
| `unlimited` (default) | 24 | `high` |

Change the active tier in the dashboard, via `codex_swarm{action:"set_tier", tier}`, or via CLI:

```bash
node server/mcp-server.mjs --cli set_tier '{"tier":"pro200"}'
node server/mcp-server.mjs --cli codex_swarm_wait '{"swarmId":"<id>","since":0,"timeoutSec":1800}'
```

Environment overrides: `CODEX_SWARM_TIER`, `CODEX_SWARM_MAX_CONCURRENT` (1–24), `CODEX_SWARM_DATA_DIR` (defaults to `<plugin>/.data`), `CODEX_SWARM_STALL_INTERVAL_MS` (default `90000`), and `CODEX_BIN`.

## Dashboard & Development

The `swarm_pane`-style dashboard provides **Overview** (optional `<dataDir>/swarms/<swarmId>/plan.json` goal/outcome cards), **Board** (channel filters, `#seq` feed, persistent composer), **Members** (cursor table with inline model hot-swap, interrupt, and 2-click kill), and a lazy **Worker Inspector** (Output, Activity, Git).

```bash
(cd ui && npm install && npm run build)
for f in server/*.mjs; do node --check "$f" || exit 1; done
node --test tests/v05.test.mjs
```

| Location | Responsibility |
| --- | --- |
| `plugin.json`, `mcp_config.json` | v0.5.0 plugin metadata and 5 eager MCP tools |
| `server/app-server.mjs`, `server/quota-tiers.mjs` | Persistent `codex app-server` v2 JSON-RPC client, retry classifier, quota tiers |
| `server/board.mjs`, `server/worktree.mjs` | `#seq` JSONL board, channels, mentions, managed worktrees, `merge_check` & `integrate` |
| `server/runtime.mjs`, `server/mcp-server.mjs` | Worker lifecycle, `SlotPool`, `dynamicTools`, steering, stall detector, MCP/CLI server |
| `ui/src/`, `ui/build.mjs`, `ui/dist/dashboard.html` | MCP App dashboard source, single-file bundler, prebuilt HTML |
| `rules/AGENTS.md`, `skills/codex-swarm/SKILL.md` | Always-on routing policy and coordinator skill |
| `tests/mock-app-server.mjs`, `tests/v05.test.mjs` | JSON-RPC v2 mock server and full `node --test` suite |

## License

[MIT](./LICENSE)
