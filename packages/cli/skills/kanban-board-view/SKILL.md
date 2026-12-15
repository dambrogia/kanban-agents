---
name: kanban-board-view
description: >
  Shows one board for the owner: what is in each column, what is running, what waits on the owner, what is blocked or stuck, and what happened lately. Read-only. Use for "/kanban-board-view <board>", or when asked what is going on with a board.
argument-hint: <board>
---

# /kanban-board-view <board>

Show the owner one board at a glance. `<board>` is a board's ID or prefix, such as `dev` or `DEV`. Without one, run `kanban board list` and ask which.

This only looks. Never move, block, edit or comment on a ticket from here. Point the owner to `/kanban-hitl-open` for anything that waits on them.

## Gather

Run these together:

```sh
kanban board list                          # the board's label, wip and wipLimit
kanban board view <board> --rows 100       # every ticket, by column
kanban board statuses <board>              # statuses with queued: false wait on the owner
kanban board blocked <board>
kanban board health <board>                # exits 6 when there is a problem: that is not an error here
kanban board activity <board> -n 15
```

Sort each ticket into one state, first match wins:

| State | When |
|---|---|
| **Waiting on you** | Its status has `queued: false`, or it is blocked by a reason without a ticket. A reason like `Owner: approve CM3 on stage` is a gate approval |
| **Running** | `takenAt` or `hold` is set |
| **Waiting on a ticket** | Blocked by another ticket that isn't finished |
| **Stuck** | `looping` is true, or `health` names it as stale |
| **Later** | `waitUntil` is in the future |
| **Queued** | The rest of the unfinished tickets |
| **Finished** | In the end column |

## Show

Keep it to one screen. Times are relative, such as `2 h ago`.

```markdown
## DEV: Development. 4 of 10 in progress. Healthy

**Waiting on you (3)**
- DEV-7 Pricing page: in-review, 3 h. Approval: request-1.md
- DEV-1 Alerts: blocked, 1 d. "Owner: an API key as MAIL_API_KEY"
- DEV-5 Migration: blocked, 20 min. Gate approval: CM3 on stage

**Running (1)**
- DEV-4 Search: in-progress, taken 12 min ago

**Waiting on a ticket (1)**
- DEV-3 Signup: waiting on OPS-2 (in-progress)

**Stuck (0)**

**Queued (3)**, in the order they'll be picked up
- DEV-9 …, priority 1, ready

| Backlog | In progress | Review | Done |
|---|---|---|---|
| 3 | 4 | 1 | 5 |

**Lately**
- 10 min ago: DEV-4 moved to in-progress by builder
```

- **Waiting on you** comes first. For a status where people decide, name the latest request file in the ticket's attachments, as the project's conventions call it. For a block, quote the reason.
- **Stuck:** say why in a few words, such as `looping in review, 4 visits` or `no activity for 2 d`.
- **Health:** if `health` lists problems, quote them under the title.
- Leave out an empty section other than **Waiting on you** and **Stuck**, which say `none`.
- Finished tickets are only counted, unless the owner asks for them.

End with one line on what needs the owner, such as `3 tickets wait on you: /kanban-hitl-open DEV`, or `Nothing waits on you.`
