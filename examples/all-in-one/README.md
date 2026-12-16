# all-in-one

One person, and one host with both the kanban server and their agents, deploying to one host through the gate. The
smallest setup with every safeguard: a single machine, such as a VPS, with the Unix users keeping the server, the
owner and the agents apart. It is [single-dev](../single-dev/README.md) with its kanban host folded into the dev host;
this README covers what changes.

```
┌─────────────────────────────────────────────┐       SSH, gate key        ┌──────────────┐
│ dev                                         ├───────────────────────────►│    remote    │
│  kanban          kanban-server, 127.0.0.1   │                            └──────┬───────┘
│  human           the owner                  │                                   │ fetch
│  agent-dispatch  kanban-dispatch            │                            ┌──────▼───────┐
│  agent-runner    the agents and hooks       ├───────────────────────────►│     git      │
└─────────────────────┬───────────────────────┘   push, fetch              └──────────────┘
                      │ backups
               ┌──────▼───────┐
               │      s3      │
               └──────────────┘
```

## What changes

- **The server listens on `127.0.0.1` only.** Nothing off the host uses it. The dispatcher, the CLI and the backups
  reach it at `http://127.0.0.1:7420`.
- **The server's files are the `kanban` user's alone:** the database (`/var/lib/kanban`, 700), the backups' token and
  the bucket's credentials. Everyone else on the host, the owner included, goes through the server with a token. An
  agent that could read the database could make itself any token, so this is the line that matters most here.
- **`kanban-server token create`** works only as `kanban`, since it opens the database: run the first owner token with
  `sudo -u kanban`.

The users, sudoers, folders and keys are otherwise single-dev's, and `test.sh` runs the same ticket through. It also
checks that neither `agent-runner` nor `human` can read the database or make a token with `kanban-server`, and that
`agent-runner` can't read the backups' secrets.

## Setting it up by hand

As single-dev, on one host: what `../shared/hosts/dev/setup.sh` does, then what `../shared/hosts/kanban/setup.sh`
does, with `KANBAN_LISTEN=127.0.0.1:7420` in `/etc/kanban/server.env` and `"url": "http://127.0.0.1:7420"` in the
dispatcher's config. The server then runs as `kanban`, under systemd or similar, and the backups from `kanban`'s cron.
