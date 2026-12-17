# kanban

Kanban boards for agents. Each ticket has a markdown text and attachments, and moves between statuses, but only along the edges that the config allows. `kanban` is a client of the kanban server (`packages/server`), which keeps the tickets and checks every rule.

## Setup

Needs Node 22.12 or later, and a running `kanban-server` (see its README). From the root of kanban-agents:

```sh
npm install                 # installs and builds every package
npm link -w packages/cli   # makes `kanban` available everywhere
```

Point it at the server, with a token from `kanban-server token create` or `kanban token create`:

```sh
export KANBAN_URL=http://127.0.0.1:7420 KANBAN_TOKEN=kanban_…
# or, so it stays: ~/.config/kanban/client.json, mode 600
{ "url": "http://127.0.0.1:7420", "token": "kanban_…" }
```

Each variable wins over the file on its own. Then write a board config, starting from `packages/core/example.config.json`, and apply it:

```sh
kanban config apply kanban.config.json
kanban board list
```

**Roles.** Every token has one, and everything done with a token is logged under its name:

| Role | May |
|---|---|
| `human` | Everything: apply the config, create tokens, move tickets out of statuses where people decide, lift blockers that are reasons |
| `dispatcher` | Read, take tickets from the queue and run work on them (`kanban dispatch …`), create tickets and comment. Created with `--boards WEB,API` (once a board config is applied), only on those boards, and so are the agents it starts |
| `agent` | Read, comment on any ticket, create tickets, and change its own ticket and the ones it created, on its dispatcher's boards if it has them. Its token comes from the dispatcher for one run |

## Skills

The CLI ships skills for agents and the owner. Install them into a project, from its root:

```sh
kanban skills list                       # the skills that ship
kanban skills install                    # all of them, into .claude/skills
kanban skills install kanban-hitl-open   # only these
kanban skills install --dir <path>       # another skills folder
```

Each copy records the version and sha256 it was installed with in its `SKILL.md` frontmatter. Running `install` again:
- installs skills that aren't there;
- updates copies that are unchanged, without asking;
- keeps copies someone edited. On a terminal, it shows the diff to the new version and asks. Otherwise, or if you say no, the copy is kept: merge the changes by hand, or replace it with `--force`;
- never replaces a folder it didn't install, such as the project's own skill of that name, even with `--force`. It reports it as `not-ours`.

| Skill | For |
|---|---|
| `kanban-ticket` | Every agent: reading, creating, commenting on, blocking and moving tickets with the CLI |
| `kanban-dispatch` | Only an agent that hands out work from the queue |
| `kanban-work` | A run the dispatcher started on a ticket: reading it, writing its part, choosing the move, asking the owner, and running scripts on remote hosts through the gate |
| `kanban-board-view` | The owner: one board at a glance. Read-only |
| `kanban-board-peek` | The owner: every board at once, and what runs next. Read-only |
| `kanban-hitl-open` | The owner: answering what waits on them, such as approvals, blocks and gate codes |
| `kanban-ticket-new` | The owner: filing a ticket from a sentence |

The project's own conventions, such as the names of its attachments, belong in its `CLAUDE.md`, where the skills point.

## Config

The board config is a JSON file in your project, applied to the server with `kanban config apply`. The server refuses one that drops a board or status that an unarchived ticket is in.

| Field | |
|---|---|
| `limits` | Optional. Sizes in bytes: `ticketBytes` for the markdown (64 KB), `attachmentBytes` for one attachment (10 MB), `ticketAttachmentBytes` for all of a ticket's attachments (50 MB) |
| `notify` | Optional. Where notifications go: Telegram, a webhook (`url`, or `urlEnv` for a URL that is a secret) or a command, each with the levels it gets and a unique `name`. See the server's README |
| `watch` | Optional. `dispatcherSilentMinutes` (15, at least 2): when a dispatcher that stopped calling is reported. `archiveDays`: archive finished tickets after this many days without a change, every day. Never when left out |
| `workflows` | Optional. Columns that several boards share, by name: `{ "wipLimit": 3, "columns": { … } }` |
| `boards` | Boards by ID |

