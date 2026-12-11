---
name: kanban-dispatch
description: Hand out work from a kanban board with the `kanban` CLI - take the next ticket from the queue, start it, and deal with stale or blocked tickets. Only for the agent that assigns work to others, not for agents that work on a ticket.
---

# Handing out work from a kanban board

Read the `kanban-ticket` skill too: it covers moving, commenting, blocking and exit codes.

The board decides which ticket is next and where it can go. It doesn't know which agent does what. Use `assignees` if it is filled in, and your own rules for the status and tags if it is empty.

## Hand out the next ticket

1. Take it. `null` means there is nothing to do, or enough is running already.

   ```sh
   kanban board pop DEV --max-taken=<limit>
   ```

   Use the boards and the limit you were given for how many tickets may run at once, for example `kanban board pop DEV OPS --max-taken=2`. Several boards are one queue. Several dispatchers can run at the same time: together they never go over it, as long as every ticket you start stays taken (step 2).

2. Look at its `status`. Does the work happen there, or does it have to move first?

   - **It happens there**, for example after a failed review: hand it out as it is.
   - **It has to move first**, for example from `ready`: choose from the `edges` in `kanban ticket status DEV-12`, then move it **with `--take`**. Without it, the ticket goes back in the queue and is handed out twice.

     ```sh
     kanban ticket move DEV-12 in-progress --take --assign=<agent>
     ```

3. Give the agent the ticket ID, and say whether it or you will move the ticket afterwards.

When the work is done, the ticket is moved without `--take`. That puts it back in the queue for the next stage.

If you can't hand out a ticket that you took, give it back with `kanban ticket release DEV-12`.

### When the board is full

A board can limit how much work is unfinished at once. At the limit, `pop` only offers tickets that were already started, that still need work before they can start, or that started work is waiting on. `null` then means: wait for work to finish, don't look for something else to start. `kanban board list` shows `wip` and `wipLimit`.

Starting a ticket can still fail with exit code 2 if someone else started one just before you. Release the ticket and carry on with `pop`.

### Deadlock: a full board where everything is blocked

This can happen when the board is at its limit and the started tickets wait on one that hasn't started:

1. `DEV-1`, `DEV-2` and `DEV-3` are in progress, the limit is 3, and all of them are blocked by `DEV-4`.
2. `DEV-4` is still in `ready`. If the limit applied to it, it could never start, and nothing would ever move again.

The CLI prevents this: a ticket can start despite the limit while started work is waiting on it. If `DEV-4` waits on `DEV-5` itself, `DEV-5` can start first. So `pop` may give you a new ticket on a full board, and `wip` may go over `wipLimit`. That is intended: start the ticket as usual.

The board can still get stuck when the blocker isn't a ticket, because the CLI can't do anything about those. If `pop` keeps returning `null` while `wip` is at the limit, run `kanban board blocked DEV`:

- **A blocker without a `ticket`:** someone has to sort out what its `reason` says. Chase it, then run `kanban ticket unblock`.
- **A blocker with a `ticket`:** look at that ticket with `kanban ticket status`. It may be taken by an agent that died, or be blocked itself.

Don't unblock or drop tickets just to get below the limit.

### Limit what you get

The queue has tickets from every unfinished status, except those where people do the work (`"queued": false` in `kanban board statuses DEV`). Never hand those out yourself. Tickets with a `waitUntil` show up by themselves when their time has come. Use `--status=ready,in-review` on `peek` and `pop` for only some of them.

## Check for problems

Do this regularly, for example before each round of work.

```sh
kanban board stale DEV
```

| `takenAt` | What it means | What to do |
|---|---|---|
| set | The agent probably died | Check that it is really gone, then `kanban ticket release DEV-12 --author <you>` |
| `null` | Nobody picked it up | Hand it out, or find out what it is waiting for |

```sh
kanban board blocked DEV
```

- If `ticket` is missing, it waits on something else, described in `reason`. Chase that, and unblock the ticket when it is sorted out.
- When a blocking ticket is finished, the block ends by itself. Before you hand out the ticket that was blocked, look at `blockedBy` in `kanban ticket status`. If the blocker was dropped instead of done, check that the ticket still makes sense.

If `looping` is true on a ticket, including one you just got from `pop`, it is going in circles. Don't hand it out again: get a person to look at it. If you already took it, leave it taken until they decide, or `pop` gives it to you again.

```sh
kanban board health DEV --minutes=60
kanban board activity DEV -n 20
```

`health` lists everything that is wrong in `problems`, and exits with code 6 if there is anything. `activity` shows what was handed out and moved lately.
