# kanban-dispatch

Turns [kanban](../cli/README.md) tickets into agent runs, through the kanban server. Every minute, it takes as many tickets as each group of boards allows, and runs the prompt for each ticket's status in its own git worktree. When the agent is done, it merges the work into the base branch.

The product decides the workflow: the boards, statuses and edges, a prompt per status, and its own agents and skills. This package only runs it.

## Setup

Keep the dispatcher's config and the scripts its hooks run in a folder of their own, outside the product repo, such as `~/.config/kanban-dispatch/web-app/`. The dispatcher merges agents' work into the repo, so anything in it can be rewritten by a run: the next tick would then run the changed hooks as the dispatcher's user, or an agent could weaken the `after` check that decides whether its own work is merged. Nothing enforces this: it is how you set it up. Prompts may stay in the repo: they only steer agents. A project that doesn't want agents to change their own prompts points `promptsDir` outside the repo too.

In that folder, with Node 22.12 or later:

```sh
npm init -y
npm i <cli tarball URL> <dispatch tarball URL>
```

npm can't install a package from a folder inside a git repo, so until the packages are on npm, each kanban-agents release has `npm pack` tarballs of them attached.

The dispatcher talks to the kanban server through `@kanban-agents/client`, with a token of the `dispatcher` role, which the owner creates with `kanban token create dispatch-dev --role dispatcher --boards WEB,API,OPS`. Give each dispatcher its own token, limited to the boards of its `groups`: it then can't take, run or change tickets on any other board. A group with a board the token doesn't cover is skipped, with an `error` notification, and the other groups go on. Agents and hooks use the `kanban` CLI. Give the token to the user the dispatcher runs as, in `~/.config/kanban/client.json` (mode 600):

```json
{ "url": "http://127.0.0.1:7420", "token": "kanban_…" }
```

`KANBAN_URL` and `KANBAN_TOKEN` in its environment work too, and win over the file, and so does `url` in `kanban-dispatch.json`. Everything the dispatcher does is logged under the token's name.

**Rotating the dispatcher's token:** wait until it has no runs going, or abort them first. A hold belongs to the token that made it, so a new token can't end it: the next tick notifies with `action`, saying which ticket the owner has to abort with `kanban dispatch abort <ticket> --reason …`, counts no failed attempt, and goes on with other tickets.

**Narrowing its boards** while it holds a ticket on a board it loses works the same way: the next tick can't end that run, notifies with `error`, and the owner aborts it.

Write `kanban-dispatch.json` (below) in the folder, and run it from cron as the user the agents should run as:

```cron
* * * * * cd ~/.config/kanban-dispatch/web-app && flock -n /tmp/kanban-dispatch-web-app.lock npx kanban-dispatch tick >> .kanban-dispatch/tick.log 2>&1
```

Cron's `PATH` has to include `node`, `git` and `claude`.

## Config

`kanban-dispatch.json`, found through `--config`, `KANBAN_DISPATCH_CONFIG`, or by searching up from the current folder. Paths are relative to it.

```json
{
    "repo": "/home/dispatch/web-app",
    "remote": "origin",
    "groups": [
        { "boards": ["WEB", "API"], "maxTaken": 2 },
        { "boards": ["OPS"], "maxTaken": 1 }
    ],
    "promptsDir": "/home/dispatch/web-app/workflows",
    "hooks": {
        "setup": "pnpm install --frozen-lockfile --offline",
        "after": "~/.config/kanban-dispatch/web-app/check-run",
        "notify": "~/.config/kanban-dispatch/web-app/alert \"$KANBAN_NOTIFY_LEVEL\" dispatch \"$KANBAN_NOTIFY_MESSAGE\""
    },
    "conflicts": { "board": "OPS", "status": "merge-conflict", "priority": 1 }
}
```

