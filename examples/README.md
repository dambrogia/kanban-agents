# Examples

Reference setups of kanban-agents, each a set of containers that `test.sh` sets up from nothing and runs a ticket
through, end to end. They are one opinion of how to set it up, not the only one: the packages' READMEs say what is
required, and these show a way to put it together. Each host's `shared/hosts/<name>/setup.sh` is what you would do on a real
one, and `test.sh` does the rest in the order a person would: keys, the checkouts, tokens, then the work.

| Example | Hosts |
|---|---|
| [single-dev](single-dev/README.md) | A kanban server, one dev host where agents run, one host deployed to through the gate |
| [team](team/README.md) | The same, with two people on one board, each with their own dev host |
| [all-in-one](all-in-one/README.md) | One host with the kanban server and the agents, one host deployed to through the gate |

Every example also has git (the product's origin) and s3 (SeaweedFS, the backups' bucket).

What the examples share is in `shared/`, which every host mounts as `/example`: the hosts' setup scripts, the product
(`product/`, a static site with its workflow's prompts), the board's config, the mock agents, and the steps the
`test.sh` scripts share (`lib.sh`). An example's own folder has its hosts (`compose.yaml`), its `test.sh` and its README.

## Running one

Needs Docker with Compose. From the example's folder:

```sh
./test.sh          # builds the image, starts the hosts, runs every step, then removes the containers and volumes
./test.sh --keep   # the same, but leaves them up afterwards, to look at
```

Any later run starts again from nothing. To look around while it's up, `docker compose exec -u <user> <host> bash`.

## What is stood in for

- **claude:** `bin/claude` takes claude's place in the image, so nothing needs a login. The dispatcher runs it as it
  would claude, and it runs `shared/mock-agents/<agent>.sh` in the worktree, which does what that agent's prompt
  asks.
- **Telegram:** the kanban server's and the gate's notifications go to a `command` sink that appends them to a log,
  where `test.sh` reads them, the gate's codes among them.
- **GitHub and S3:** a git host over SSH, and SeaweedFS, an S3-compatible store.

Everything else is the real thing: the server, the CLI, the dispatcher, sudo between users, SSH, and the gate.

## The image

`Dockerfile` builds one image for every host, from this repository: the packages are built as they are in the
checkout, so the examples test the code beside them, not a release. Its context is the repository's root, and
`Dockerfile.dockerignore` lets in only `package*.json`, `tsconfig.base.json`, `packages/` and `examples/bin/`.
