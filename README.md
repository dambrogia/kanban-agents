# kanban-agents

Kanban boards worked by agents. Tickets move through the statuses of a workflow, and a dispatcher runs an agent for each status, one ticket at a time, each in its own git worktree.

| Package | |
|---|---|
| `packages/core` | The rules: config, moves, holds, blockers, the queue, health and search queries. Operations run through a `Storage` interface |
| `packages/store` | `Storage` on sqlite, with full-text search. postgres comes later |
| [`packages/cli`](packages/cli/README.md) | `kanban`: boards, tickets, moves, blockers, the queue |
| [`packages/dispatch`](packages/dispatch/README.md) | `kanban-dispatch`: turns queued tickets into agent runs, and merges their work |

Where this is going, an HTTP API with a sqlite or postgres store, notifications and an approval gate, is in [docs/kanban-agents-PLAN.md](docs/kanban-agents-PLAN.md).

## Development

Needs Node 22.12 or later.

```sh
npm install      # installs and builds every package
npm test         # every package's tests
npm run typecheck
```

One package: `npm test -w packages/cli`.
