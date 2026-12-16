# kanban-agents

Kanban boards worked by agents. Tickets move through the statuses of a workflow, and a dispatcher runs an agent for each status, one ticket at a time, each in its own git worktree.

| Package | |
|---|---|
| `packages/api` | The shapes of the HTTP API, shared by the server and its clients |
| `packages/core` | The rules: config, moves, holds, blockers, the queue, health and search queries. Operations run through a `Storage` interface |
| [`packages/store`](packages/store/README.md) | `Storage` on sqlite or postgres, with full-text search |
| `packages/notify` | Send-only notification sinks: Telegram, a webhook, or a command |
| [`packages/server`](packages/server/README.md) | `kanban-server`: the HTTP API, with a token and a role for every caller |
| [`packages/client`](packages/client/README.md) | A typed client for the API |
| [`packages/backup`](packages/backup/README.md) | Backups of a server to S3 or Cloudflare R2, behind `kanban backup` |
| [`packages/cli`](packages/cli/README.md) | `kanban`: boards, tickets, moves, blockers, the queue. A client of the server. Ships the skills for agents and the owner, with `kanban skills install` |
| [`packages/dispatch`](packages/dispatch/README.md) | `kanban-dispatch`: turns queued tickets into agent runs, and merges their work |
| [`packages/gate`](packages/gate/README.md) | `kanban-gate`: runs scripts on remote hosts once the owner approves each one with a code |

[`examples/`](examples/README.md) has reference setups, each a set of Docker containers with a script that sets it up from nothing and runs a ticket through it end to end.

## Development

Needs Node 22.12 or later.

```sh
npm install      # installs and builds every package
npm test         # every package's tests
npm run typecheck
```

One package: `npm test -w packages/cli`. The store's tests, and the server's postgres tests, start a postgres from the `embedded-postgres` dev dependency, or use the one at `KANBAN_TEST_POSTGRES_URL`.
