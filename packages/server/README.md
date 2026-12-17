# kanban-server

The kanban HTTP API. It keeps the tickets, checks every rule, and knows who calls: each request carries a token with a name and a role. The `kanban` CLI and `kanban-dispatch` are its clients.

## Run it

```sh
export KANBAN_DB_URL=sqlite:/var/lib/kanban/kanban.db  # or postgres://kanban:…@localhost/kanban
export KANBAN_LISTEN=127.0.0.1:7420          # or unix:/run/kanban/api.sock
export KANBAN_WORKER_SECONDS=60              # how often the background work runs (default 60)
export TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=…  # whatever the config's sinks name

kanban-server token create human --role human  # prints the owner's first token, once
kanban-server                                  # serves the API; applies migrations first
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
| `dispatcher` | The owner, with `kanban token create <name> --role dispatcher [--boards WEB,API]` | Read, the `/dispatch` routes, create tickets, comment. With boards, only on those boards |
| `agent` | Its dispatcher, for one run on a held ticket | Read, comment on any ticket, create tickets, and change its own ticket and the ones it created. Only on its dispatcher's boards, if it has them |

- **A dispatcher's boards:** a dispatcher token created with `boards` changes tickets only on those boards: it pops, holds, runs, delays, blocks, comments on and creates tickets there, and gets agent tokens and sends notifications only for their tickets. It still reads every board. A pop that names another board is refused whole (403, exit 7). Its agents get the same boards: an agent it starts can't create, comment on or change a ticket on another board either. Boards are given by ID or prefix and kept as IDs, so a board config has to be applied first. Without `boards`, a dispatcher and its agents work on every board.
- **Secrets:** only the sha256 of a secret is stored. The secret is shown once, when the token is created.
- **Authors:** the log shows the token's name for everything done with it, such as `human`, `dispatch-dev`, or `builder (DEV-12 3f9a)` for an agent.
- **The owner's statuses:** only `human` moves a ticket out of a status with `hitl` set, and lifts blockers that are reasons.
- **Agent tokens:** they expire after the minutes they were created with, and `/dispatch/.../commit` and `/abort` revoke them.

Each route lists the roles that may call it as its tags in `GET /openapi.json`.

## Notifications

The server tells people when something needs them, through the sinks in the board config's `notify`. Sinks only send: nothing reads replies. Secrets are never in the config, only the names of the server's environment variables that hold them.

```json
"notify": [
    { "type": "telegram", "name": "phone", "levels": ["action", "error", "critical"], "botTokenEnv": "TELEGRAM_BOT_TOKEN", "chatIdEnv": "TELEGRAM_CHAT_ID" },
    { "type": "webhook", "levels": ["critical"], "url": "https://example.com/kanban", "secretEnv": "WEBHOOK_SECRET" },
    { "type": "webhook", "name": "slack", "levels": ["error"], "urlEnv": "SLACK_WEBHOOK_URL" },
    { "type": "command", "levels": ["warn"], "run": "/usr/local/bin/notify-sms \"$KANBAN_NOTIFY_MESSAGE\"" }
],
"watch": { "dispatcherSilentMinutes": 15, "archiveDays": 30 }
```

| Sink | Sends |
|---|---|
| `telegram` | `[level] message` to the chat, through the Bot API. Messages are cut to Telegram's limit of 4096 characters |
| `webhook` | A POST of `{ "key", "level", "message", "ticket", "at" }` as JSON, to `url`, or to the URL in the variable `urlEnv` for a URL that is a secret itself, as on Slack or Discord. With `secretEnv`, `X-Kanban-Signature: sha256=<hex HMAC of the body>`. The receiver can drop repeats by `key` |
| `command` | Runs the command through the shell, with `KANBAN_NOTIFY_LEVEL`, `KANBAN_NOTIFY_MESSAGE` and `KANBAN_NOTIFY_TICKET` in its environment. A non-zero exit counts as a failure. After 10 s, it is stopped with everything it started |

Each sink gets the levels it lists. A sink's `name` (default: its type and position, such as `webhook-2`) shows in the outbox, and has to be unique. Errors name the sink, never its URL or token.

**A command sink** gets the server's whole environment, including the other sinks' secrets and `KANBAN_DB_URL`, so only run commands you trust. The message comes from tickets and agents: use it only through the variables, quoted, such as `"$KANBAN_NOTIFY_MESSAGE"`, never pasted into the command.

| Event | Level | When |
|---|---|---|
| Waiting on you | `action` | A move by anyone but the owner, such as an agent's committed by its dispatcher, arrives in a status with `hitl` set |
| Asks you | `action` | An agent blocks its ticket on a reason, not on another ticket |
| Waiting on you | `action` | A ticket filed by anyone but the owner straight into a status with `hitl` set |
| Stale | `warn` | A ticket has had no activity for longer than its status allows. Once, until it changes again |
| Dispatcher silent | `critical` | A dispatcher that called before hasn't for `watch.dispatcherSilentMinutes` (15, at least 2), counted from this server's start at the earliest: while the server was down, nobody could call. Once, until it calls again |
| Dispatcher token expiring | `warn` | A dispatcher's token expires within 3 days. Once |
| Dispatcher token expired | `critical` | A dispatcher's token expired: it can't work, and can't report it. Once |
| Dispatcher events | any | What a dispatcher reports with `POST /dispatch/events`, such as runs that failed or a login that expired. The message starts with the sender's name, such as `[dispatch-dev]`, so it can't pass for the server's own. At most 60 an hour from one sender (429 after that), and a ticket it names has to exist |

The owner gets no notification about their own moves, including one they made on a held ticket that its dispatcher applied later.

**Delivery.** A notification is written to the outbox in the same transaction as the change it is about, so nothing is sent for a change that failed. The server's workers send it, every `KANBAN_WORKER_SECONDS`, to all of its sinks at once, so a slow sink holds up no other:

- **At least once.** The workers claim what they send with a 5-minute lease, so no two processes send it at the same time. A process that stops between sending and recording it sends it again once the lease is over, so a sink can get a notification twice.
- A sink that fails is tried again after 1 minute, then 2, 4 and so on, at most an hour apart, or later if it asked to wait (Telegram's `retry_after`, a webhook's `Retry-After`). Sinks that already got it don't get it again.
- A sink that refuses it for good, with a 4xx other than 408 and 429, isn't tried again. It shows under `failed`.
- After a day, a notification that still hasn't reached every sink is given up, and the server logs it.
- The same key is sent at most once an hour. A dispatcher's event without a `key` is keyed by its sender and message, so repeats of the same message within the hour are dropped.
- Without a sink for its level, a notification is done at once.
- Done notifications are deleted after a week. The ones sent once, until their cause ends (stale tickets, silent dispatchers, expiring tokens), are kept 90 days, so they aren't sent again meanwhile. A cause that lasts longer than that is sent again, as a reminder.

`GET /admin/outbox` (owner) lists the latest notifications, with the sinks each reached or that refused it, the number of attempts and the last error.

**The workers** also archive finished tickets once a day, after `watch.archiveDays` without a change, if it is set, and delete agent tokens a week after they were revoked or expired. Each of their steps runs on its own: one that fails is logged, doesn't stop the others, and is tried again on the next pass. Delivery runs first, and again after the steps that add notifications.

**Several servers** on one postgres all serve the API, but only one runs the workers: the one with the workers lease. It renews the lease before each step and gives it up on a clean stop, so another takes over at its next pass. One that stops without giving it up is replaced once the lease runs out, within 5 minutes. The lease goes by each server's clock, so keep their clocks in sync, such as with NTP: servers more than 5 minutes apart could both run the workers, though each notification is still claimed by one of them at a time.

`Workers.run(now)` does one pass, for tests and tools. `now` sets the time for delivery and the dispatcher checks. Stale tickets and archiving go by the clock.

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
| 429 | Too many of these from this token for now, such as notifications | 1 |
| 503 | No board config applied yet | 4 |

## Data

`KANBAN_DB_URL` picks the store (see [`packages/store`](../store/README.md)):

- **sqlite:** one file, in WAL mode, for one server. Copying the file while the server runs isn't safe.
- **postgres:** for several servers, or more writers than sqlite's single writer handles comfortably. The database user needs to create tables in its schema. No extensions are needed.

**Backups:** `kanban export` and `kanban import` work on either store, and move a server between them (see [Export and import](#export-and-import)). `kanban backup` uploads exports to S3 or Cloudflare R2 on a schedule: see [`packages/backup`](../backup/README.md). `sqlite3 kanban.db ".backup <file>"` and `pg_dump` work too, for one store.

**Runs:** each hold starts a row in `runs`, and its commit or abort ends it, in the same transaction: the ticket, the dispatcher, the agent and model asked for, the status before and after, the times, the outcome, and the tokens and cost the dispatcher read from the agent's result. `run_models` splits them by the model that actually ran. A row without an end whose hold is gone is a run that died with its host. `kanban runs list` and `kanban runs view` read them.

**Who did what:** each log entry has the role of the token that wrote it. An agent's entries, and the dispatcher's hold, commit and abort, have the run's ID, which leads to its row in `runs`. A ticket that lands in a status with `hitl` set, by a move or when it is filed, has that kind on the entry.

`serve` checks the database before it listens: one that can't be reached, or a wrong password, ends the process with exit code 1, so its supervisor can restart it. If the connection is lost later, requests fail until it is back, then work again.

## Export and import

`GET /admin/export` returns the whole server as a tar, and `POST /admin/import` restores one into an empty server. Both are for the owner. `kanban export <dir>` and `kanban import <dir>` call them, and `kanban backup` sends exports to S3 or R2. An export works on either store, so it also moves a server from sqlite to postgres, or back.

**What's in it:**
- every board config that was applied, with its version;
- each prefix's ticket counter, so restored boards don't give a number again;
- the owner's and dispatchers' tokens, with their boards and the sha256 of their secrets, so they keep working after a restore;
- every ticket, archived ones too, with its markdown, attachments and log.

**What isn't:** agent tokens, which only last one run; the notification outbox; the workers lease.

**Consistency:** an export reads one state in a single read-only transaction, while the server goes on working. On sqlite, it reads on a connection of its own, so it holds up no other request.

**The format:** a POSIX tar of plain files, in this order:

| File | |
|---|---|
| `configs.json` | The configs, oldest first |
| `counters.json` | The last ticket number of each prefix |
| `tokens.json` | The tokens, with `secretHash` |
| `tickets/<ID>/ticket.json`, `ticket.md`, `attachments/<name>` | Each ticket, by prefix and number: its fields with a list of its attachments, its markdown, then its attachments |
| `log/<n>.jsonl` | Every log record, in the order it was written, in files of about 8 MB |
| `manifest.json` | Last: the format's version, when and by whom it was exported, the counts, and the size and sha256 of every file before it |

An export without its manifest was cut off. No file in it is over 64 MB, which is why a config's `ticketBytes` and `attachmentBytes` can't be larger. An export streams with at most about 4 MB waiting on a slow reader.

**An import:**
- only goes into an empty server: no ticket, counter or config, and none of the exported tokens. Otherwise it's refused with 409 (code 5);
- runs in one transaction, as the tar arrives: all of it goes in, or nothing does;
- checks every file against the manifest, the order of the files, each ticket's fields and that its board, prefix and status are in the last config, each attachment's sha256, each log record's ticket and board, and that no ticket is past its counter. Anything off is refused with 400 (code 1);
- holds the store's write lock while it reads the upload, so other writes wait for it, and on sqlite every other request does. An upload that sends nothing for 60 seconds is given up and rolled back;
- drops the run of a ticket that was held: no hold, pending move or `takenAt`, so a dispatcher picks it up again. A ticket a person took without a hold stays taken.

**Keep exports private.** They hold every ticket, and the token hashes let anyone who restores one use the same tokens.

## Development

`startTestServer(config)` from `@kanban-agents/server/testing` starts a server on a free port with a fresh database, an owner and a dispatcher token. `spawnTestServer` does the same in its own process, for tests that call the CLI synchronously. With `{ database }`, a postgres URL, either uses that database, which several servers can share.

The tests in `test/postgres` run as the vitest project `postgres`, on the postgres at `KANBAN_TEST_POSTGRES_URL` or one started from the `embedded-postgres` dev dependency.
