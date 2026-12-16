# team

Two people on one product and one board, each with their own dev host where their agents run, and one host that code
is deployed to through the gate. Each dev host is set up as [single-dev](../single-dev/README.md)'s is; this README
covers what changes with a second person.

```
                   ┌──────────────┐
                   │    kanban    │  kanban-server, as kanban; backups to s3
                   └───▲──────▲───┘
          HTTP, tokens │      │ HTTP, tokens
       ┌───────────────┴──┐ ┌─┴────────────────┐
       │ dev-alice        │ │ dev-bob          │
       │  alice           │ │  bob             │
       │  agent-dispatch  │ │  agent-dispatch  │
       │  agent-runner    │ │  agent-runner    │
       └──┬───────────┬───┘ └──┬───────────┬───┘
   push,  │  gate key │        │ gate key  │  push,
   fetch  │           └───┐ ┌──┘           │  fetch
          │               ▼ ▼              │
          │          ┌──────────┐          │
          │          │  remote  │          │
          │          └────┬─────┘          │
          │               │ fetch          │
          │          ┌────▼─────┐          │
          └─────────►│   git    │◄─────────┘
                     └──────────┘
```

## Hosts and users

As in single-dev, with each dev host holding only its own person's secrets:

| Host | User | Holds |
|---|---|---|
| dev-alice | `alice` | alice's owner token |
| dev-alice | `agent-dispatch` | The dispatcher token `dispatch-alice`, limited to `WEB`. Its own checkout and push key |
| dev-alice | `agent-runner` | dev-alice's gate key, and a key that only fetches |
| dev-bob | `bob`, `agent-dispatch`, `agent-runner` | The same for bob: bob's owner token, `dispatch-bob`, dev-bob's keys |

Neither person has an account on the other's dev host. Each dev host's keys are added on git and remote on their own,
so one can be removed without touching the other.

## How it works

- **One board, two dispatchers.** Both dispatchers pop from `WEB`. The server gives each ticket to one of them, so
  which host builds a ticket depends on whose tick asks first. `maxTaken` (2) counts the tickets taken on the board by
  both together: it is the team's limit, not each host's.
- **One origin.** Each dispatcher merges into its own checkout's `main` and pushes. When the other pushed first, the
  push is refused, and the dispatcher fetches, merges again on top and retries. Runs that change the same lines still
  conflict, and become a conflict ticket on the board.
- **Either owner approves.** The gate's codes go to its sink, which both people should get: a Telegram group, or a
  sink each. A code works from either dev host, since it is the request's, not the host's.
- **Onboarding.** The first owner token is made on the kanban host. Every other comes from an owner through the
  server: alice makes bob's, and each person makes the dispatcher token for their own host. Revoking bob, or
  `dispatch-bob`, leaves alice's untouched.

`test.sh` files a ticket as each person, then ticks both dev hosts at the same time, three times: both build, both ask
the gate, each person approves their own ticket, both deploy. Then the backups, as in single-dev.

## Setting it up by hand

As single-dev, once per dev host, with:

- `HUMAN` set to the person, for `../shared/hosts/dev/setup.sh`;
- on git and remote, each dev host's keys;
- **tokens:** `kanban-server token create alice --role human` on the kanban host for the first owner. Then, as alice,
  `kanban token create bob --role human`, given to bob privately, and `kanban token create dispatch-alice --role
  dispatcher --boards WEB`; as bob, `kanban token create dispatch-bob --role dispatcher --boards WEB`;
- cron on each dev host, as single-dev's.
