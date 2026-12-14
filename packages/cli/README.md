# kanban

Kanban boards for agents, stored as plain files. Each ticket is a folder with a markdown file. Tickets move between statuses, but only along the edges that the config allows.

## Setup

Needs Node 22.12 or later.

From the root of kanban-agents:

```sh
npm install                 # installs and builds every package
npm link -w packages/cli   # makes `kanban` available everywhere
```

Copy `src/example.config.json` to a `kanban.config.json`, adjust it, and check it with `kanban board list`.

The CLI uses `--config`, then the `KANBAN_CONFIG` variable, then the nearest `kanban.config.json` going up from the current folder. All agents have to share one kanban folder: locks and ticket numbers don't work across copies.

To give agents the skills, link them into a project:

```sh
mkdir -p <project>/.claude/skills
ln -s "$PWD/skills/kanban-ticket" "$PWD/skills/kanban-dispatch" <project>/.claude/skills/
```

`kanban-ticket` is for every agent. `kanban-dispatch` is only for the one that hands out work.

## Config

| Field | |
|---|---|
| `root` | Folder for the kanban files. A relative path starts from the config file's folder |
| `fileType` | Extension of the ticket content, e.g. `md` |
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
| `queued` | Optional. Set it to `false` if people do the work in this status, so agents don't get its tickets |
| `delayMinutes` | Optional. Keeps tickets out of the queue for this long after they enter this status. Not for the end column |
| `loopingAfterVisits` | Optional. Reports a ticket as looping from this visit on. With `2` on `request-changes`, that is the second failed review |
| `edges` | Where a ticket can move to from here. The key is the status, the value tells agents when to choose it |

For example, a status where a person reviews a design, and one that checks a release after 15 minutes:

```json
"hitl-rev-design": {
    "label": "Design review",
    "staleAfterMinutes": 1440,
    "takenStaleAfterMinutes": null,
    "queued": false,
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

IDs are lowercase letters, digits and dashes. `src/config.schema.json` describes the format for editors. The rules that span several fields, such as having one start column, are only checked by the CLI.

## Commands

Run `kanban board --help`, `kanban ticket --help` or `kanban search --help` for the full list, and add `--help` to a command for its options.

Output is JSON, except for `board view --table`, `board blocked --table` and `ticket view --content`. Errors go to stderr.

```sh
kanban board view DEV --table
kanban ticket new DEV --title "Fix login" --priority 1 --status ready --file spec.md
kanban board peek DEV -n 3 | jq -r '.[].id'
```

Use `npm run -s console -- <command>` to run it without linking. Without `-s`, npm adds its own lines to the output.

| Exit code | |
|---|---|
| 1 | General, including wrong options |
| 2 | Move not allowed: no edge, blocked, or the board is at its WIP limit |
| 3 | Board, column, status or ticket not found |
| 4 | Invalid or missing config |
| 5 | Someone else changed the ticket first |
| 6 | `board health` found a problem |

## How it works

**Queue.** `board peek` and `board pop` offer unfinished tickets that aren't taken, blocked or delayed, and aren't in a status with `queued: false`. The order is priority (1 first), then closest to the end column, then oldest. While the board is at its WIP limit, tickets that are ready to start are left out.

**WIP limit.** When the board is at its limit, no ticket can leave the start column, except to be dropped. Tickets that were already started can always move, forward or back, so work is never stuck halfway. Blocked tickets count too. A ticket that started work is waiting on can start despite the limit, directly or through other blockers, or a board full of blocked tickets would never move again.

**Several boards.** `board peek` and `board pop` take one or more boards, and treat them as one queue: by priority, then how far along its board's workflow a ticket is, then oldest by creation. Ticket numbers can't be compared between boards.

**Taken.** `board pop` marks a ticket as taken, so nobody else gets it. With `--max-taken=2`, it only takes one while fewer than 2 tickets are taken on the boards it was given, which limits how much runs at once. Groups of boards get their own limits:

```sh
kanban board pop AB OPS --max-taken=2    # at most 2 across AB and OPS
kanban board pop DEV SEC --max-taken=1   # at most 1 across DEV and SEC
```

> **Warning: don't put a board in two groups.** A pop only checks the boards it was given. If `DEV,SUP` and `SUP,OPS` both have `--max-taken=2`, a pop for `SUP,OPS` that takes a SUP ticket also uses up room in `DEV,SUP`, without that group being checked. Each group can then end up over its limit, up to the sum of both limits. Groups that share no board always stay within their own limit. Only `pop` checks the limit: `ticket move --take` doesn't. Two things clear the mark:

- `ticket move`, because the work for that status is done. Add `--take` to keep the ticket taken in its new status.
- `ticket release`, which puts the ticket back in the queue without moving it.

**Holds.** Whoever runs the work on a taken ticket can hold it, such as a dispatcher that still has to merge the work after the agent is done. While a ticket is held:

- `peek` and `pop` skip it, and `release` refuses.
- `ticket move` checks the move as usual, but only records it as `pendingMove`. The status stays the same.
- `ticket commit` ends the hold and applies the recorded move, after checking it again. If it no longer fits, for example because the board reached its WIP limit, nothing changes.
- `ticket abort --reason` ends the hold, discards the recorded move, and releases the ticket.

```sh
kanban ticket hold DEV-12 --by run-3f9a
kanban ticket move DEV-12 in-review          # recorded, not applied
kanban ticket commit DEV-12                  # now DEV-12 is in in-review
```

A held ticket is also taken, so if its holder dies, it shows up in `board stale` once `takenStaleAfterMinutes` have passed. `ticket heartbeat` restarts that clock, with an entry in the log instead of a comment.

**Delays.** A ticket with a `waitUntil` stays out of the queue until that time. It comes from `delayMinutes` on the status, or from `--delay-minutes` on `ticket new`, `move` or `edit`, which goes first. The delay counts from the moment the ticket enters the status. The next move ends it, and so does `ticket edit --delay-minutes=0`.

**Editing.** `ticket edit` changes only the options it is given: title, priority, assignees, delay and the markdown. `--assign` replaces the assignees, and `--assign=` clears them.

**Tags.** A ticket has at most one value per tag name, such as `project:dga`. Names and values may only have letters, digits, dashes and underscores. Tags are changed one at a time, so two agents never undo each other's tags:

```sh
kanban ticket new OPS --title "Deploy" --priority 1 --tag project:dga,env:prod
kanban ticket tag add OPS-3 --tag needs --value human      # fails if it has a needs tag already, unless --overwrite
kanban ticket tag remove OPS-3 --tag needs
kanban board view OPS --tag project:dga                    # only tickets with all of these tags
```

**Assignees.** Names that the board stores but doesn't interpret. `ticket move` removes them, so name the new ones with `--assign` every time you move a ticket, even if they stay the same.

**Blockers.** A blocked ticket can only move to the end column. A blocking ticket stops counting once it is in its end column, and the tickets it blocked get a note in their log. Tickets can block each other across boards.

**Stale.** Each status has a limit for waiting tickets and one for taken tickets. The clock restarts at every change made through the CLI, including comments. Editing `ticket.md` directly doesn't count. Blocked tickets are never stale, and for delayed tickets the clock starts when the delay is over.

**Health.** `board health DEV` prints how much work gets done, and exits with code 6 if:

- Too few tickets were pulled (`--min-pulled`, 1 by default) in the last `--minutes` (60 by default), while others waited in the queue all that time. With `--min-taken=2`, two taken tickets are enough too, for boards where the work takes long.
- Unfinished tickets exist, but none of them is queued, taken, delayed or with a person.
- Tickets are stale or looping.

A ticket is pulled when it goes from free to taken, by `board pop` or `ticket move --take`. An empty queue is healthy. `board activity DEV -n 20` shows the latest takes, moves and releases.

**Search.** `kanban search -k login -k auth` finds tickets with either keyword on every board, archived or not. Results are grouped by board, newest first, 20 per board unless you give `-n`. `--board=DEV,SUP` limits the boards. Keywords are whole words: `auth` doesn't find `authentication`. They are lowercased, and may only have letters, digits and dashes. `ticket keyword add DEV-12 login,sso` and `ticket keyword remove DEV-12 sso` change them one at a time, like tags.

`kanban search terms sign` lists the keywords that contain `sign`, most used first, so agents can reuse the words that are already there.

The index is in `<root>/search`, with a line for every ticket that has keywords, in files of 25,000 tickets. It is updated when a ticket's keywords change. A search reads all of it, which takes about half a second with 3 million tickets. If the index gets lost or wrong, or after an import, `kanban search build` builds it again from every ticket. That is slow, but agents can keep working in the meantime.

**Archive.** `board archive` moves finished tickets out of the way, by the date of their last change. They can still be viewed and keep their number, but can't be changed.

## Files

```
<root>/search/tickets-DEV-000001.csv           keywords of DEV-1 to DEV-25000
<root>/boards/<board>/
  tickets/DEV-12/
    ticket.md                                  the content
    meta.json                                  title, status, priority and so on
    log.jsonl                                  moves, comments, blocks and takes
    attachments/                               files that belong to the ticket, such as a spec or a review
  columns/<column>/statuses/<status>/DEV-12    link to the ticket
  archives/2026/12/11/DEV-13/
  activity/2026-12-11.jsonl                    takes, moves and releases on the whole board
  counter                                      last ticket number
  locks/
```

`ticket.md` and the files in `attachments/` can be edited directly. `ticket view` lists the attachments with their paths, and `attachmentsPath` is the folder to add them to. Attachments move with the ticket when it is archived. Change everything else through the CLI, which locks the files. Reading them is always fine, for example to search:

```sh
grep -ril "login" <root>/boards/*/tickets
```

If `meta.json` and a link disagree, for example after a crash, `meta.json` is right and `kanban board repair <board>` fixes the link.

## Housekeeping

```cron
0 3 * * *  KANBAN_CONFIG=/path/to/kanban.config.json kanban board archive --days=30
5 3 * * *  KANBAN_CONFIG=/path/to/kanban.config.json kanban board repair DEV
*/15 * * * *  KANBAN_CONFIG=/path/to/kanban.config.json kanban board health DEV --minutes=60 || <send an alert>
```

Run `board health` from cron and not from the dispatcher: if the dispatcher is what died, it can't report that. Make `--minutes` longer than the time between two runs of the dispatcher.

The files in `activity` can be compressed or deleted when you don't need them any more. Keep at least the days that `board health` looks at.

In git, ignore `columns/`, the `locks/` folders and `search/`. `board repair` creates the links again, and `search build` the index.

Cron has a short `PATH`, so you may need the full path to `kanban` and `node`. `board stale` only reports, so let the dispatcher run it: it decides what to do with each ticket.

## Development

```sh
npm test            # builds first, because some tests run the built CLI
npm run typecheck   # includes the tests
```

Set `KANBAN_TEST_DIR` to run the tests on another filesystem.
