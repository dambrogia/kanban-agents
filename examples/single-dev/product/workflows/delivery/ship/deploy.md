Deploy ticket {{TICKET}} to remote, through the gate. Its work is merged on main.

1. Look in the ticket's comments (`kanban ticket view {{TICKET}}`) for a code from the owner, such as `CM3-M9SK`, for the
   request you made earlier.
2. If there is none, ask for the deploy, and block the ticket on the owner with the request's ID:

   ```sh
   id=$(kanban-gate remote request --ticket {{TICKET}} --repo scripts/deploy.sh)
   kanban ticket block {{TICKET}} --reason "Owner: approve $id on remote"
   ```

3. If there is one, run it: `kanban-gate remote run <code>`. If it succeeds, move the ticket to `done`. If it fails,
   comment with its output and move the ticket back to `build`.