| Field | Default | |
|---|---|---|
| `url` | `KANBAN_URL`, then `url` in `~/.config/kanban/client.json` | The kanban server. The token never goes in this file |
| `repo` | `.` | The main checkout, relative to this file. It has to stay on `baseBranch` |
| `baseBranch` | `main` | Runs start from it and merge back into it. It can be a branch of the agents' own, such as `agents`: their work then merges there, and the owner merges it into `main`, `master` or `trunk` by hand. With `remote`, only this branch is pushed |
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
| `backoffMinutes` | 60 | Pause after a usage limit, an expired login, or a kanban server that can't be reached or answers with a server error |
| `passEnv` | `["ANTHROPIC_*", "CLAUDE_*"]` | Variables of the dispatcher's environment that the agent and the `setup` and `after` hooks get as well. A trailing `*` matches a prefix. See below |
| `hookTimeoutMinutes` | 10 | The `setup` and `after` hooks are stopped after this long, and count as failed |
| `runAs` | none | A Unix user to run the agent as, through `sudo`. See below |

## Prompts

`<promptsDir>/<workflow>/<column>/<status>.md`, for every status that agents work on. `<workflow>` is the board's `workflow` in the board config, so boards that share a workflow share its prompts. A board with its own columns uses its ID instead. `{{TICKET}}`, `{{BOARD}}` (the prefix), `{{PROJECT}}` (the board's ID), `{{STATUS}}`, `{{TICKET_PATH}}` (the run's copy of the ticket's markdown, see below) and `{{DATE}}` are filled in:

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

A status that isn't listed runs with the defaults. When a move lands a ticket in a status with `hitl` set in the board config, where a person does the work, the server notifies with the level `action`. So it does when the agent blocks the ticket on a reason instead of on another ticket: only a person can lift that kind of blocker. See [Notifications](#notifications).

The agent runs in the worktree, so it gets the product's `CLAUDE.md`, agents, skills and hooks. Its environment has `KANBAN_TICKET`, `KANBAN_BOARD`, `KANBAN_STATUS`, `KANBAN_URL`, `KANBAN_TOKEN` and `KANBAN_TICKET_DIR`, so `kanban` commands work without options.

