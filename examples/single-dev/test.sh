#!/usr/bin/env bash
# Sets single-dev up from nothing, as a person would by hand, then runs a ticket through it: an agent builds it, the
# owner approves its deploy with the gate's code, it is deployed to remote, and the server is backed up to an S3 bucket and
# restored into fresh servers. Stops at the first step that fails, and leaves the containers up to look at.
#
#   ./test.sh          run it
#   ./test.sh --down   remove the containers and volumes afterwards, even on success
set -euo pipefail
cd "$(dirname "$0")"

export COMPOSE_PROJECT_NAME=kanban-single-dev
down=false
[ "${1:-}" = "--down" ] && down=true

dc() { docker compose "$@"; }
# a command, as a user, on a host
on() { local host=$1 user=$2; shift 2; dc exec -T -u "$user" "$host" "$@"; }
# a shell line, as a user, on a host, from their home
sh_on() { local host=$1 user=$2; shift 2; dc exec -T -u "$user" -w "$(home "$user")" "$host" bash -c "$*"; }
home() { case "$1" in root) echo /root ;; kanban) echo /var/lib/kanban ;; git) echo /srv/git ;; *) echo "/home/$1" ;; esac; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
pass() { printf '   ok: %s\n' "$*"; }
fail() { printf '\033[31m   FAILED: %s\033[0m\n' "$*" >&2; exit 1; }
# expect <what> <expected> <actual>
expect() { [ "$2" = "$3" ] && pass "$1" || fail "$1: expected [$2], got [$3]"; }
# refuses <what> <command...>: the command must fail
refuses() { local what=$1; shift; if "$@" > /dev/null 2>&1; then fail "$what was allowed"; else pass "$what is refused"; fi; }
# waits up to 30 s for a shell line to succeed
until_ok() { local what=$1 line=$2 host=$3 user=$4; for _ in $(seq 60); do sh_on "$host" "$user" "$line" > /dev/null 2>&1 && { pass "$what"; return; }; sleep 0.5; done; fail "$what"; }

# on a failure: what the server, the dispatcher and the last run said, where a person would look
diagnose() {
    printf '\n\033[1m== What happened\033[0m\n' >&2
    echo "-- WEB-1's log on the server:" >&2
    sh_on dev human 'kanban ticket view WEB-1 2> /dev/null | jq -c ".log[-6:][] | del(.id)"' >&2 || true
    echo "-- the dispatcher's supervisor.log, with the hooks' output:" >&2
    on dev root sh -c 'tail -n 40 /var/lib/kanban-dispatch/web-app/logs/supervisor.log 2> /dev/null' >&2 || true
    echo "-- the last run's log, what the agent printed:" >&2
    on dev root sh -c 'f=$(ls -t /var/lib/kanban-dispatch/web-app/logs/*/*.json 2> /dev/null | head -n 1) && [ -n "$f" ] && echo "$f" && tail -n 40 "$f"' >&2 || true
}

finish() {
    local code=$?
    [ "$code" -ne 0 ] && diagnose
    if $down; then
        dc --profile setup down -v --remove-orphans
    elif [ "$code" -ne 0 ]; then
        echo "The containers are still up, to look at: docker compose -p $COMPOSE_PROJECT_NAME logs" >&2
    fi
}
trap finish EXIT

human() { sh_on dev human "$*"; }
dispatcher_tick() { sh_on dev agent-dispatch 'cd ~/.config/kanban-dispatch/web-app && umask 002 && kanban-dispatch tick --wait'; }
ticket() { human "kanban ticket view $1" | jq -r "$2"; }

step "Start from nothing"
dc --profile setup down -v --remove-orphans > /dev/null 2>&1 || true
dc up -d --build --wait kanban dev remote git s3
dc run --rm s3-setup > /dev/null

