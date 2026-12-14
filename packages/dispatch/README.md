# kanban-dispatch

Turns [kanban](../cli/README.md) tickets into agent runs, through the kanban server. Every minute, it takes as many tickets as each group of boards allows, and runs the prompt for each ticket's status in its own git worktree. When the agent is done, it merges the work into the base branch.

The product decides the workflow: the boards, statuses and edges, a prompt per status, and its own agents and skills. This package only runs it.

## Setup

In the product repo, with Node 22.12 or later:

```sh
npm i -D <cli tarball URL> <dispatch tarball URL>
```

npm can't install a package from a folder inside a git repo, so until the packages are on npm, each kanban-agents release has `npm pack` tarballs of them attached.

The dispatcher talks to the kanban server through the `kanban` CLI, with a token of the `dispatcher` role. The owner creates one with `kanban token create dispatch-dev --role dispatcher`. Give it to the user the dispatcher runs as, in `~/.config/kanban/client.json` (mode 600):

```json
{ "url": "http://127.0.0.1:7420", "token": "kanban_…" }
```

`KANBAN_URL` and `KANBAN_TOKEN` in its environment work too, and win over the file. Everything the dispatcher does is logged under the token's name.

Add `.kanban-dispatch/` to `.gitignore`, write `kanban-dispatch.json` (below), and run it from cron as the user the agents should run as:

```cron
* * * * * cd /path/to/product && flock -n /tmp/kanban-dispatch.lock npx kanban-dispatch tick >> .kanban-dispatch/tick.log 2>&1
```

Cron's `PATH` has to include `node`, `git` and `claude`.

## Config

`kanban-dispatch.json`, found through `--config`, `KANBAN_DISPATCH_CONFIG`, or by searching up from the current folder. Paths are relative to it.

```json
{
    "remote": "origin",
    "groups": [
        { "boards": ["AB", "DGA"], "maxTaken": 2 },
        { "boards": ["OPS"], "maxTaken": 1 }
    ],
    "promptsDir": "./workflows",
    "hooks": {
        "setup": "pnpm install --frozen-lockfile --offline",
        "after": "bin/check-run",
        "notify": "bin/alert \"$KANBAN_NOTIFY_LEVEL\" dispatch \"$KANBAN_NOTIFY_MESSAGE\""
    },
    "conflicts": { "board": "OPS", "status": "merge-conflict", "priority": 1 }
}
```

| Field | Default | |
|---|---|---|
| `url` | `KANBAN_URL`, then `url` in `~/.config/kanban/client.json` | The kanban server. The token never goes in this file |
| `repo` | `.` | The main checkout. It has to stay on `baseBranch` |
| `baseBranch` | `main` | Runs start from it and merge back into it |
| `remote` | none | Shares the base branch with other dispatchers, such as one per user, each with its own clone. Runs start from the remote's base branch, and every merge is pushed. Without it, merges stay in `repo` |
| `stateDir` | `.kanban-dispatch` | Run records, logs and worktrees |
| `groups` | | Boards that share a limit of taken tickets. **Don't put a board in two groups**: see `kanban dispatch pop --help` |
| `promptsDir` | | The prompts, in a folder per workflow: see below |
| `hooks` | none | See below |
| `conflicts` | | Where merge conflicts are filed as tickets. The board has to be in `groups`, because the conflict is resolved in this dispatcher's checkout |
| `runner` | `claude -p --output-format json --permission-mode bypassPermissions` | `{ "command": …, "args": […] }`. The prompt goes in on stdin |
| `model` | Claude's default | For statuses that don't set their own, e.g. `sonnet` |
| `timeoutMinutes` | 45 | Unless the status sets its own |
| `heartbeatMinutes` | 15 | How often a run sends a heartbeat to its ticket, so it doesn't look stale |
| `maxAttempts` | 2 | Failed runs in one status before the ticket is blocked for a person |
| `retryDelayMinutes` | 10 | Wait before a retry, times the number of the attempt |
| `backoffMinutes` | 60 | Pause after a usage limit or an expired login |

## Prompts

