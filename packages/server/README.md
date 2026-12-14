# kanban-server

The kanban HTTP API. It keeps the tickets, checks every rule, and knows who calls: each request carries a token with a name and a role. The `kanban` CLI and `kanban-dispatch` are its clients.

## Run it

```sh
export KANBAN_DB_URL=sqlite:/var/lib/kanban/kanban.db
export KANBAN_LISTEN=127.0.0.1:7420          # or unix:/run/kanban/api.sock

kanban-server token create human --role human  # prints the owner's first token, once
kanban-server                                  # serves the API; applies migrations on start
```

Then apply a board config with the owner's token: `kanban config apply kanban.config.json`. Until one is applied, the routes for boards, tickets and dispatch answer 503. `/health`, `/openapi.json`, `/whoami`, and `/admin/config` and `/admin/tokens` work without one.

| Command | |
|---|---|
| `kanban-server [serve]` | Serve the API |
| `kanban-server token create <name> --role human\|dispatcher [--days n]` | A token, straight in the database. For the first owner token, and when no owner token is left |
| `kanban-server spec <file>` | Write the OpenAPI document |

## Tokens and roles

| Role | Gets its token from | May |
|---|---|---|
| `human` | `kanban-server token create`, or another owner with `kanban token create` | Everything |
| `dispatcher` | The owner, with `kanban token create <name> --role dispatcher` | Read, the `/dispatch` routes, create tickets, comment |
| `agent` | Its dispatcher, for one run on a held ticket | Read, comment on any ticket, create tickets, and change its own ticket and the ones it created |

- **Secrets:** only the sha256 of a secret is stored. The secret is shown once, when the token is created.
- **Authors:** the log shows the token's name for everything done with it, such as `human`, `dispatch-dev`, or `builder (DEV-12 3f9a)` for an agent.
- **The owner's statuses:** only `human` moves a ticket out of a status with `queued: false`, and lifts blockers that are reasons.
- **Agent tokens:** they expire after the minutes they were created with, and `/dispatch/.../commit` and `/abort` revoke them.

Each route lists the roles that may call it as its tags in `GET /openapi.json`.

## Errors

Every error is JSON, `{ "error", "message", "code" }`, where `code` is the exit code the CLI uses:

| HTTP | | code |
|---|---|---|
| 400 | Invalid input, or an invalid config (code 4) | 1 or 4 |
| 401 | No token, or one that is unknown, revoked or expired | 7 |
| 403 | The role or the token's ticket doesn't allow it | 7 |
| 404 | Not found | 3 |
| 409 | Someone else changed it first, or it is taken, held or tagged already | 5 |
| 413 | Over a size limit | 8 |
| 422 | The move doesn't fit: no edge, blocked, or the WIP limit | 2 |
| 503 | No board config applied yet | 4 |

## Data

One sqlite file, in WAL mode. Back it up with `sqlite3 kanban.db ".backup <file>"`, which is safe while the server runs. Copying the file isn't.

## Development

`startTestServer(config)` from `@kanban-agents/server/testing` starts a server on a free port with a fresh database, an owner and a dispatcher token. `spawnTestServer` does the same in its own process, for tests that call the CLI synchronously.
