#!/usr/bin/env bash
# Sets team up from nothing, as the two people would by hand, then runs a ticket of each through it, with both dev
# hosts ticking at the same time: the server gives each ticket to one dispatcher, both merges reach origin, each person
# approves their ticket's deploy with the gate's code, and the server is backed up to an S3 bucket and restored into
# fresh servers. Stops at the first step that fails.
#
#   ./test.sh          run it, then remove the containers and volumes, whether it passed or not
#   ./test.sh --keep   leave them up afterwards, to look at
set -euo pipefail
cd "$(dirname "$0")"

export COMPOSE_PROJECT_NAME=kanban-team
DEVS="dev-alice:alice dev-bob:bob"
TICKETS="WEB-1 WEB-2"
. ../shared/lib.sh

# both dev hosts' ticks at once, as their crons would run them
tick_both() {
    tick dev-alice > /dev/null & local alice=$!
    tick dev-bob > /dev/null & local bob=$!
    wait "$alice" || fail "dev-alice's tick failed"
    wait "$bob" || fail "dev-bob's tick failed"
}

start kanban dev-alice dev-bob remote git s3
ssh_keys
checkouts

step "Tokens: each person's, each dev host's dispatcher's, and the backups'"
# the first owner token is made on the kanban host. Every other comes from an owner, through the server
alice=$(on kanban kanban sh -c 'set -a && . /etc/kanban/server.env && kanban-server token create alice --role human' | jq -r .token)
client dev-alice alice http://kanban:7420 "$alice"
as_person dev-alice 'kanban config apply /example/kanban.config.json' > /dev/null
expect "alice sees the board" WEB "$(as_person dev-alice 'kanban board list' | jq -r '.[0].prefix')"
# alice makes bob an owner. The token is shown once: on a real team it reaches bob privately, as any secret would
client dev-bob bob http://kanban:7420 "$(as_person dev-alice 'kanban token create bob --role human' | jq -r .token)"
expect "bob is an owner too" bob "$(as_person dev-bob 'kanban whoami' | jq -r .name)"
# each person makes the dispatcher token for their own host
client dev-alice agent-dispatch http://kanban:7420 "$(as_person dev-alice 'kanban token create dispatch-alice --role dispatcher --boards WEB' | jq -r .token)"
client dev-bob agent-dispatch http://kanban:7420 "$(as_person dev-bob 'kanban token create dispatch-bob --role dispatcher --boards WEB' | jq -r .token)"
client kanban kanban http://127.0.0.1:7420 "$(as_person dev-alice 'kanban token create backup --role human' | jq -r .token)"
expect "dev-alice's dispatcher has its own token" dispatch-alice "$(sh_on dev-alice agent-dispatch 'kanban whoami' | jq -r .name)"
expect "dev-bob's dispatcher has its own token" dispatch-bob "$(sh_on dev-bob agent-dispatch 'kanban whoami' | jq -r .name)"

runner_limits

step "Each person files a ticket"
as_person dev-alice 'printf "Greet visitors on the home page.\n" | kanban ticket new WEB --title "Say hello" --priority 1 --status build --file -' > /dev/null
as_person dev-bob 'printf "See visitors off.\n" | kanban ticket new WEB --title "Say goodbye" --priority 1 --status build --file -' > /dev/null
expect "WEB-1 waits in build" build "$(ticket WEB-1 .status)"
expect "WEB-2 waits in build" build "$(ticket WEB-2 .status)"

step "Both dev hosts tick at once: each ticket is built once, and both merges reach origin"
tick_both
for id in WEB-1 WEB-2; do
    expect "$id moved to deploy" deploy "$(ticket "$id" .status)"
    # which dispatcher takes which ticket depends on who asked first. Either way, only one does
    expect "$id was taken once" 1 "$(ticket "$id" '[.log[] | select(.type == "take")] | length')"
    pass "$id was built on $(ticket "$id" '[.log[] | select(.type == "take")][0].author | sub("dispatch-"; "dev-")')"
    expect "$id's work is on origin's main" 1 "$(on git git git -C /srv/git/web-app.git ls-tree --name-only main site/ | grep -cx "site/$id.html")"
done
expect "origin's main has both merges" 2 "$(on git git git -C /srv/git/web-app.git rev-list --merges --count main)"

step "Both tick again: the deployers ask the gate, and block each ticket on the owners"
tick_both
for id in WEB-1 WEB-2; do
    [ -n "$(request_of "$id")" ] && pass "$id is blocked on request $(request_of "$id")" || fail "$id isn't blocked on an approval"
    until_ok "the owners are told $id waits on them" "grep -q '^action .*$id' /var/log/kanban/notify.log" kanban kanban
done

step "Each person approves their own ticket's deploy"
approve dev-alice WEB-1
approve dev-bob WEB-2

step "Both tick again: the deployers run the approved deploys"
tick_both
for id in WEB-1 WEB-2; do
    expect "$id is done" done "$(ticket "$id" .status)"
    expect "the site on remote has $id" 1 "$(on remote root grep -c "$id: " "/srv/web-app/$id.html")"
done
expect "the site is web-app's, not the gate's" web-app "$(on remote root stat -c %U /srv/web-app/WEB-2.html)"

step "What the server recorded of each ticket's runs"
for id in WEB-1 WEB-2; do
    runs_recorded "$id"
done

backups WEB-1

step "Done: team works end to end"
