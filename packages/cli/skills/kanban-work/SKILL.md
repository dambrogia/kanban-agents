---
name: kanban-work
description: >
  How a dispatched run works on its ticket: reading it, writing your part in the ticket's files, ending with one move, asking the owner only when you must, running something on a remote host through the gate, filing other tickets and reviewing with several agents. Read it at the start of every run the dispatcher starts.
---

# Working a ticket in a run

The dispatcher started you on one status of one ticket. Your prompt says which, and what to do there. This skill covers what every run does the same way. The `kanban-ticket` skill is the reference for the commands: where the two differ, this one holds in a run.

- **`$KANBAN_TICKET`** is your ticket, such as `DEV-12`. Your token (`KANBAN_TOKEN`) is your own for this run: it changes this ticket and the tickets you create, and the log shows its name for everything you do.
- **The project's conventions** are in its `CLAUDE.md`, or the README of its workflow: which attachments each status writes, what its owner statuses mean, which board handles work on remote hosts. Follow them where this skill is general.

## 1. Read before you work

```sh
kanban ticket view $KANBAN_TICKET          # meta, blockers, log, attachments, and the paths of its files
kanban ticket status $KANBAN_TICKET        # where it can go, visits, looping, pendingMove
```

- **The ticket's files are in your worktree**, in `$KANBAN_TICKET_DIR`: `ticket.md` and the `attachments` folder, which `ticket view` shows as `path` and `attachmentsPath`. Read the markdown first, then only the attachments your prompt names.
- **The log** says what happened before you. If the ticket came back to your status, the last move's comment says why.

## 2. Write your part

- **Edit the ticket's files as plain files.** When the run ends cleanly, what you changed, added or deleted there is saved to the ticket. A run that fails saves nothing.
- **Don't use `kanban ticket attach`, `detach` or `edit --file` on your own ticket during a run.** Your change and the file's would both be kept.
- **Attachment names** come from the project's conventions. Keep each round in its own file, such as `review-2.md` after `review-1.md`, and change only the files your status writes.
- **The markdown is the summary** every status shares. Keep it short, add a line for your run, and leave the details in attachments.
- **Code** is changed and committed in your worktree, with messages starting with the ticket ID, such as `DEV-12: send alerts`. The dispatcher merges your branch when you're done. Never push, merge or switch branches.

## 3. End with one move

```sh
kanban ticket move $KANBAN_TICKET <status> --comment "<why, in a line or two>"
```

- **The move is recorded, not applied.** The ticket is held while you run, so `ticket status` shows it as `pendingMove`. The dispatcher applies it after your work is merged, and discards it if the merge fails. Move again only if you change your mind.
- **Comment on every move**, and always when you send a ticket back or drop it. The comment is all the next agent sees first.
- **Don't use `--assign` or `--take`.** The dispatcher decides who runs next.
- **Too early to finish**, such as a number that needs a week of data: don't move. Delay it with `kanban ticket edit $KANBAN_TICKET --delay-minutes <n>`, and comment why.
- **Can't finish:** don't move. Comment with what's done and what's left. The dispatcher runs the status again later, and after repeated failures blocks the ticket for the owner.
- **`looping` is true:** the ticket keeps coming back here. Don't send it round again. Unless your prompt or the project's conventions say otherwise, block it for the owner, saying what keeps failing, and end without a move:

  ```sh
  kanban ticket block $KANBAN_TICKET --reason "Owner: looping in review after 4 visits: the tests keep failing on the migration"
  ```

## 4. The owner

The owner's time is the scarcest thing here. Ask only if all three are true. Otherwise decide, note why in the markdown, and go on.

1. **Nothing else can settle it:** not the project's files, research or a review. Agents disagreeing is settled by the reviewer.
2. **A wrong call is expensive or can't be undone.** Between two reasonable options, take the one that is easier to undo.
3. **It is one of these kinds:**

| Kind | For | How |
|---|---|---|
| **Approval** | Spending money, a public commitment, deleting data, or what the project leaves to the owner | Move to a status where people decide (`queued: false` in `kanban board statuses`). Only on an edge your status has |
| **Feedback** | A direction only the owner can set, or a matter of taste a review couldn't settle | The same |
| **Access** | Something only the owner can create: an account, an API key, a DNS record | Block the ticket with a reason starting `Owner:`, from any status |

