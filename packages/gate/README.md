# kanban-gate

Runs scripts on remote hosts, such as stage and prod, only after the owner approves each one with a code. It is one bundle, `dist/gate.mjs`, made by `npm run build` (or `npm run bundle` alone). On dev it is the client that agents and the owner run. On each host it is the SSH forced command of the gate key.

## The flow with kanban

1. The agent asks for a run. It gets back the request's ID, such as `CM3`:

   ```sh
   kanban-gate stage request --ticket OPS-4 --repo scripts/deploy.sh
   ```

2. The agent blocks its ticket on the owner: `--reason "Owner: approve CM3 on stage"`.
3. The host sends the owner the request with its code, such as `CM3-M9SK`, through the host's own sinks.
4. To approve, the owner comments the code on the ticket and unblocks it.
5. The next run reads the code from the ticket and runs `kanban-gate stage run CM3-M9SK`. The script runs once, there and then over SSH. Its output and exit code come back to the agent, and the result goes to the owner.

The code is safe in the ticket and in an agent's hands:
- it runs one request, once;
- it expires;
- it only fits that exact request: the script, or the commit and path, as the deploy user or as root, on that host.

Not approving is doing nothing: the request expires, or the owner cancels it.

## Codes

`CM3-M9SK`, from 32 characters: digits and letters, without I, L, O and U.

- **`CM3`** names the request, and isn't secret. It is the first 3 characters of the base32 sha256 of the host, the mode and the content. If another pending or running request has those, the next 3 are used, and so on. Asking again for the same request while it is pending gives the same ID, and sends no new code.
- **`M9SK`** is 4 random characters. It is the only secret, and the host keeps only its hash.
- **Typing a code:** case doesn't matter, and spaces and the dash are optional. O is read as 0, and I and L as 1.

## Limits

- **Scripts sent inline** (`-c` or `-`) are at most 3000 bytes. Scripts sent inline or from the repository may only have printable ASCII, tabs and newlines, so the message shows them as they are.
- **Repository scripts** must be at a commit on `main`. The whole repository is unpacked at that commit, so the files next to the script are there. The message shows the first 40 lines, links to the script, and links to what changed since its last run on that host.
- **Expiry:** a request that isn't run within `expiryHours` (48 by default) expires.
- **Wrong codes:**
  - 3 wrong codes for one request kill it.
  - 10 wrong codes on a host within a day lock the gate. Nothing runs until it is reset: `reset` sends an `RST-…` code, at most once an hour, valid for an hour. `reset <code>` uses it, and 3 wrong ones void it.
- **One run at a time on a host.** A run waits up to 15 minutes for the one before it.
- **Records:** finished, expired, cancelled and dead requests are kept 30 days.

## On dev

```sh
kanban-gate <host> request [--root] [--ticket T] -c '<command>'   # a command or two
kanban-gate <host> request [--root] [--ticket T] -                # a short script on stdin
kanban-gate <host> request [--root] [--ticket T] --repo <path>    # a script committed on main
kanban-gate <host> run <code>
kanban-gate <host> status <id>
kanban-gate <host> cancel <id>
kanban-gate <host> reset [code]
```

`--repo` fetches `origin/main` in the current repository, and refuses a path that isn't there. Scripts run as the deploy user, or as root with `--root`.

| Variable | |
|---|---|
| `KANBAN_GATE_HOSTS` | A JSON file of hosts and their SSH targets: `{ "stage": "deploy@stage.example.com" }`. Default `~/.config/kanban-gate/hosts.json` |
| `KANBAN_GATE_KEY` | The gate's SSH key. Default `~/.ssh/kanban-gate` |
| `KANBAN_TICKET` | The ticket, when `--ticket` isn't given. The dispatcher sets it for each run |

The user that agents run as must be able to read the key and the hosts file.

**Exit codes:** 2 means the host refused, such as for a wrong code. 1 means a usage error, or SSH failed. Otherwise, `run` exits with the script's own code.

## On a host

| Command (`SSH_ORIGINAL_COMMAND`) | Does |
|---|---|
| `request <user\|root> [TICKET]` | Reads a script on stdin, sends the owner its code, and prints the ID |
| `request-repo <user\|root> <commit> <path> [TICKET]` | Checks the commit is on `main` and has the script, sends the owner its code, and prints the ID |
| `run <code>` | Runs the approved request, once, passing its output and exit code back |
| `status <id>` | The request as JSON: its state, ticket, times and exit code |
| `cancel <id>` | Cancels a pending request |
| `reset [code]` | While the gate is locked: sends a reset code, or uses one |

The states are `pending`, `running`, `finished`, `expired`, `cancelled` and `dead`.

### Install

1. Install Node 22 or later, and `gate.mjs` at `/usr/local/lib/kanban-gate/gate.mjs`, owned by root.
2. For the deploy user, add the gate key to `~/.ssh/authorized_keys` as a forced command:

   ```
   command="node /usr/local/lib/kanban-gate/gate.mjs host",restrict ssh-ed25519 AAAA… kanban-gate
   ```

3. Write `/etc/kanban-gate/config.json`, owned by `root:deploy` with mode `0640`:

   ```json
   {
       "host": "stage",
       "notify": [
           { "type": "telegram", "levels": ["action", "info", "warn", "error", "critical"], "botTokenEnv": "TELEGRAM_BOT_TOKEN", "chatIdEnv": "TELEGRAM_CHAT_ID" }
       ],
       "env": { "TELEGRAM_BOT_TOKEN": "…", "TELEGRAM_CHAT_ID": "…" },
       "repo": { "url": "git@github.com:owner/product.git", "web": "https://github.com/owner/product", "key": "/home/deploy/.ssh/product-read" },
       "expiryHours": 48
   }
   ```

4. Create `/var/lib/kanban-gate`, owned by the deploy user. It holds one JSON file per request, `gate.json` with wrong codes and the lockout, and a mirror of the repository.

The config file:
- **`notify`** takes the same sinks as the board config. See [`packages/server`](../server/README.md#notifications).
- **Which levels go where:**
  - codes and reset codes go at `action`, and at least one sink must take it;
  - results go at `info`, or at `error` for a non-zero exit;
  - a dead request or an unlocked gate at `warn`;
  - a lockout at `critical`.
- **The sinks' secrets** go in `env`, because an SSH session has no environment of its own. That is why the file is readable only by root and deploy.
- **`repo`** is needed only for `request-repo`. `key` is an SSH key the deploy user can read, and can be left out when none is needed.

`KANBAN_GATE_CONFIG` and `KANBAN_GATE_STATE` override the config and state paths.

**Root mode** runs `sudo -n bash <script>`, so it needs a sudoers rule that lets the deploy user do that without a password. That rule makes every approved `--root` request a root shell, so read those messages with care.

A request whose code can't reach any sink is dropped and refused, so nothing waits on a code nobody has.
