---
name: hitl-open
description: >
  Goes through everything that waits on the owner, one ticket at a time: approvals and feedback in statuses where people decide, access requests, and gate approvals for remote hosts. Records each answer and sends the ticket on. Use for "/hitl-open [board or ticket]", or when the owner wants to answer what's waiting, or says something like "approve OPS-4 with CM3-M9SK".
argument-hint: "[board or ticket]"
---

# /hitl-open [board or ticket]

The owner answers what waits on them. Run with the owner's own token: only it moves tickets out of statuses where people decide, and lifts blockers that are reasons. `kanban whoami` should say `human`. The log shows its name for everything done here.

## Find what waits

With a ticket, only that one. With a board, only that board. Otherwise every board from `kanban board list`. For each board:

```sh
kanban board statuses <board>              # statuses with queued: false wait on the owner
kanban board view <board> --rows 100
kanban board blocked <board>               # blockers without a ticket wait on the owner
```

List them, oldest first, as `/board-view` does under **Waiting on you**, then take them one at a time. For each, read `kanban ticket view <id>`, its markdown with `--content`, and the latest request file in its attachments, then show the owner the question in a few lines with its options and the agent's recommendation. Wait for their answer before doing anything.

## Approval or feedback: a status where people decide

1. **Record the answer** under `## Answer` in the request file: the options chosen, and anything the owner adds.

   ```sh
   kanban ticket attachment DEV-7 request-1.md --out /tmp/request-1.md
   # write the answer into /tmp/request-1.md
   kanban ticket attach DEV-7 /tmp/request-1.md --name request-1.md
   ```

2. **Move the ticket** on the edge the answer leads to. `kanban ticket status DEV-7` lists them:

   ```sh
   kanban ticket move DEV-7 in-progress --comment "Answered request-1.md: A"
   ```

## Access: a block with a reason

The reason says what the owner has to create, such as `Owner: an API key as MAIL_API_KEY`.

1. **The owner does it,** or tells you it's done. If it's a secret, it goes where the request says. Never write a secret's value into a ticket, a comment or a file the agents read.
2. **Record it and unblock:**

   ```sh
   kanban ticket comment DEV-1 "Done: MAIL_API_KEY is set in .env"
   kanban ticket unblock DEV-1
   ```

The same status runs again. If the owner says no, comment why and leave it blocked, or move it on the edge that drops it, as they say.

## Gate approval: a block like `Owner: approve CM3 on stage`

An agent asked to run something on a remote host. The host sent the owner a code for it, such as `CM3-M9SK`, through its own channel, such as Telegram, with what it will run. The code is only in the owner's hands.

1. **Wait for the owner to give the code,** such as "approve OPS-4 with CM3-M9SK". Never make up a code, reuse one, or take it from anywhere but the owner. The first three characters must match the ID in the block's reason.
2. **Hand it to the agent and unblock:**

   ```sh
   kanban ticket comment OPS-4 "Approved: CM3-M9SK"
   kanban ticket unblock OPS-4
   ```

   The next run reads the code from the comment and runs the request, once.
3. **To refuse,** comment why, and leave it blocked or move it on the edge that drops it, as the owner says. The code expires by itself.

A code runs once and expires, after 48 hours by default. If the owner's code is old or was used, the agent has to request again, which sends a new one.

## At the end

Say what was answered, one line each, and what still waits, such as `2 answered. DEV-8 still waits: you wanted to think about it.` The dispatcher picks up the tickets that were sent on within a minute.
