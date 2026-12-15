---
name: kanban-board-peek
description: >
  A quick look across every board for the owner: what waits on them, what the agents are running, what they pick up next, and anything stuck. Read-only. Use for "/kanban-board-peek [-n N]", or when asked what is going on overall.
argument-hint: "[-n N]"
---

# /kanban-board-peek [-n N]

A glance at every board at once. `-n N` is how many of the next tickets to show for each queue. The default is 5. For one board in depth, there is `/kanban-board-view <board>`.

This only looks. Never move, block, edit or comment on a ticket from here.

## Gather

```sh
kanban board list                          # every board, with wip and wipLimit
```

For each board with unfinished tickets, run `kanban board view <board> --rows 100`, `kanban board statuses <board>` and `kanban board health <board>`. `health` exits 6 when there is a problem: that is not an error here.

**The queues:** if the project's `CLAUDE.md` names the dispatchers' groups of boards, each group is one queue, with its `maxTaken`: run `kanban board peek <its boards…> -n N` for each. Otherwise, peek each board on its own.

Sort tickets as `/kanban-board-view` does:
- **Waiting on you:** a status with `queued: false`, or blocked by a reason without a ticket. A reason like `Owner: approve CM3 on stage` is a gate approval.
- **Running:** `takenAt` or `hold` set.
- **Stuck:** `looping`, or stale per `health`.

## Show

One screen:

```markdown
## Waiting on you (3)
- DEV-7 Pricing page: in-review, 3 h. Approval
- DEV-1 Alerts: blocked, 1 d. "Owner: an API key as MAIL_API_KEY"
- OPS-4 Deploy: blocked, 5 min. Gate approval: CM3 on stage

## Running (2 of 5)
- DEV-4 Search: in-progress, builder, 12 min
- OPS-2 Restart: in-progress, ops, 4 min

## Next up
- **DEV, DOC** (3 at a time): DEV-9 ready, DOC-5 backlog, …
- **OPS** (1 at a time): nothing waiting

## Stuck (1)
- DEV-8 Import: looping in review, 4 visits

## Boards
| Board | In progress | Waiting on you | Blocked | Done |
|---|---|---|---|---|
| DEV | 4 / 10 | 2 | 1 | 5 |
| … | | | | |
```

- **Running** counts against the queues' `maxTaken`, when the project names them.
- **Next up:** the order `peek` gives. Name the status, not the column.
- **Boards:** only boards with an unfinished ticket. Say how many are empty, such as `3 boards empty`.
- Quote any `health` problem under **Stuck**, with its board.
- Leave out an empty section, except **Waiting on you**, which says `none`.

End with one line: `/kanban-hitl-open` if anything waits on the owner, or `/kanban-board-view <board>` for the board that needs a look.