The key of a board, workflow, column or status is its ID. An `id` field may repeat it, but has to match.

**Board**

| Field | |
|---|---|
| `label` | Its name |
| `prefix` | Start of the ticket IDs, e.g. `DEV` for `DEV-12`. Unique across boards |
| `wipLimit` | Optional. Most tickets that can be started but not finished. Wins over the workflow's |
| `columns` | Columns by ID, in the order of the workflow |
| `workflow` | Instead of `columns`: the name of a workflow, whose columns and `wipLimit` the board gets |

Boards that work the same way share a workflow, so adding one is a single line:

```json
"workflows": { "delivery": { "wipLimit": 3, "columns": { "…": "…" } } },
"boards": {
    "shop": { "label": "Shop", "prefix": "SHOP", "workflow": "delivery" },
    "blog": { "label": "Blog", "prefix": "BLOG", "workflow": "delivery", "wipLimit": 1 }
}
```

**Column**

| Field | |
|---|---|
| `start`, `end` | Exactly one column is the start, and another is the end. New tickets go in the start column, and tickets in the end column are finished |
| `countsTowardWip` | Optional. Set it to `false` if tickets here shouldn't count toward the board's `wipLimit`, for example while a release is being watched. The start and end columns never count |
| `statuses` | Statuses by ID. A status can be on several boards, but only once per board. Statuses with the same ID on different boards don't have to be the same |

**Status**

| Field | |
|---|---|
| `staleAfterMinutes` | When a ticket that waits here counts as stale. `null` for never |
| `takenStaleAfterMinutes` | When a taken ticket here counts as stale, because its agent probably died. `null` for never. Make it longer than an agent normally works here without commenting |
| `hitl` | Optional. Set it if people do the work in this status, so agents don't get its tickets: `by-design` where the workflow means to ask them, such as a design review, and `on-error` where tickets land only when agents are stuck, such as after too many review loops. Each landing here is logged with it, so the on-error ones can be counted and reduced. `false` by default |
| `delayMinutes` | Optional. Keeps tickets out of the queue for this long after they enter this status. Not for the end column |
| `loopingAfterVisits` | Optional. Reports a ticket as looping from this visit on. With `2` on `request-changes`, that is the second failed review |
| `edges` | Where a ticket can move to from here. The key is the status, the value tells agents when to choose it |

For example, a status where a person reviews a design, and one that checks a release after 15 minutes:

```json
"hitl-rev-design": {
    "label": "Design review",
    "staleAfterMinutes": 1440,
    "takenStaleAfterMinutes": null,
    "hitl": "by-design",
    "edges": { "design": "Changes requested", "build-queue": "Approved" }
},
"analysis-1-ops": {
    "label": "Health check after 15 minutes",
    "staleAfterMinutes": 30,
    "takenStaleAfterMinutes": 30,
    "delayMinutes": 15,
    "edges": { "analysis-1-analyst": "Healthy", "analysis-hitl-rev": "Something is broken" }
}
```

Put statuses like these in a column with `"countsTowardWip": false`. Otherwise, tickets that only wait keep new work from starting.

IDs are lowercase letters, digits and dashes. `packages/core/config.schema.json` describes the format for editors. The rules that span several fields, such as having one start column, are only checked by the server.

## Commands

Run `kanban --help` for the groups, `kanban <group> --help` for their commands, and add `--help` to a command for its options:

| Group | |
|---|---|
| `board` | Look at boards: columns, statuses, the queue (`peek`), activity, health, stale and blocked tickets. `archive` is for the owner |
| `ticket` | Create, view, move, edit, tag, comment, block, and attachments |
| `search` | Full-text search |
| `dispatch` | Take tickets from the queue and run work on them: `pop`, `hold`, `commit`, `abort`, `heartbeat`, `release`, `delay`, `assign`, `block`, `agent-token`. For dispatchers and the owner |
| `config` | `apply` and `show` the board config. For the owner |
| `token` | `create`, `list` and `revoke` tokens. For the owner |
| `runs` | `list` and `view` the runs dispatchers recorded: when, which agent and model, the outcome, tokens and cost. For the owner |
| `whoami` | The name, role and scope of your token |
| `export`, `import` | Save the whole server into a folder, and restore one into an empty server. For the owner. See [Backups](#backups) |
| `backup` | `export`, `list` and `import` backups in S3 or Cloudflare R2. For the owner. See [Backups](#backups) |
| `skills` | `list` the skills that ship, and `install` them into a project. Needs no server. See [Skills](#skills) |

Output is JSON, except for `board view --table`, `board blocked --table` and `ticket view --content`. Errors go to stderr.

```sh
kanban board view DEV --table
kanban ticket new DEV --title "Fix login" --priority 1 --status ready --file spec.md
kanban board peek DEV -n 3 | jq -r '.[].id'
```

Use `npm run -s console -- <command>` to run it without linking. Without `-s`, npm adds its own lines to the output.

| Exit code | |
|---|---|
| 1 | General, including wrong options, input that breaks a rule, and a server that can't be reached |
| 2 | Move not allowed: no edge, blocked, or the board is at its WIP limit |
| 3 | Board, column, status or ticket not found |
| 4 | Invalid or missing config: the board config, no config applied yet, no `KANBAN_URL`/token, or no backup bucket |
| 5 | Someone else changed the ticket first |
| 6 | `board health` found a problem |
| 7 | Not allowed for your token: wrong role, another agent's ticket, or a token that is unknown, revoked or expired |
| 8 | Over a size limit: the markdown or an attachment |

## How it works

**Queue.** `board peek` and `dispatch pop` offer unfinished tickets that aren't taken, blocked or delayed, and aren't in a status with `hitl` set. The order is priority (1 first), then closest to the end column, then oldest. While the board is at its WIP limit, tickets that are ready to start are left out.

**WIP limit.** When the board is at its limit, no ticket can leave the start column, except to be dropped. Tickets that were already started can always move, forward or back, so work is never stuck halfway. Blocked tickets count too. A ticket that started work is waiting on can start despite the limit, directly or through other blockers, or a board full of blocked tickets would never move again.

**Several boards.** `board peek` and `dispatch pop` take one or more boards, and treat them as one queue: by priority, then how far along its board's workflow a ticket is, then oldest by creation. Ticket numbers can't be compared between boards.

**Taken.** `dispatch pop` marks a ticket as taken, so nobody else gets it. With `--max-taken=2`, it only takes one while fewer than 2 tickets are taken on the boards it was given, which limits how much runs at once. Groups of boards get their own limits:

```sh
kanban dispatch pop AB OPS --max-taken=2    # at most 2 across AB and OPS
kanban dispatch pop DEV SEC --max-taken=1   # at most 1 across DEV and SEC
```

> **Warning: don't put a board in two groups.** A pop only checks the boards it was given. If `DEV,SUP` and `SUP,OPS` both have `--max-taken=2`, a pop for `SUP,OPS` that takes a SUP ticket also uses up room in `DEV,SUP`, without that group being checked. Each group can then end up over its limit, up to the sum of both limits. Groups that share no board always stay within their own limit. Only `pop` checks the limit: `ticket move --take` doesn't. Two things clear the mark:

- `ticket move`, because the work for that status is done. Add `--take` to keep the ticket taken in its new status.
- `dispatch release`, which puts the ticket back in the queue without moving it.

**Holds.** Whoever runs the work on a taken ticket can hold it, such as a dispatcher that still has to merge the work after the agent is done. While a ticket is held:

- `peek` and `pop` skip it, and `release` refuses.
- `ticket move` checks the move as usual, but only records it as `pendingMove`. The status stays the same.
- `dispatch commit` ends the hold and applies the recorded move, after checking it again. If it no longer fits, for example because the board reached its WIP limit, nothing changes.
- `dispatch abort --reason` ends the hold, discards the recorded move, and releases the ticket.
- Both end the run's agent tokens.

```sh
kanban dispatch hold DEV-12 --by run-3f9a                          # as the dispatcher
kanban dispatch agent-token DEV-12 --run 3f9a --name builder --minutes 70
kanban ticket move DEV-12 in-review                                # as the agent: recorded, not applied
kanban dispatch commit DEV-12                                      # now DEV-12 is in in-review
```

A held ticket is also taken, so if its holder dies, it shows up in `board stale` once `takenStaleAfterMinutes` have passed. `dispatch heartbeat` restarts that clock, with an entry in the log instead of a comment.

**Delays.** A ticket with a `waitUntil` stays out of the queue until that time. It comes from `delayMinutes` on the status, or from `--delay-minutes` on `ticket new`, `move` or `edit`, which goes first. The delay counts from the moment the ticket enters the status. The next move ends it, and so does `ticket edit --delay-minutes=0`.

**Editing.** `ticket edit` changes only the options it is given: title, priority, assignees, delay and the markdown. `--assign` replaces the assignees, and `--assign=` clears them. Titles have at most 200 characters, a ticket at most 50 tags and 20 assignees, and tag names, values and assignees at most 64 characters each.

**Tags.** A ticket has at most one value per tag name, such as `project:web-app`. Names and values may only have letters, digits, dashes and underscores. Tags are changed one at a time, so two agents never undo each other's tags:

```sh
kanban ticket new OPS --title "Deploy" --priority 1 --tag project:web-app,env:prod
kanban ticket tag add OPS-3 --tag needs --value human      # fails if it has a needs tag already, unless --overwrite
kanban ticket tag remove OPS-3 --tag needs
kanban board view OPS --tag project:web-app                    # only tickets with all of these tags
```

**Assignees.** Names that the board stores but doesn't interpret. `ticket move` removes them, so name the new ones with `--assign` every time you move a ticket, even if they stay the same.

**Blockers.** A blocked ticket can only move to the end column. A blocker that is a reason, such as `--reason "Owner: the API key"`, waits on a person: only the owner lifts it, with `ticket unblock`. A blocking ticket stops counting once it is in its end column, and the tickets it blocked get a note in their log. Tickets can block each other across boards.

**Stale.** Each status has a limit for waiting tickets and one for taken tickets. The clock restarts at every change to the ticket, including comments and attachments. Blocked tickets are never stale, and for delayed tickets the clock starts when the delay is over.

**Health.** `board health DEV` prints how much work gets done, and exits with code 6 if:

- Too few tickets were pulled (`--min-pulled`, 1 by default) in the last `--minutes` (60 by default), while others waited in the queue all that time. With `--min-taken=2`, two taken tickets are enough too, for boards where the work takes long.
- Unfinished tickets exist, but none of them is queued, taken, delayed or with a person.
- Tickets are stale or looping.

A ticket is pulled when it goes from free to taken, by `dispatch pop` or `ticket move --take`. An empty queue is healthy. `board activity DEV -n 20` shows the latest takes, moves and releases.

**Search.** `kanban search login "single sign on" -saml` finds tickets that have every word and phrase, and none of the `-` ones, in their title, markdown, tag values or text attachments. The best matches come first, with a snippet that shows each match in `[brackets]`. A match in the title weighs most, then the markdown and tags, then attachments. Archived tickets are included unless you give `--no-archived`. `--board=DEV,SUP` limits the boards, and `-n` the number of results (20).

Words match whole, ignoring case and accents, without stemming: `auth` doesn't find `authentication`, and `test` doesn't find `tests`. A term needs a letter or digit. Search is kept up to date in the same transaction as each change.

**Attachments.** Files that belong to a ticket, such as a spec, a review or a screenshot. Names can have folders, such as `reviews/2.md`.

```sh
kanban ticket attach DEV-12 spec.md                        # adds it, or replaces the one with that name
kanban ticket attach DEV-12 - --name reviews/2.md < review.md
kanban ticket attachment DEV-12 spec.md                    # prints it
kanban ticket attachment DEV-12 spec.md --out ./spec.md
kanban ticket detach DEV-12 spec.md
```

`ticket view` lists them with their size and sha256. Text attachments are searchable. Adding, replacing or removing one is logged, and raises the ticket's version like any other change.

Names are letters, digits, dots, dashes and underscores, with `/` between folders, at most 255 bytes per part and 1 KB in all. Two names that differ only in case, or where one would be a folder of the other, can't both be on a ticket: they must work as files on any filesystem.

**Archive.** `board archive` sets `archivedAt` on finished tickets that had no change for `--days` (30). They leave the board's columns, but can still be viewed and searched, and keep their number. They can't be changed any more.

**People decide.** In a status with `hitl` set, only the owner moves the ticket on. That is how they answer a question or give an approval.

**Transactions.** Every command is one transaction on the server's database, which checks the rules and writes in one go. Two agents that move the same ticket at once can't both succeed: the second one sees the first one's change and fails, or finds the move no longer allowed. Every write raises the ticket's `version` by one.

## Housekeeping

```cron
0 3 * * *  kanban board archive --days=30
*/15 * * * *  kanban board health DEV --minutes=60 || <send an alert>
```

Run `board health` from cron and not from the dispatcher: if the dispatcher is what died, it can't report that. Make `--minutes` longer than the time between two runs of the dispatcher.

Cron reads `~/.config/kanban/client.json` of the user it runs as. `archive` needs the owner's token. Cron has a short `PATH`, so you may need the full path to `kanban` and `node`. `board stale` only reports, so let the dispatcher run it: it decides what to do with each ticket.

## Backups

```sh
kanban export ./kanban-2026-12-15        # the whole server into a new folder
kanban import ./kanban-2026-12-15        # into an empty server: all of it, or nothing
```

An export is one consistent state of the server, taken while it keeps working: every board config, the board counters, the owner's and dispatchers' tokens, and every ticket, archived ones too, with its markdown, attachments and log. Agent tokens, notifications waiting to be sent and runs in progress are left out: a ticket a run held comes back free, so a dispatcher picks it up again.

The folder holds plain files, with `manifest.json` listing the size and sha256 of each. `export` only puts the folder in place once every file matches. `import` checks the folder before sending anything, and the server checks it again as it restores. It only goes into a server without tickets or a config, such as a fresh one with only a bootstrap token, and its ticket numbers go on where the export's left off. It works across stores, so it can also move a server from sqlite to postgres.

`kanban backup` keeps exports in an S3 bucket, or one on Cloudflare R2, through [`@kanban-agents/backup`](../backup/README.md):

```sh
kanban backup export --prefix hourly     # uploads hourly/kanban-<time>.tar.gz
kanban backup list --prefix hourly       # newest first
kanban backup import --prefix hourly     # the latest, into an empty server
kanban backup import hourly/kanban-2026-12-15T09-00-00Z.tar.gz
```

The bucket is in `~/.config/kanban/backup.json`, `--config <file>` or `KANBAN_BACKUP_CONFIG`, and the credentials come from the AWS environment or a profile. The backup package's README has the config, R2 and S3 setup, and schedules.

## Development

```sh
npm test            # builds first, then runs the built CLI against a server started for each test
npm run typecheck   # includes the tests
```

Set `KANBAN_TEST_DIR` to run the tests on another filesystem.