`<promptsDir>/<workflow>/<column>/<status>.md`, for every status that agents work on. `<workflow>` is the board's `workflow` in the board config, so boards that share a workflow share its prompts. A board with its own columns uses its ID instead. `{{TICKET}}`, `{{BOARD}}` (the prefix), `{{PROJECT}}` (the board's ID), `{{STATUS}}`, `{{TICKET_PATH}}` (the ticket's markdown; empty for now) and `{{DATE}}` are filled in:

```markdown
Build ticket {{TICKET}}. Its spec is in {{TICKET_PATH}}. When done, move it with `kanban ticket move {{TICKET}} <status>`.
```

How each status runs is in `<promptsDir>/<workflow>/statuses.json`, so it is set in one place, not decided by agents:

```json
{
    "design-spec": { "agent": "designer", "model": "opus", "timeoutMinutes": 60 },
    "design-hitl-rev": { "agent": "human" }
}
```

| Field | |
|---|---|
| `agent` | Runs as this agent from `.claude/agents` (`claude --agent`). When the dispatcher applies a move to this status and the move named nobody, it assigns the ticket to this agent |
| `model` | `opus`, `sonnet`, `haiku` or a full model name. The config's `model` when left out |
| `maxTurns`, `timeoutMinutes` | Limits for the run. The config's `timeoutMinutes` when left out |

A status that isn't listed runs with the defaults. When a move lands a ticket in a status with `queued: false` in the board config, where a person does the work, `notify` runs with the level `action`. So it does when the agent blocks the ticket on a reason instead of on another ticket: only a person can lift that kind of blocker.

The agent runs in the worktree, so it gets the product's `CLAUDE.md`, agents, skills and hooks. Its environment has `KANBAN_TICKET`, `KANBAN_BOARD`, `KANBAN_STATUS`, `KANBAN_URL` and `KANBAN_TOKEN`, so `kanban` commands work without options.

`KANBAN_TOKEN` is an agent token for this run only, never the dispatcher's own. The dispatcher creates it right after the hold, before the `setup` hook (`kanban dispatch agent-token`), named after the status's `agent` (or `agent`) with the ticket and run, such as `builder (DEV-12 3f9a2c1d)`, which is the author the log shows. It may only change the held ticket and the tickets the agent creates, comment on any ticket, and read everything. It expires after the run's timeout plus 10 minutes, 24 hours at most, and stops working as soon as the run's hold ends: the server revokes it when the run commits or aborts. It can't move a ticket out of a status where people decide, or lift a blocker that waits on a person.

A ticket in a status without a prompt, or with an invalid `statuses.json`, is blocked with the reason, and `notify` runs.

## A run

1. `tick` fast-forwards the main checkout from `remote`, if there is one, so prompts, configs and hooks that others pushed take effect. If that fails, it notifies and goes on with what is checked out. Then it recovers runs whose supervisor died, and pops tickets until each group is at its limit. It holds each one (`kanban dispatch hold`) and starts a supervisor for it in the background.
2. The supervisor creates a worktree on `kanban/<ticket>` from the base branch, after fetching it from `remote` if there is one, and runs the `setup` hook in it.
3. It runs the agent, with a timeout for the whole process group, and sends `kanban dispatch heartbeat` every `heartbeatMinutes`. Because the ticket is held, the agent's `kanban ticket move` is checked but only recorded: the ticket stays in its status, and taken.
4. It runs the `after` hook in the worktree, commits whatever is left, and merges the branch into the base branch, one merge at a time. With `remote`, it first brings the base branch up to date, and pushes after the merge. If another dispatcher pushed in between, it undoes its merge and does it again on top, up to 3 times before it counts as a failed merge. Then it runs `afterMerge` in the main checkout, and removes the worktree.
5. It ends the hold:
   - **The work is merged and the agent moved the ticket:** `commit` applies the move. If the move no longer fits, for example because the board reached its WIP limit meanwhile, the hold is aborted without counting an attempt. The work stays merged.
   - **The agent blocked the ticket:** the hold is aborted, and the block stays.
   - **No move, but a delay** (`kanban ticket edit --delay-minutes`) the agent set: the ticket is released, and runs again once the delay is over. That isn't counted as a failure.
   - **Anything else** (no move, a failed hook, a timeout, a failed merge): `abort` discards the move and releases the ticket, with the reason in its log, and a delay before the next try. Partial work that was merged stays, so the next run builds on it. After `maxAttempts`, the ticket is blocked with the reason, and `notify` runs.
   - **Usage limit or expired login:** the hold is aborted without counting an attempt, the queue pauses for `backoffMinutes`, and `notify` runs.
   - **Merge conflict:** see below.

So a ticket only moves on once its work is in the base branch, and nothing can pick it up while that is happening.

**Logs:** the ticket's own log shows the hold, the recorded move, heartbeats and the commit or abort with its reason. Each run's output is in `.kanban-dispatch/logs/<date>/<ticket>-<run>.json`, and the supervisors' own output in `.kanban-dispatch/logs/supervisor.log`. `kanban-dispatch runs` shows what is running, failed attempts and kept conflict worktrees.

**Pausing:** `touch .kanban-dispatch/PAUSE` stops new runs. Runs in progress finish.

## Hooks

Shell commands, run with `KANBAN_TICKET`, `KANBAN_BOARD`, `KANBAN_STATUS`, `KANBAN_URL`, `KANBAN_WORKTREE` and `KANBAN_RUN_LOG`. They run as the dispatcher's Unix user, but never with its token, because they run code the agent wrote, such as tests:

- `setup` and `after` get the run's agent token in `KANBAN_TOKEN`, so they can do what the agent can.
- `afterMerge` gets an empty `KANBAN_TOKEN`: the run is over and its token revoked. `kanban` then exits with code 4, and doesn't fall back to `~/.config/kanban/client.json`.
- `notify` runs the owner's command with the dispatcher's environment. It runs no agent code.

| Hook | Runs | Used for |
|---|---|---|
| `setup` | In the new worktree, before the agent | Installing dependencies. Failing counts as a failed run |
| `after` | In the worktree after the agent, with `KANBAN_RUN_EXIT` | Checks, such as reverting changes the run wasn't allowed to make. Failing stops the merge |
| `afterMerge` | In the main checkout after a merge, and after the push with `remote` | Anything that should follow new work on the base branch |
| `notify` | When something needs a person, with `KANBAN_NOTIFY_LEVEL` (`info`, `action` for a ticket waiting on a person, `warn`, `error`, `critical`) and `KANBAN_NOTIFY_MESSAGE` | Alerts |

## Merge conflicts

When the branch can't be merged, the dispatcher files a ticket on `conflicts.board`, in `conflicts.status`, with `conflicts.priority` and the tag `kind:merge-conflict`. It names the repository, the target branch, the branch, the worktree and the conflicting files. The original ticket's move is discarded, and it is blocked by the conflict ticket, so nothing builds on work that isn't merged yet.

The worktree and branch stay until the conflict ticket is finished. The product's prompt for that status resolves it, for example by merging the branch into its own worktree. The dispatcher then merges that run like any other.

Once the conflict ticket is finished, the original ticket runs again in the same status, on top of the resolved work. Its prompt should check what is already done before repeating anything.

## Known limits

- **One machine per dispatcher.** Locks and run records are files in `stateDir`. Several dispatchers, such as one per user, each need their own config, `stateDir` and clone, and `remote` to share their merges.
- **Holds name the user.** A ticket held by a run shows `kanban-dispatch:<user>:<run>`, and each dispatcher only recovers its own.
- **A crash between `pop` and `hold`** leaves a ticket taken without a run. `kanban board stale` reports it once `takenStaleAfterMinutes` have passed, and `kanban dispatch release` puts it back.

## Development

From the root of kanban-agents:

```sh
npm install   # builds every package, cli and server included, which the tests use
npm test -w packages/dispatch
```

The tests start a kanban server in its own process for each test, create a product repo with real boards, and use `test/support/fake-claude.mjs` instead of `claude`: it follows `DO:` lines in its prompt.
