# kanban-server

The kanban HTTP API. It keeps the tickets, checks every rule, and knows who calls: each request carries a token with a name and a role. The `kanban` CLI and `kanban-dispatch` are its clients.

## Run it

```sh
export KANBAN_DB_URL=sqlite:/var/lib/kanban/kanban.db
export KANBAN_LISTEN=127.0.0.1:7420          # or unix:/run/kanban/api.sock
export KANBAN_WORKER_SECONDS=60              # how often the background work runs (default 60)
export TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=…  # whatever the config's sinks name

kanban-server token create human --role human  # prints the owner's first token, once
kanban-server                                  # serves the API; applies migrations on start
```

Then apply a board config with the owner's token: `kanban config apply kanban.config.json`. Until one is applied, the routes for boards, tickets and dispatch answer 503. `/health`, `/openapi.json`, `/whoami`, and `/admin/config`, `/admin/tokens` and `/admin/outbox` work without one.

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

## Notifications

The server tells people when something needs them, through the sinks in the board config's `notify`. Sinks only send: nothing reads replies. Secrets are never in the config, only the names of the server's environment variables that hold them.

```json
"notify": [
    { "type": "telegram", "name": "phone", "levels": ["action", "error", "critical"], "botTokenEnv": "TELEGRAM_BOT_TOKEN", "chatIdEnv": "TELEGRAM_CHAT_ID" },
    { "type": "webhook", "levels": ["critical"], "url": "https://example.com/kanban", "secretEnv": "WEBHOOK_SECRET" },
    { "type": "command", "levels": ["warn"], "run": "/usr/local/bin/notify-sms" }
],
"watch": { "dispatcherSilentMinutes": 15, "archiveDays": 30 }
```

| Sink | Sends |
|---|---|
| `telegram` | `[level] message` to the chat, through the Bot API |
| `webhook` | A POST of `{ "key", "level", "message", "ticket", "at" }` as JSON. With `secretEnv`, `X-Kanban-Signature: sha256=<hex HMAC of the body>` |
| `command` | Runs the command through the shell, with `KANBAN_NOTIFY_LEVEL`, `KANBAN_NOTIFY_MESSAGE` and `KANBAN_NOTIFY_TICKET` in its environment. A non-zero exit counts as a failure |

Each sink gets the levels it lists. A sink's `name` (default: its type and position, such as `webhook-2`) shows in the outbox.

| Event | Level | When |
|---|---|---|
| Waiting on you | `action` | A move by anyone but the owner, such as an agent's committed by its dispatcher, arrives in a status with `queued: false` |
| Asks you | `action` | An agent blocks its ticket on a reason, not on another ticket |
| Stale | `warn` | A ticket has had no activity for longer than its status allows. Once, until it changes again |
| Dispatcher silent | `critical` | A dispatcher that called before hasn't for `watch.dispatcherSilentMinutes` (15). Once, until it calls again |
| Dispatcher events | any | What a dispatcher reports with `POST /dispatch/events`, such as runs that failed or a login that expired |

**Delivery.** A notification is written to the outbox in the same transaction as the change it is about, so nothing is sent for a change that failed. The server's workers send it, every `KANBAN_WORKER_SECONDS`:

- A sink that fails is tried again after 1 minute, then 2, 4 and so on, at most an hour apart. Sinks that already got it don't get it again.
- After a day, a notification that still hasn't reached every sink is given up, and the server logs it.
- The same key is sent at most once an hour. A dispatcher's event without a `key` is keyed by its sender and message, so repeats of the same message within the hour are dropped.
- Without a sink for its level, a notification is done at once.
- Done notifications are deleted after a week.

`GET /admin/outbox` (owner) lists the latest notifications, with the sinks each reached, the number of attempts and the last error.

**The workers** also archive finished tickets once a day, after `watch.archiveDays` without a change, if it is set, and delete agent tokens a week after they were revoked or expired.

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