step "SSH: who may log in where"
# agent-dispatch pushes; agent-runner and the gate's host only fetch
authorize() { printf '%s\n' "$3" | on "$1" root sh -c "cat >> '$2'"; }
pub() { on "$1" root cat "$2"; }
authorize git /srv/git/.ssh/authorized_keys "$(pub dev /home/agent-dispatch/.ssh/id_ed25519.pub)"
authorize git /srv/git/.ssh/authorized_keys "command=\"git-read-only\",restrict $(pub dev /home/agent-runner/.ssh/id_ed25519.pub)"
authorize git /srv/git/.ssh/authorized_keys "command=\"git-read-only\",restrict $(pub remote /home/deploy/.ssh/product-read.pub)"
# the gate's key logs in as deploy, and can only run the gate
authorize remote /home/deploy/.ssh/authorized_keys "command=\"node /usr/local/lib/kanban-gate/gate.mjs host\",restrict $(pub dev /home/agent-runner/.ssh/kanban-gate.pub)"
# each user trusts the hosts it connects to
for user in agent-dispatch agent-runner; do sh_on dev "$user" 'ssh-keyscan git remote 2> /dev/null >> ~/.ssh/known_hosts'; done
sh_on remote deploy 'ssh-keyscan git 2> /dev/null >> ~/.ssh/known_hosts'
pass "keys in place"
# the read-only keys fetch: a refused push below is then the key's limit, not a broken key
expect "agent-runner fetches from origin" 1 "$(sh_on dev agent-runner 'git ls-remote git@git:web-app.git main | wc -l')"
expect "the gate's host fetches from origin" 1 "$(sh_on remote deploy 'GIT_SSH_COMMAND="ssh -i ~/.ssh/product-read -o IdentitiesOnly=yes" git ls-remote git@git:web-app.git main | wc -l')"

step "The checkout, shared with agent-runner"
sh_on dev agent-dispatch 'umask 002 && git clone -q -c core.sharedRepository=group git@git:web-app.git /srv/web-app'
expect "the checkout is on main" main "$(sh_on dev agent-dispatch 'git -C /srv/web-app branch --show-current')"

step "Tokens: the owner's, the dispatcher's and the backups'"
owner=$(on kanban kanban sh -c 'set -a && . /etc/kanban/server.env && kanban-server token create human --role human' | jq -r .token)
client() { printf '{ "url": "%s", "token": "%s" }\n' "$3" "$4" | on "$1" "$2" sh -c 'umask 077 && mkdir -p ~/.config/kanban && cat > ~/.config/kanban/client.json'; }
client dev human http://kanban:7420 "$owner"
human 'kanban config apply /example/kanban.config.json' > /dev/null
expect "the owner sees the board" WEB "$(human 'kanban board list' | jq -r '.[0].prefix')"
client dev agent-dispatch http://kanban:7420 "$(human 'kanban token create dispatch-dev --role dispatcher --boards WEB' | jq -r .token)"
client kanban kanban http://127.0.0.1:7420 "$(human 'kanban token create backup --role human' | jq -r .token)"
expect "the dispatcher's token is its own" dispatch-dev "$(sh_on dev agent-dispatch 'kanban whoami' | jq -r .name)"

step "What agent-runner can't do"
refuses "reading the owner's token" on dev agent-runner cat /home/human/.config/kanban/client.json
refuses "reading the dispatcher's token" on dev agent-runner cat /home/agent-dispatch/.config/kanban/client.json
refuses "changing the dispatcher's config" on dev agent-runner sh -c 'echo > /home/agent-dispatch/.config/kanban-dispatch/web-app/kanban-dispatch.json'
refuses "pushing to origin" on dev agent-runner ssh -o BatchMode=yes git@git "git-receive-pack 'web-app.git'"
refuses "a shell on remote with the gate's key" on dev agent-runner ssh -o BatchMode=yes -i /home/agent-runner/.ssh/kanban-gate deploy@remote id

step "The owner files a ticket"
human 'printf "Greet visitors on the home page.\n" | kanban ticket new WEB --title "Say hello" --priority 1 --status build --file -' > /dev/null
expect "WEB-1 waits in build" build "$(ticket WEB-1 .status)"