Without an edge to such a status, approval and feedback aren't yours to ask for: decide, or take the edge that rejects the ticket, and say why.

**Write the request as a file** with the name the project uses, or else `request-<n>.md`, numbered after any already there, such as `request-2.md` after `request-1.md`. The owner reads it on a phone, without context, so it has to stand on its own:

```markdown
# DEV-12: approval

**Why only you:** either choice changes what gets built, and the reviewers disagree

## Question 1: Reuse the dashboard's components?
Two or three lines of context, naming the attachments that matter.
- **A.** Reuse them. Recommended: it's one list and one settings page.
- **B.** New components.

## Answer
```

- **Every question has options and a recommendation.** Ask everything that's needed now, in one file.
- **For access, say exactly what to create and where it goes:** the service, the permissions, the variable's name and the file it goes in. Never ask for a secret's value, in the request or its answer.

Then send it: for approval or feedback, move to the owner's status with the request's name in the comment. For access, block and end the run without a move:

```sh
kanban ticket block $KANBAN_TICKET --reason "Owner: an API key as MAIL_API_KEY (see the request in the attachments)"
```

**When the answer comes back,** the `## Answer` of the request, or the owner's comment, is the decision. Work from it, and don't ask again.

## 5. Remote hosts: the gate

Nothing runs on a remote host, such as stage or prod, without the owner's approval. `kanban-gate` asks for it, and runs what was approved, once.

1. **Request it.** A command or two, up to 5 lines, goes inline. Anything longer is a script committed in the repository, which has to be on `main` first: the owner reads it there. Your work is merged only when the run ends, so commit the script, note in the markdown that it waits to be requested, delay the ticket a minute (`kanban ticket edit $KANBAN_TICKET --delay-minutes 1`) and end the run without a move. Request it in the next run.

   ```sh
   kanban-gate stage request -c 'systemctl restart app'
   kanban-gate stage request --repo scripts/migrate.sh
   kanban-gate stage request --root --repo scripts/install-cron.sh     # as root, only when it must be
   ```

   It prints the request's ID, such as `CM3`. The ticket is `$KANBAN_TICKET` unless you give `--ticket`.
2. **Block the ticket and end the run without a move:**

   ```sh
   kanban ticket block $KANBAN_TICKET --reason "Owner: approve CM3 on stage"
   ```

3. **When the ticket comes back,** the owner's comment has the code, such as `Approved: CM3-M9SK`. Run it:

   ```sh
   kanban-gate stage run CM3-M9SK
   ```

   It runs once, and passes on the script's output and exit code. `kanban-gate stage status CM3` shows the request, its state and its last output.

| Exit code | Means |
|---|---|
| The script's own | It ran. Judge the result as you would on your own machine |
| 125 | The host refused: read why. Never guess or retry a code: wrong codes kill the request and lock the gate |
| 255 | ssh failed: the host can't be reached. Comment, and end without a move |

A code that expired or was used is no good: request again, and block again.

## 6. Other tickets

**Before filing one, search,** as `kanban-ticket` says. The project's conventions say which board takes what, and which tags it expects. Say in its markdown which ticket filed it and why, such as `Filed from DEV-12: …`.

**To wait on another ticket,** block on it and end the run without a move. The dispatcher runs your status again once it is finished. Then read its log: finished can mean done or dropped.

```sh
kanban ticket block $KANBAN_TICKET --by OPS-4 --reason "Deploy to stage first"
```

## 7. Reviews with several agents

When your prompt names reviewers:

1. **Ask them in parallel,** one subagent each. Give each the ticket, the files to review, what it checks, the last review on a later round, and ask for `PASS` or `FAIL` per point with evidence: a path, a command and its output, or a quote.
2. **Check the evidence yourself** for every `FAIL`, and any `PASS` that seems unlikely.
3. **Write the review file,** with the verdict first and numbered changes, each specific enough to fix without asking.
4. **Move** on the edge the verdict leads to, naming the review file in the comment.

## 8. Never

- Change a ticket other than yours and the ones you filed in this run.
- Change the board config, the dispatcher's config or hooks, or the skills, unless your ticket is about them.
- Run anything on a remote host except through the gate.
- Look for another token than yours, or work around a refusal.
