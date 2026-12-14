---
name: kanban-ticket
description: Read, create, comment on, block and move kanban tickets with the `kanban` CLI. Use whenever you work on a ticket, are given a ticket ID such as DEV-12, or need to create or look up one.
---

# Working on a kanban ticket

Output is JSON. Add `--help` to any command for its options.

## Read it first

```sh
kanban ticket view DEV-12             # meta, blockers, allowed moves and the log
kanban ticket view DEV-12 --content   # the markdown
```

The log says what happened before you. If the ticket came back from a review, the last move has the reason.

The `path` field is the markdown file. Read and edit that file directly. `attachments` lists the ticket's other files, such as a spec or a review, with their paths: read the ones your work needs. Add a file by writing it to the folder in `attachmentsPath`. Never change `meta.json`, `log.jsonl`, `counter` or the links in the status folders yourself. Searching through them is fine.

## While you work

```sh
kanban ticket comment DEV-12 "Tests pass, writing the migration" --author <you>
```

- Comment now and then on long work. Without any activity, the ticket is reported as stale and may go to someone else. Editing the markdown doesn't count as activity.
- A comment can have 2,000 characters. Put details in the markdown.
- **If several agents work on the ticket at once, such as reviewers, don't edit the markdown.** You would overwrite each other. Give your verdict with `kanban ticket comment`, starting with `PASS` or `FAIL`.

## Move it

Only move the ticket if that is your job. Look up the options first, every time:

```sh
kanban ticket status DEV-12
```

`edges` lists where it can go and when to choose each. Choose by those descriptions, not by the order they are in. `full` lists statuses it can't go to yet, because the board has too much unfinished work to start another ticket.

```sh
kanban ticket move DEV-12 in-review --author <you> --comment "Login fixed, tests added"
```

- Always say why with `--comment` when you move a ticket back or drop it. It is all the next agent has to go on.
- If the ticket is held (`hold` in `ticket status`), your move is recorded as `pendingMove` and applied once your work is merged. The status only changes then. Don't move it again unless you change your mind about where it goes.
- Moving a ticket removes its assignees. Use `--assign=<names>` to say who works on it next, even if that is the same agent.
- Don't use `--take` unless you keep working on the ticket in its new status.
- If `looping` is true, the ticket keeps coming back to this status. Don't move it again: comment on what keeps failing, and report it to whoever gave you the ticket. `visits` says how often it has been here.
- Some statuses keep a ticket waiting for a while before anyone gets it, for example to see how a release does. Only use `--delay-minutes` if you need a different time than the status sets.

## When you can't continue

```sh
kanban ticket block DEV-12 --by=DEV-9 --reason="Needs the new API" --author <you>
kanban ticket block DEV-12 --reason="Owner has to approve the price" --author <you>
```

Use `--by` when another ticket has to be finished first. That ends the block by itself. Without `--by`, someone has to run `kanban ticket unblock DEV-12` once it is sorted out. To remove a ticket as blocker early, use `--from=DEV-9`.

Blocking doesn't hand the ticket back, so tell whoever gave it to you.

## Create one

Search first, so you don't create a duplicate. Look up which keywords are already used for the subject, then search with them:

```sh
kanban search terms login              # keywords that contain "login", most used first
kanban search -k login -k sign-in      # tickets with either one, on every board
```

Then create it, reusing existing keywords where they fit. Give it a few: they are how the next agent finds it.

```sh
kanban ticket new DEV --title "Fix login" --priority 2 --tag area:ui --keywords=login,sso --file spec.md
```

Keywords are whole words with only letters, digits and dashes, such as `sign-up`. Tags are `name:value` pairs with letters, digits, dashes and underscores, and a ticket has one value per name.

## Change it

```sh
kanban ticket edit DEV-12 --title "Fix SSO login" --priority 1   # only what you give changes
kanban ticket keyword add DEV-12 sso,saml
kanban ticket keyword remove DEV-12 login
kanban ticket tag add DEV-12 --tag needs --value human           # fails if it has a needs tag, unless --overwrite
kanban ticket tag remove DEV-12 --tag needs
```

Change tags and keywords only with these commands, one at a time. Then you never undo what another agent added.

Priority 1 is the most urgent. `--status` can be any status in the start column: see `kanban board statuses DEV`.

## When a command fails

| Exit code | What to do |
|---|---|
| 1 | Read the message and fix the command |
| 2 | The move isn't allowed. The message says why: choose an allowed status, deal with the blocker, or leave the ticket until other work is finished |
| 3 | Check the ID |
| 4 | The config is wrong or missing. Report it, don't change it |
| 5 | Someone else changed the ticket. View it again and decide again, don't just retry |
