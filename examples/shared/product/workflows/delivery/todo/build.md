Build ticket {{TICKET}} on the {{PROJECT}} board. Its spec is in {{TICKET_PATH}}.

1. Make the change in this worktree. Don't change `scripts/`: the run is refused if you do.
2. Comment on the ticket with what you changed: `kanban ticket comment {{TICKET}} "<what changed>"`.
3. Move it on: `kanban ticket move {{TICKET}} deploy`. The dispatcher commits and merges your work.