That, and only that, besides the basics (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`) and the variables `passEnv` names. The rest of the dispatcher's environment, such as cloud credentials, stays with the dispatcher. So does any `KANBAN_*` of its own: the run's replace them.

`KANBAN_TOKEN` is an agent token for this run only, never the dispatcher's own. The dispatcher creates it right after the hold, before the `setup` hook (`kanban dispatch agent-token`), named after the status's `agent` (or `agent`) with the ticket and run, such as `builder (DEV-12 3f9a2c1d)`, which is the author the log shows. It may only change the held ticket and the tickets the agent creates, comment on any ticket, and read everything. It expires after the run's timeout, plus twice `hookTimeoutMinutes` for the hooks, plus 10 minutes, 24 hours at most, and stops working as soon as the run's hold ends: the server revokes it when the run commits or aborts. It can't move a ticket out of a status where people decide, or lift a blocker that waits on a person.

A ticket in a status without a prompt, or with an invalid `statuses.json`, is blocked with the reason, and the dispatcher notifies with `error`.

## The ticket's files

Before the agent starts, the dispatcher writes the ticket's markdown to `<worktree>/.kanban/ticket/ticket.md`, and its attachments under `<worktree>/.kanban/ticket/attachments/`, keeping their folders. `KANBAN_TICKET_DIR` is that folder, `{{TICKET_PATH}}` is `ticket.md` in it, and `kanban ticket view` of the run's own ticket shows them as `path` and `attachmentsPath`. `.kanban/` is added to the repository's `info/exclude`, so it is never committed or merged.

The agent reads and edits them as plain files. After the agent and the `after` hook, before the hold ends, the dispatcher sends back what changed, with the run's agent token. Only when the agent finished: it exited with 0 and didn't time out. A crashed, timed out or stopped agent may have left files half written, so nothing of them is saved.

- **Changed, added and deleted files** are saved to the ticket, deletions first, so a folder can become a file and a name can change its case. Unchanged ones aren't sent again, and neither are files the ticket already has in the same version, such as markdown the agent also saved with `kanban ticket edit`. A deleted `ticket.md` is ignored: a ticket always has markdown.
- **Each write** first reads the file on the server and checks it is still what the run started with, then writes with `If-Match` on the version it read. So a heartbeat or a comment in between doesn't stop it, but a change to the same file does.
- **If someone changed the same file during the run as well**, such as the owner editing the markdown, both are kept: theirs stays, and the run's goes beside it, as `ticket-run-<run>.md` for the markdown or `<name>.run-<run>` for an attachment. A comment on the ticket lists them, and the dispatcher notifies with `info`. If the agent deleted a file that someone else changed, their version stays. The run itself still counts as done.
- **Only plain files and folders.** A link, or anything else, anywhere in the folder fails the run: following it would send files from outside the worktree. So does a `.kanban` or `.kanban/ticket` that is a link or a file, or a `.kanban` that git tracks, checked before the files are written, before they are sent back and before the commit. Nothing is committed or merged then.
- **A file over a size limit**, checked before it is read, a `ticket.md` that isn't UTF-8, a name the server refuses, or an agent token that no longer works, fails the run, with the reason in the ticket's log. Nothing is merged.
- **A server error** while sending them back is handled like a server that can't be reached: see below.

## A run

1. `tick` fast-forwards the main checkout from `remote`, if there is one, so what others merged, such as prompts kept in the repo, takes effect. If that fails, it notifies with `warn` and goes on with what is checked out. Then it recovers runs whose supervisor died, and pops tickets until each group is at its limit. It holds each one (`kanban dispatch hold`) and starts a supervisor for it in the background.
2. The supervisor creates a worktree on `kanban/<ticket>` from the base branch, after fetching it from `remote` if there is one, and runs the `setup` hook in it.
3. It runs the agent, with a timeout for the whole process group, and sends `kanban dispatch heartbeat` every `heartbeatMinutes`. Because the ticket is held, the agent's `kanban ticket move` is checked but only recorded: the ticket stays in its status, and taken.
4. It runs the `after` hook in the worktree, commits whatever is left, and merges the branch into the base branch, one merge at a time. With `remote`, it first brings the base branch up to date, and pushes after the merge. If another dispatcher pushed in between, it undoes its merge and does it again on top, up to 3 times before it counts as a failed merge. Then it runs `afterMerge` in the main checkout, and removes the worktree.
5. It ends the hold:
   - **The work is merged and the agent moved the ticket:** `commit` applies the move. If the move no longer fits, for example because the board reached its WIP limit meanwhile, the hold is aborted without counting an attempt. The work stays merged.
   - **The agent blocked the ticket:** the hold is aborted, and the block stays.
   - **No move, but a delay** (`kanban ticket edit --delay-minutes`) the agent set: the ticket is released, and runs again once the delay is over. That isn't counted as a failure.
   - **Anything else** (no move, a failed hook, a timeout, a failed merge): `abort` discards the move and releases the ticket, with the reason in its log, and a delay before the next try. Partial work that was merged stays, so the next run builds on it. After `maxAttempts`, the ticket is blocked with the reason, and the dispatcher notifies with `error`.
   - **Usage limit or expired login:** the hold is aborted without counting an attempt, the queue pauses for `backoffMinutes`, and the dispatcher notifies, with `warn` or, for the login, `critical`.
   - **The kanban server can't be reached:** the supervisor stops where it is, the queue pauses for `backoffMinutes`, and the `notify` hook runs with `critical`: the server can't pass it on. The hold stays. The first tick after the pause, with the server back, aborts it without counting an attempt, and the ticket runs again. A tick that can't reach the server pauses the same way, and starts nothing.
   - **Merge conflict:** see below.

So a ticket only moves on once its work is in the base branch, and nothing can pick it up while that is happening.

**Logs:** the ticket's own log shows the hold, the recorded move, heartbeats and the commit or abort with its reason. Each run's output is in `.kanban-dispatch/logs/<date>/<ticket>-<run>.json`, and the supervisors' own output in `.kanban-dispatch/logs/supervisor.log`. `kanban-dispatch runs` shows what is running, failed attempts and kept conflict worktrees.

**What the server records:** the hold sends the run's ID, its agent, its model and which attempt it is. The commit or abort sends the outcome and the usage: the agent's time, measured here, and the tokens, cost and turns from the result line claude prints with `--output-format json`. A run with no result line, such as one that timed out, sends only its time. `kanban runs list` shows them across every dispatcher.

**Pausing:** `touch .kanban-dispatch/PAUSE` stops new runs. Runs in progress finish.

## Notifications

The dispatcher tells people through the kanban server: it sends each notification with `POST /dispatch/events`, and the server passes it to the notification sinks of the board config (`notify`), such as Telegram, a webhook or a command, by level. Each message carries the dispatcher's token name in front, such as `[dispatch-dev]`, so it can't pass for one of the server's own. The same message from the same dispatcher goes out at most once an hour, and a dispatcher sends at most 60 an hour. The owner sees them all with `GET /admin/outbox`.

| Level | What the dispatcher reports |
|---|---|
| `info` | A move that no longer fits after the work was merged; files changed by someone else during the run as well |
| `warn` | A main checkout that couldn't be updated from `remote`; a merge conflict, filed as a ticket; a run whose supervisor died, found by the next tick; a usage limit |
| `error` | A ticket blocked after `maxAttempts` failed runs; a status without a prompt, or an invalid `statuses.json`; work that couldn't be merged |
| `action` | A hold of an earlier token of this dispatcher, which only the owner can abort |
| `critical` | An expired agent login; a kanban server that can't be reached |

The server itself tells people when a ticket arrives in a status where people decide, and when an agent blocks a ticket on a reason (both `action`), written with the change itself, so the dispatcher doesn't send those.

The `notify` hook is only a fallback, for when the server can't pass anything on: it can't be reached, it rejects the dispatcher's token (revoked or expired), or the dispatcher has no token at all. A notification the server refuses for another reason, such as one over the hourly limit, is only written to the process's stderr: the supervisor's log for a run, or the tick's own output.

## Hooks

Shell commands. `setup`, `after` and `afterMerge` run from the worktree or the checkout, so whatever they run from the repo, a script or `pnpm test`, is code agents can change. That is why they run as the agent (see [runAs](#runas)). An `after` check you rely on to decide what gets merged is only as trustworthy as the files it reads: keep its script outside the repo, such as `~/.config/kanban-dispatch/web-app/check-run`. They run with `KANBAN_TICKET`, `KANBAN_BOARD`, `KANBAN_STATUS`, `KANBAN_URL`, `KANBAN_WORKTREE` and `KANBAN_RUN_LOG`. Never with the dispatcher's token, because they can run code the agent wrote, such as tests:

- `setup` and `after` run like the agent: with its environment (see above) and token in `KANBAN_TOKEN`, as the `runAs` user if there is one, and stopped after `hookTimeoutMinutes`.
- `afterMerge` runs in the main checkout on the code just merged, so like the agent too: with its environment, as the `runAs` user if there is one, but with an empty `KANBAN_TOKEN`: the run is over and its token revoked. It has no time limit. `kanban` then exits with code 4, and doesn't fall back to `~/.config/kanban/client.json`.
- `notify` runs the owner's command from the config's folder, as the dispatcher's user, with its environment, but an empty `KANBAN_TOKEN`. Only when the server can't pass a notification on: see [Notifications](#notifications).

| Hook | Runs | Used for |
|---|---|---|
| `setup` | In the new worktree, before the agent | Installing dependencies. Failing counts as a failed run |
| `after` | In the worktree after the agent, with `KANBAN_RUN_EXIT` | Checks, such as reverting changes the run wasn't allowed to make. Failing stops the merge |
| `afterMerge` | In the main checkout after a merge, and after the push with `remote` | Anything that should follow new work on the base branch |
| `notify` | When the kanban server can't pass on a notification: it can't be reached, or it rejects or lacks the dispatcher's token. With `KANBAN_NOTIFY_LEVEL` and `KANBAN_NOTIFY_MESSAGE` | An alert that doesn't depend on the server, such as a mail from the dispatcher's host |

## runAs

With `"runAs": "agent-dev"`, the agent, and the `setup`, `after` and `afterMerge` hooks, run as that Unix user, through `sudo -n -H -u agent-dev --preserve-env=<the run's variables> -- <command>`. They can't read the dispatcher's files, its `~/.config/kanban/client.json` included. Only the agent's environment goes along, its token among it, through the environment and never on the command line, where other users could read it.

**Its limit:** the dispatcher's own folder, with `kanban-dispatch.json` and the hooks' scripts, has to be one only the dispatcher's user can write. Otherwise the agent's user could change what the dispatcher runs.

The dispatcher's user needs:

- **Passwordless sudo to that user for the runner,** with the run's variables allowed through, for example in `/etc/sudoers.d/kanban-dispatch`:

  ```
  Defaults:dispatch-dev env_keep += "KANBAN_* ANTHROPIC_* CLAUDE_* LANG LC_* TERM TMPDIR TZ"
  dispatch-dev ALL=(agent-dev) NOPASSWD: /usr/local/bin/claude, /bin/sh
  ```

  `PATH` isn't passed: sudo sets it, from `secure_path` if sudoers has one, which then has to include `node`, `git` and `claude`.

- **Worktrees and a checkout the agent can write:** `stateDir` and `repo` on a group that both users share, with the setgid bit, and a umask that keeps files group-writable, so both can change what the other created. `afterMerge` runs in the checkout as the agent's user.

Without `runAs`, the agent runs as the dispatcher's user and can read everything the dispatcher can, its token included: fine for one person's machine, but the hooks' checks are then only against mistakes.

## Merge conflicts

When the branch can't be merged, the dispatcher files a ticket on `conflicts.board`, in `conflicts.status`, with `conflicts.priority` and the tag `kind:merge-conflict`. It names the repository, the target branch, the branch, the worktree and the conflicting files. The original ticket's move is discarded, and it is blocked by the conflict ticket, so nothing builds on work that isn't merged yet.

The worktree and branch stay until the conflict ticket is finished. The product's prompt for that status resolves it, for example by merging the branch into its own worktree. The dispatcher then merges that run like any other.

Once the conflict ticket is finished, the original ticket runs again in the same status, on top of the resolved work. Its prompt should check what is already done before repeating anything.

## Known limits

- **One machine per dispatcher.** Locks and run records are files in `stateDir`. Several dispatchers, such as one per user, each need their own config, `stateDir` and clone, and `remote` to share their merges.
- **Holds name the token.** A ticket held by a run shows `<token name>:<run>`, such as `dispatch-dev:3f9a2c1d`, and each dispatcher only recovers, ends and gets agent tokens for its own holds.
- **A crash between `pop` and `hold`:** the run is recorded before the hold, so the next tick releases a ticket that was taken but never held, without counting an attempt. A pop whose answer never arrived has no record: `kanban board stale` reports that ticket once `takenStaleAfterMinutes` have passed, and `kanban dispatch release` puts it back.

## Development

From the root of kanban-agents:

```sh
npm install   # builds every package, cli and server included, which the tests use
npm test -w packages/dispatch
```

The tests start a kanban server in its own process for each test, create a product repo with real boards, and use `test/support/fake-claude.mjs` instead of `claude`: it follows `DO:` lines in its prompt.
