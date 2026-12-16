# single-dev

One person, their agents on one dev host, and one host that code is deployed to through the gate.

```
            ┌──────────────┐
            │    kanban    │  kanban-server, as kanban; backups to s3
            └──────▲───────┘
                   │ HTTP, tokens
┌──────────────────┴───────────────────┐       SSH, gate key        ┌──────────────┐
│ dev                                  ├───────────────────────────►│    remote    │
│  human           the owner           │                            │  deploy:  the gate
│  agent-dispatch  kanban-dispatch     │                            │  web-app: runs approved scripts
│  agent-runner    the agents and hooks│                            └──────┬───────┘
└──────────────────┬───────────────────┘                                   │ fetch
                   │ push (agent-dispatch), fetch (agent-runner)           │
            ┌──────▼───────┐◄────────────────────────────────────────────────┘
            │     git      │  git@git:web-app.git
            └──────────────┘
```

## Hosts and users

| Host | User | Holds | Can't |
|---|---|---|---|
| kanban | `kanban` (service) | The database, `/var/lib/kanban/data` (700). An owner token named `backup`, and the bucket's credentials, for the backups | Log in |
| dev | `human` | The owner's token, `~/.config/kanban/client.json` (600) | |
| dev | `agent-dispatch` | A dispatcher token limited to `WEB`. The checkout, `/srv/web-app`. Its config and `after` check in `~/.config/kanban-dispatch/web-app/`. A key that pushes to origin | |
| dev | `agent-runner` | Each run's agent token, in its environment. The gate's key. A key that only fetches from origin | Read either token above, change the dispatcher's config, push, or get a shell on remote |
| remote | `deploy` | The gate's state, `/var/lib/kanban-gate` (700). A key that only fetches from origin | Do anything over SSH but run the gate |
| remote | `web-app` | The site, `/srv/web-app` | Touch the gate's state or config |
| git | `git` | `web-app.git` | |

The checkout and the dispatcher's state (`/var/lib/kanban-dispatch/web-app`) belong to the group `agents`, which
`agent-dispatch` and `agent-runner` share, with the setgid bit, and sudo runs agents with umask 002: both users write
what the other made.

## How it works

The board (`../shared/kanban.config.json`) has one workflow: `build`, then `deploy`, then `done`. The prompts are in the
product repo (`../shared/product/workflows/`), which agents may change. The `after` hook isn't: it lives with the
dispatcher's config.

1. The owner files a ticket in `build`.
2. A tick: the dispatcher holds it and starts `builder` as `agent-runner`, in a worktree. The builder adds a page for
   the ticket to the site, and moves the ticket to `deploy`. The `after` hook refuses a run that changed `scripts/`.
   The dispatcher commits, merges into `main` and pushes.
3. A tick: `deployer` asks the gate for `scripts/deploy.sh` on `main` (`kanban-gate remote request --repo`), and blocks
   the ticket on the owner with the request's ID. The gate sends the owner the code. The server tells the owner the
   ticket waits on them.
4. The owner comments the code on the ticket, and unblocks it.
5. A tick: `deployer` finds the code and runs it (`kanban-gate remote run`). The gate checks the script is the one
   approved, runs it once as `web-app`, and the ticket moves to `done`.
6. Backups: the server is exported to a folder and to the bucket, and each is restored into a fresh server.

`test.sh` runs these with a tick at a time. On a real host, cron runs the ticks as `agent-dispatch`:

```cron
* * * * * cd ~/.config/kanban-dispatch/web-app && umask 002 && flock -n /tmp/kanban-dispatch-web-app.lock kanban-dispatch tick >> /var/lib/kanban-dispatch/web-app/tick.log 2>&1
```

and the backups as `kanban` on the kanban host:

```cron
5 * * * *   kanban backup export --prefix hourly
15 3 * * *  kanban backup export --prefix daily
```

## Setting it up by hand

In this order, which `test.sh` follows:

1. **Each host:** what its `../shared/hosts/<name>/setup.sh` does: users, folders and their modes, sudoers, keys, config files.
2. **SSH:** the public keys into `authorized_keys`, each with what it may do:
   - on git: `agent-dispatch`'s as is; `agent-runner`'s and remote's `deploy` key with
     `command="git-read-only",restrict`, a script in `/srv/git/git-shell-commands/`, the only place `git-shell` runs
     forced commands from;
   - on remote, for `deploy`: the gate's key with `command="node /usr/local/lib/kanban-gate/gate.mjs host",restrict`;
   - each user's `known_hosts`, for the hosts it connects to.
3. **The checkout:** as `agent-dispatch`, `umask 002 && git clone -c core.sharedRepository=group git@git:web-app.git /srv/web-app`.
4. **Tokens:**
   - the first owner token, on the kanban host as `kanban`: `kanban-server token create human --role human`, into `human`'s `client.json`;
   - as `human`: `kanban config apply kanban.config.json`, then `kanban token create dispatch-dev --role dispatcher --boards WEB` into `agent-dispatch`'s `client.json`, and `kanban token create backup --role human` into `kanban`'s.
5. **Cron:** the lines above.
