# Does what workflows/delivery/todo/build.md asks, in the run's worktree, as agent-runner.
title=$(kanban ticket view "$KANBAN_TICKET" | jq -r .title)
# a page of its own, so two runs at once don't change the same file
printf '<p>%s: %s</p>\n' "$KANBAN_TICKET" "$title" > "site/$KANBAN_TICKET.html"
kanban ticket comment "$KANBAN_TICKET" "Added site/$KANBAN_TICKET.html for $title" > /dev/null
kanban ticket move "$KANBAN_TICKET" deploy > /dev/null
