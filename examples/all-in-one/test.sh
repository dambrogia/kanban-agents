#!/usr/bin/env bash
# Sets all-in-one up from nothing, as a person would by hand, then runs a ticket through it: an agent builds it on the
# same host as the kanban server, the owner approves its deploy with the gate's code, it is deployed to remote, and the
# server is backed up to an S3 bucket and restored into fresh servers. Stops at the first step that fails.
#
#   ./test.sh          run it, then remove the containers and volumes, whether it passed or not
#   ./test.sh --keep   leave them up afterwards, to look at
set -euo pipefail
cd "$(dirname "$0")"

export COMPOSE_PROJECT_NAME=kanban-all-in-one
DEVS="dev:human"
TICKETS="WEB-1"
KANBAN_HOST=dev
. ../shared/lib.sh

start dev remote git s3
ssh_keys
checkouts

step "Tokens: the owner's, the dispatcher's and the backups'"
owner=$(on dev kanban sh -c 'set -a && . /etc/kanban/server.env && kanban-server token create human --role human' | jq -r .token)
client dev human http://127.0.0.1:7420 "$owner"
as_person dev 'kanban config apply /example/kanban.config.json' > /dev/null
expect "the owner sees the board" WEB "$(as_person dev 'kanban board list' | jq -r '.[0].prefix')"
client dev agent-dispatch http://127.0.0.1:7420 "$(as_person dev 'kanban token create dispatch-dev --role dispatcher --boards WEB' | jq -r .token)"
client dev kanban http://127.0.0.1:7420 "$(as_person dev 'kanban token create backup --role human' | jq -r .token)"
expect "the dispatcher's token is its own" dispatch-dev "$(sh_on dev agent-dispatch 'kanban whoami' | jq -r .name)"

runner_limits

step "What the server's files keep from everyone else on the host"
# the server is the only way in: no token can be made, and no ticket changed, without one
for user in agent-runner human; do
    refuses "$user reading the database" on dev "$user" cat /var/lib/kanban/data/kanban.db
    refuses "$user making a token with kanban-server" on dev "$user" sh -c 'set -a && . /etc/kanban/server.env && kanban-server token create x --role human'
done
refuses "agent-runner reading the backups' token" on dev agent-runner cat /var/lib/kanban/.config/kanban/client.json
refuses "agent-runner reading the bucket's credentials" on dev agent-runner cat /var/lib/kanban/.aws/credentials

step "The owner files a ticket"
as_person dev 'printf "Greet visitors on the home page.\n" | kanban ticket new WEB --title "Say hello" --priority 1 --status build --file -' > /dev/null
expect "WEB-1 waits in build" build "$(ticket WEB-1 .status)"

step "Tick: the builder builds it, and the dispatcher merges and pushes"
tick dev
expect "WEB-1 moved to deploy" deploy "$(ticket WEB-1 .status)"
expect "its work is on origin's main" 1 "$(on git git git -C /srv/git/web-app.git show main:site/WEB-1.html | grep -c 'WEB-1: Say hello')"

step "Tick: the deployer asks the gate, and blocks the ticket on the owner"
tick dev
[ -n "$(request_of WEB-1)" ] && pass "blocked on request $(request_of WEB-1)" || fail "WEB-1 isn't blocked on an approval"
until_ok "the owner is told WEB-1 waits on them" "grep -q '^action .*WEB-1' /var/log/kanban/notify.log" dev kanban

step "The owner approves: the code from the gate's message, as a comment, then unblocks"
approve dev WEB-1

step "Tick: the deployer runs the approved deploy"
tick dev
expect "WEB-1 is done" done "$(ticket WEB-1 .status)"
expect "the site on remote has WEB-1" 1 "$(on remote root grep -c 'WEB-1: Say hello' /srv/web-app/WEB-1.html)"

step "What the server recorded of WEB-1's runs"
runs_recorded WEB-1

backups WEB-1

step "Done: all-in-one works end to end"
