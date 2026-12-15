---
name: kanban-ticket
description: Read, create, comment on, block and move kanban tickets with the `kanban` CLI. Use whenever you work on a ticket, are given a ticket ID such as DEV-12, or need to create or look up one.
---

# Working on a kanban ticket

Output is JSON. Add `--help` to any command for its options.

In a run the dispatcher started, read the `kanban-work` skill too: it covers how a run reads its ticket, writes its part, ends with a move, asks the owner and runs something on a remote host. Where the two differ, `kanban-work` holds in a run.

Your token (`KANBAN_TOKEN`) says who you are: the log shows its name for everything you do. An agent's token lets you change your own ticket and the tickets you create. You can read and comment on any ticket. `kanban whoami` shows your name and ticket.

## Read it first

```sh
kanban ticket view DEV-12             # meta, blockers, allowed moves and the log
kanban ticket view DEV-12 --content   # the markdown
```

The log says what happened before you. If the ticket came back from a review, the last move has the reason.

**In a run, your ticket's files are in the worktree,** in `$KANBAN_TICKET_DIR`. `ticket view` of your own ticket shows `path`, its markdown, and `attachmentsPath`, the folder with its attachments. Read and edit them as plain files: when the run ends, what you changed, added or deleted there is saved to the ticket. Don't use the commands below on your own ticket during a run, or your change and the file's would both be kept.

Otherwise, `attachments` lists the ticket's other files, such as a spec or a review. Read the ones your work needs, and add your own:

```sh
kanban ticket attachment DEV-12 spec.md               # prints it
kanban ticket attach DEV-12 review.md                 # adds it, or replaces the one with that name
kanban ticket attach DEV-12 - --name reviews/2.md     # from stdin
kanban ticket edit DEV-12 --file ticket.md            # replaces the markdown
```

## While you work

```sh
kanban ticket comment DEV-12 "Tests pass, writing the migration"
```

- Comment now and then on long work. Without any activity, the ticket is reported as stale and may go to someone else. Any change counts, including `ticket edit --file` and attachments.
- A comment can have 2,000 characters. Put details in the markdown.
- **If several agents work on the ticket at once, such as reviewers, don't edit the markdown.** You would overwrite each other. Give your verdict with `kanban ticket comment`, starting with `PASS` or `FAIL`.

## Move it

Only move the ticket if that is your job. Look up the options first, every time:

```sh
kanban ticket status DEV-12
```

`edges` lists where it can go and when to choose each. Choose by those descriptions, not by the order they are in. `full` lists statuses it can't go to yet, because the board has too much unfinished work to start another ticket.

```sh
kanban ticket move DEV-12 in-review --comment "Login fixed, tests added"
```

- Always say why with `--comment` when you move a ticket back or drop it. It is all the next agent has to go on.
- If the ticket is held (`hold` in `ticket status`), your move is recorded as `pendingMove` and applied once your work is merged. The status only changes then. Don't move it again unless you change your mind about where it goes.
- Moving a ticket removes its assignees. Use `--assign=<names>` to say who works on it next, even if that is the same agent.
- Don't use `--take` unless you keep working on the ticket in its new status.
- If `looping` is true, the ticket keeps coming back to this status. Don't move it again: comment on what keeps failing, and report it to whoever gave you the ticket. `visits` says how often it has been here.
- Some statuses keep a ticket waiting for a while before anyone gets it, for example to see how a release does. Only use `--delay-minutes` if you need a different time than the status sets.

## When you can't continue

```sh
kanban ticket block DEV-12 --by=DEV-9 --reason="Needs the new API"
kanban ticket block DEV-12 --reason="Owner has to approve the price"
```

Use `--by` when another ticket has to be finished first. That ends the block by itself. Without `--by`, the block waits on the owner, who lifts it with `kanban ticket unblock DEV-12` once it is sorted out: you can't. To remove a ticket as blocker early, use `ticket unblock DEV-12 --from=DEV-9`.

Blocking doesn't hand the ticket back, so tell whoever gave it to you.

## Create one

Search first, so you don't create a duplicate. Search reads titles, markdown, tag values and text attachments, on every board, archived tickets included:

```sh
kanban search login                    # every word has to match
kanban search "single sign on" -saml   # a phrase, and a word that must not be there
```

Then create it, with a title and markdown that say what it is about in the words someone would search for:

```sh
kanban ticket new DEV --title "Fix login" --priority 2 --tag area:ui --file spec.md
```

Tags are `name:value` pairs with letters, digits, dashes and underscores, and a ticket has one value per name.

## Change it

```sh
kanban ticket edit DEV-12 --title "Fix SSO login" --priority 1   # only what you give changes
kanban ticket tag add DEV-12 --tag needs --value human           # fails if it has a needs tag, unless --overwrite
kanban ticket tag remove DEV-12 --tag needs
```

Change tags only with these commands, one at a time. Then you never undo what another agent added.

Priority 1 is the most urgent. `--status` can be any status in the start column: see `kanban board statuses DEV`.

## When a command fails

| Exit code | What to do |
|---|---|
| 1 | Read the message and fix the command |
| 2 | The move isn't allowed. The message says why: choose an allowed status, deal with the blocker, or leave the ticket until other work is finished |
| 3 | Check the ID |
| 4 | The config is wrong or missing. Report it, don't change it |
| 5 | Someone else changed the ticket. View it again and decide again, don't just retry |
| 6 | `board health` found a problem: read `problems` |
| 7 | Your token doesn't allow it, such as another agent's ticket or a status where people decide. Comment on the ticket, or file a new one, instead. Don't look for another token |
| 8 | Too large: the markdown has a limit of 64 KB, an attachment 10 MB. Put long text in an attachment, and split large files |