step "Tick: the builder builds it, and the dispatcher merges and pushes"
dispatcher_tick
expect "WEB-1 moved to deploy" deploy "$(ticket WEB-1 .status)"
expect "its work is on origin's main" 1 "$(on git git git -C /srv/git/web-app.git show main:site/index.html | grep -c 'WEB-1: Say hello')"
expect "the agent's comment is logged under its run" 1 "$(ticket WEB-1 '[.log[] | select(.type == "comment" and (.author | startswith("builder (WEB-1")))] | length')"

step "Tick: the deployer asks the gate, and blocks the ticket on the owner"
dispatcher_tick
reason=$(ticket WEB-1 '[.log[] | select(.type == "block")] | last | .reason')
id=$(sed -n 's/^Owner: approve \([0-9A-Z]*\) on remote$/\1/p' <<< "$reason")
[ -n "$id" ] && pass "blocked: $reason" || fail "WEB-1 isn't blocked on an approval: [$reason]"
expect "WEB-1 is blocked" true "$(ticket WEB-1 .blocked)"
until_ok "the owner is told WEB-1 waits on them" "grep -q '^action .*WEB-1' /var/log/kanban/notify.log" kanban kanban

step "The owner approves: the code from the gate's message, as a comment, then unblocks"
# on a real host the code arrives by Telegram; here it is in the gate's log
code=$(sh_on remote deploy "grep -oE '\\b$id-[0-9A-Z]{4}\\b' /var/log/kanban-gate/notify.log | tail -n 1")
[ -n "$code" ] && pass "the code is $code" || fail "no code for $id in the gate's log"
human "kanban ticket comment WEB-1 '$code' && kanban ticket unblock WEB-1" > /dev/null
expect "WEB-1 is no longer blocked" false "$(ticket WEB-1 .blocked)"

step "Tick: the deployer runs the approved deploy"
dispatcher_tick
expect "WEB-1 is done" done "$(ticket WEB-1 .status)"
expect "the site on remote has WEB-1" 1 "$(on remote root grep -c 'WEB-1: Say hello' /srv/web-app/index.html)"
expect "the site is web-app's, not the gate's" web-app "$(on remote root stat -c %U /srv/web-app/index.html)"
refuses "running the same code again" on dev agent-runner kanban-gate remote run "$code"

step "Backups: a folder, and the S3 bucket"
sh_on kanban kanban 'rm -rf /tmp/export && kanban export /tmp/export' > /dev/null
expect "the export holds the ticket" 1 "$(on kanban kanban jq .counts.tickets /tmp/export/manifest.json)"
sh_on kanban kanban 'kanban backup export --prefix hourly' > /dev/null
expect "one backup under hourly/" 1 "$(sh_on kanban kanban 'kanban backup list --prefix hourly' | jq length)"

# a fresh server beside the first, with its own database and first owner token, as a new host would be
restore() {
    local name=$1 port=$2 how=$3
    dc exec -d -u kanban kanban sh -c "KANBAN_DB_URL=sqlite:/var/lib/kanban/data/$name.db KANBAN_LISTEN=127.0.0.1:$port exec kanban-server"
    until_ok "the $name server is up" "node -e \"fetch('http://127.0.0.1:$port/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))\"" kanban kanban
    local token
    token=$(on kanban kanban sh -c "KANBAN_DB_URL=sqlite:/var/lib/kanban/data/$name.db kanban-server token create human --role human" | jq -r .token)
    sh_on kanban kanban "KANBAN_URL=http://127.0.0.1:$port KANBAN_TOKEN=$token $how" > /dev/null
    local original restored
    original=$(human 'kanban ticket view WEB-1' | jq -c '{status, title, log: [.log[] | .type]}')
    restored=$(sh_on kanban kanban "KANBAN_URL=http://127.0.0.1:$port KANBAN_TOKEN=$token kanban ticket view WEB-1" | jq -c '{status, title, log: [.log[] | .type]}')
    expect "WEB-1 restored by $how" "$original" "$restored"
}
restore from-bucket 7421 'kanban backup import --prefix hourly'
restore from-folder 7422 'kanban import /tmp/export'

step "Done: single-dev works end to end"
