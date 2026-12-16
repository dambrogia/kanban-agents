# Does what workflows/delivery/todo/build.md asks, in the run's worktree, as agent-runner.
title=$(kanban ticket view "$KANBAN_TICKET" | jq -r .title)
printf '<p>%s: %s</p>\n' "$KANBAN_TICKET" "$title" >> site/index.html
kanban ticket comment "$KANBAN_TICKET" "Added $title to site/index.html" > /dev/null
kanban ticket move "$KANBAN_TICKET" deploy > /dev/null
