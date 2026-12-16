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
- it only fits that exact request: the script's bytes, or the commit and path, as its user or as root, for that ticket, on that host.

The request records the sha256 of the script's bytes, as the owner was shown them. Before the run, the host checks that the file it is about to run is a plain file with exactly those bytes, and refuses otherwise.

Not approving is doing nothing: the request expires, or the owner cancels it.

## Codes

`CM3-M9SK`, from 32 characters: digits and letters, without I, L, O and U.

- **`CM3`** names the request, and isn't secret. It is the first 3 characters of the base32 sha256 of the host, the mode, the ticket and the content. If a request on file already has those, the next 3 are used, and so on: an ID isn't reused while its record is kept. Asking again for the same request while it is pending gives the same ID, and sends no new code.
- **`M9SK`** is 4 random characters. It is the only secret, and the host keeps only its hash.
- **Who can use it:** anyone with the gate's key who has the code. Once the owner posts it on a ticket, any agent could run it, but only the script it was approved for, whose fingerprint is checked when it runs, and only once.
- **Typing a code:** case doesn't matter, and spaces and the dash are optional. O is read as 0, and I and L as 1.

## Limits

- **Scripts sent inline** (`-c` or `-`) are a command or two, shown whole in the message: at most 5 lines of 200 printable ASCII characters, with no empty lines and no more than 8 spaces in a row, so nothing can hide below or beside what shows. Anything longer goes in the repository.
- **Repository scripts** must be a plain file (not a link) at a commit on `main`, which `request-repo` always fetches first. The message links to them rather than pasting them: the script's page on the repository's site, and what changed since its last run on that host (or that it is the first run, or the same commit), with its line count and the start of its sha256. The whole repository is unpacked at that commit, so the files next to the script are there, ignoring the repository's own export attributes, so the files are as committed.
- **Expiry:** a request that isn't run within `expiryHours` (48 by default) expires.
- **Wrong codes,** by default, set in `limits`:
  - 10 wrong codes for one request kill it.
  - 30 wrong codes on a host within a day lock the gate. Nothing runs until it is reset: `reset` sends an `RST-…` code, at most once an hour, valid for an hour. `reset <code>` uses it, and as many wrong ones as kill a request void it.
- **Requests,** by default, set in `limits`: at most 5 wait for the owner at once, and at most 10 new codes are sent an hour on a host. Beyond that, a request is refused without sending anything.
- **One run at a time on a host.** A run waits up to 15 minutes for the one before it.
- **A dropped SSH connection doesn't stop a run.** It finishes, and its exit code and last 20 lines are recorded, shown by `status`, and sent to the owner. A run whose process died is marked finished, with an error.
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

`--repo` fetches `origin/main` in the current repository, and refuses a path that isn't there. Scripts run as the user the gate's key logs in as on the host (or its `runAs` user), or as root with `--root`.

| Variable | |
|---|---|
| `KANBAN_GATE_HOSTS` | A JSON file of hosts and their SSH targets: `{ "stage": "deploy@stage.example.com" }`. Default `~/.config/kanban-gate/hosts.json` |
| `KANBAN_GATE_KEY` | The gate's SSH key. Default `~/.ssh/kanban-gate` |
| `KANBAN_TICKET` | The ticket, when `--ticket` isn't given. The dispatcher sets it for each run |

The user that agents run as must be able to read the key and the hosts file.

**Exit codes:**
- 125: the host refused, such as for a wrong code, or a script that isn't the one approved.
- 255: SSH failed.
- 1: a usage error on dev, or the request couldn't be put together there: the hosts file, or fetching `main`.
- Otherwise, `run` exits with the script's own code. A script killed by a signal gives 128 plus the signal's number, as a shell does.

## On a host

| Command (`SSH_ORIGINAL_COMMAND`) | Does |
|---|---|
| `request <user\|root> [TICKET]` | Reads a script on stdin, sends the owner its code, and prints the ID |
| `request-repo <user\|root> <commit> <path> [TICKET]` | Checks the commit is on `main` and has the script, sends the owner its code, and prints the ID |
| `run <code>` | Runs the approved request, once, passing its output and exit code back |
| `status <id>` | The request as JSON: its state, ticket, times, exit code, error and the last 20 lines of output |
| `cancel <id>` | Cancels a pending request |
| `reset [code]` | While the gate is locked: sends a reset code, or uses one |

The states are `pending`, `running`, `finished`, `expired`, `cancelled` and `dead`.

### What a host needs

How a host is set up is up to whoever runs it. The gate needs:

- Node 22 or later, and `gate.mjs`, such as at `/usr/local/lib/kanban-gate/gate.mjs`.
- The gate key in the `authorized_keys` of the user it logs in as, as a forced command:

  ```
  command="node /usr/local/lib/kanban-gate/gate.mjs host",restrict ssh-ed25519 AAAA… kanban-gate
  ```

- A config file, `/etc/kanban-gate/config.json` unless `KANBAN_GATE_CONFIG` says otherwise, that this user can read:

  ```json
  {
      "host": "stage",
      "notify": [
          { "type": "telegram", "levels": ["action", "info", "warn", "error", "critical"], "botTokenEnv": "TELEGRAM_BOT_TOKEN", "chatIdEnv": "TELEGRAM_CHAT_ID" }
      ],
      "env": { "TELEGRAM_BOT_TOKEN": "…", "TELEGRAM_CHAT_ID": "…" },
      "repo": { "url": "git@github.com:owner/product.git", "web": "https://github.com/owner/product", "key": "/home/deploy/.ssh/product-read" },
      "expiryHours": 48,
      "limits": { "wrongPerRequest": 10, "wrongPerDay": 30, "maxPending": 5, "codesPerHour": 10 }
  }
  ```

- A state folder this user can write, `/var/lib/kanban-gate` unless `KANBAN_GATE_STATE` says otherwise. It holds one JSON file per request, `gate.json` with wrong codes, the lockout and the codes sent, and a mirror of the repository.
- For `--root` requests, `sudo -n bash` without a password.

The config file:
- **`notify`** takes the same sinks as the board config. See [`packages/server`](../server/README.md#notifications).
- **Which levels go where:**
  - codes and reset codes go at `action`, and at least one sink must take it;
  - results go at `info`, or at `error` for a non-zero exit;
  - a dead request or an unlocked gate at `warn`;
  - a lockout at `critical`.
- **The sinks' secrets** go in `env`, because an SSH session has no environment of its own.
- **`repo`** is needed only for `request-repo`. `key` is an SSH key the user can read, and can be left out when none is needed.
- **`limits`**, optional, each with the default shown. Raise them for a host that many agents or projects use. Each wrong code is a guess at the 4-character secret, so `wrongPerRequest` is at most 100 and `wrongPerDay` at most 1,000.
- **`runAs`**, optional, is another user that scripts without `--root` run as, through `sudo -n -u <user>`. Left out, they run as the user the key logs in as, without sudo.

**What an approval grants.** An approved `--root` request runs as root, and can do anything. Any other approved request can do whatever its user can. If that is the user that owns the gate's config and state, as it is without `runAs`, an approved script could also change the gate, such as its pending requests. Read each message, and the script it links to, with that in mind.

**Runs** happen from a temporary folder. A script that needs scratch space should use `mktemp` or paths of its own.

A request whose code can't reach any sink is dropped and refused, so nothing waits on a code nobody has.
