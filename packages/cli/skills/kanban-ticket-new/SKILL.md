---
name: kanban-ticket-new
description: >
  Files a kanban ticket for the owner from a sentence, such as "/kanban-ticket-new the signup page is slow on mobile". Picks the board, checks for duplicates, writes a searchable title and a short markdown, and creates it. Use for "/kanban-ticket-new <sentence>", or when the owner asks to file, add or log a ticket.
argument-hint: <sentence>
---

# /kanban-ticket-new <sentence>

Turn the owner's sentence into a ticket, and create it. Don't ask for confirmation, unless the board or a possible duplicate is unclear.

## 1. The board

```sh
kanban board list
```

Pick the board the sentence is about, by its label and what the project's `CLAUDE.md` says each board is for. If it names a board or prefix, use that. If two fit, ask which, in one line.

## 2. Duplicates

```sh
kanban search <the sentence's key words> --board <board>
```

Try two or three wordings. If an unfinished ticket already covers it, don't create one: show its ID and title, and offer to comment on it instead.

## 3. The ticket

- **Title:** what it is about, in the words someone would search for. `Signup page slow on mobile`, not `Fix issue`.
- **Priority:** 1 only for something broken that people use. 2 for most work. 3 for nice to have.
- **Status:** the board's first start status, unless the sentence says otherwise. `kanban board statuses <board>` lists them.
- **Tags:** only the ones the project uses, as `name:value`.
- **Markdown,** short:

  ```markdown
  # Signup page slow on mobile

  ## What
  The owner's sentence, said plainly, with anything they added.

  ## Why
  Who it affects, and what happens if nothing changes.

  ## Done when
  - How to tell it's done, such as "the page loads in under 2 s on a mid-range phone".
  ```

  Don't invent requirements: leave out what the owner didn't say, and the agents will ask or decide.

```sh
kanban ticket new <board> --title "Signup page slow on mobile" --priority 2 --file - <<'EOF'
…
EOF
```

## 4. Say what was filed

One line: the ID, the title and the board, such as `Filed DEV-14: Signup page slow on mobile (priority 2, backlog).`
