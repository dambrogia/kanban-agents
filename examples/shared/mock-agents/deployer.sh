# Does what workflows/delivery/ship/deploy.md asks, in the run's worktree, as agent-runner.
# The owner's code is in a comment on the ticket, made after the ticket was blocked on them: their answer.
code=$(kanban ticket view "$KANBAN_TICKET" | jq -r '
    .log as $log
    | ([$log | to_entries[] | select(.value.type == "block") | .key] | last) as $blocked
    | if $blocked == null then empty
      else [$log[$blocked + 1:][] | select(.type == "comment") | .comment | scan("\\b[0-9A-Z]{3,}-[0-9A-Z]{4}\\b")] | last // empty
      end')

if [ -z "$code" ]; then
    # its last line is the request's ID. Not in a pipe, so a refused request fails the run instead of blocking on nothing
    output=$(kanban-gate remote request --ticket "$KANBAN_TICKET" --repo scripts/deploy.sh)
    id=$(printf '%s\n' "$output" | tail -n 1)
    kanban ticket block "$KANBAN_TICKET" --reason "Owner: approve $id on remote" > /dev/null
elif output=$(kanban-gate remote run "$code" 2>&1); then
    kanban ticket move "$KANBAN_TICKET" done --comment "Deployed: $output" > /dev/null
else
    kanban ticket comment "$KANBAN_TICKET" "The deploy failed: $output" > /dev/null
    kanban ticket move "$KANBAN_TICKET" build > /dev/null
fi
