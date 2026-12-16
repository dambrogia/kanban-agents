#!/bin/bash
# A dev host: where a person's agents run. Three users:
# - $HUMAN (human unless the example names the person): an owner, with their own token. Nobody else can read it.
# - agent-dispatch: runs kanban-dispatch from cron, with a dispatcher token for the WEB board. Owns the checkout and
#   the dispatcher's config. Pushes merges to origin.
# - agent-runner: what the agents, and the setup, after and afterMerge hooks, run as, through sudo. It gets each
#   run's agent token, and can read neither of the others. It holds the gate's key, and may only fetch from origin.
# agent-dispatch and agent-runner share the agents group, for the checkout and the worktrees.
set -euo pipefail
HUMAN=${HUMAN:-human}

groupadd agents
useradd --create-home --shell /bin/bash "$HUMAN"
useradd --create-home --shell /bin/bash --groups agents agent-dispatch
useradd --create-home --shell /bin/bash --groups agents agent-runner
chmod 700 "/home/$HUMAN" /home/agent-runner
# agent-runner runs the after hook's script from the dispatcher's config folder, so it may pass through, not list
chmod 711 /home/agent-dispatch

# agent-dispatch runs the agent and its hooks as agent-runner, with only the run's variables, and files they make
# stay writable by the group
cat > /etc/sudoers.d/kanban-dispatch <<'EOF'
Defaults:agent-dispatch env_keep += "KANBAN_* ANTHROPIC_* CLAUDE_* LANG LC_* TERM TMPDIR TZ"
Defaults:agent-dispatch umask=0002
agent-dispatch ALL=(agent-runner) NOPASSWD: /usr/local/bin/claude, /bin/sh
EOF
chmod 440 /etc/sudoers.d/kanban-dispatch

# the checkout and the dispatcher's state, shared with the group, setgid so new files keep it
install -d -o agent-dispatch -g agents -m 2775 /srv/web-app
install -d -o agent-dispatch -g agents -m 2770 /var/lib/kanban-dispatch /var/lib/kanban-dispatch/web-app

# the dispatcher's own folder, outside the repo: only agent-dispatch can change what it runs
as_dispatch() { runuser -u agent-dispatch -- "$@"; }
as_runner() { runuser -u agent-runner -- "$@"; }
as_dispatch install -d -m 755 /home/agent-dispatch/.config /home/agent-dispatch/.config/kanban-dispatch /home/agent-dispatch/.config/kanban-dispatch/web-app
# the server's URL: the kanban host, unless the example says otherwise, such as 127.0.0.1 when it is on this host
jq --arg url "${SERVER_URL:-http://kanban:7420}" '.url = $url' /example/hosts/dev/kanban-dispatch.json \
    | as_dispatch tee /home/agent-dispatch/.config/kanban-dispatch/web-app/kanban-dispatch.json > /dev/null
as_dispatch install -m 755 /example/hosts/dev/check-run /home/agent-dispatch/.config/kanban-dispatch/web-app/check-run

# keys: agent-dispatch pushes to origin; agent-runner fetches, and logs in to the gate
as_dispatch install -d -m 700 /home/agent-dispatch/.ssh
as_dispatch ssh-keygen -q -t ed25519 -N '' -C agent-dispatch@dev -f /home/agent-dispatch/.ssh/id_ed25519
as_runner install -d -m 700 /home/agent-runner/.ssh
as_runner ssh-keygen -q -t ed25519 -N '' -C agent-runner@dev -f /home/agent-runner/.ssh/id_ed25519
as_runner ssh-keygen -q -t ed25519 -N '' -C kanban-gate@dev -f /home/agent-runner/.ssh/kanban-gate
as_runner install -d -m 700 /home/agent-runner/.config /home/agent-runner/.config/kanban-gate
echo '{ "remote": "deploy@remote" }' | as_runner tee /home/agent-runner/.config/kanban-gate/hosts.json > /dev/null

as_dispatch git config --global user.name agent-dispatch
as_dispatch git config --global user.email agent-dispatch@dev.example.invalid
# agent-runner works in a checkout and worktrees that agent-dispatch owns
as_runner git config --global --add safe.directory '*'

# a host that is more than a dev host runs its other setup next, which says when it's done. Otherwise it stays up
[ $# -gt 0 ] && exec "$@"
touch /run/setup-done
exec sleep infinity
