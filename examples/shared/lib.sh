# Helpers for the examples' test.sh: running things on the hosts as their users, the steps every example shares, and
# what to show when one fails. Sourced by test.sh from its example's folder, after it sets:
#   COMPOSE_PROJECT_NAME
#   DEVS     the dev hosts and their person, "host:person ...": "dev:human", or "dev-alice:alice dev-bob:bob"
#   TICKETS  the tickets it files, for what to show on a failure
# and, if the kanban server isn't on a host of its own named kanban, KANBAN_HOST.

KANBAN_HOST=${KANBAN_HOST:-kanban}
keep=false
[ "${1:-}" = "--keep" ] && keep=true

dc() { docker compose "$@"; }
# a command, as a user, on a host
on() { local host=$1 user=$2; shift 2; dc exec -T -u "$user" "$host" "$@"; }
# a shell line, as a user, on a host, from their home
sh_on() { local host=$1 user=$2; shift 2; dc exec -T -u "$user" -w "$(home "$user")" "$host" bash -c "$*"; }
home() { case "$1" in root) echo /root ;; kanban) echo /var/lib/kanban ;; git) echo /srv/git ;; *) echo "/home/$1" ;; esac; }
# the dev hosts, and a host's person
dev_hosts() { for dev in $DEVS; do echo "${dev%%:*}"; done; }
person() { for dev in $DEVS; do [ "${dev%%:*}" = "$1" ] && echo "${dev#*:}"; done; }
first_dev() { echo "${DEVS%% *}" | cut -d: -f1; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
pass() { printf '   ok: %s\n' "$*"; }
fail() { printf '\033[31m   FAILED: %s\033[0m\n' "$*" >&2; exit 1; }
# expect <what> <expected> <actual>
expect() { [ "$2" = "$3" ] && pass "$1" || fail "$1: expected [$2], got [$3]"; }
# refuses <what> <command...>: the command must fail
refuses() { local what=$1; shift; if "$@" > /dev/null 2>&1; then fail "$what was allowed"; else pass "$what is refused"; fi; }
# waits up to 30 s for a shell line to succeed
until_ok() { local what=$1 line=$2 host=$3 user=$4; for _ in $(seq 60); do sh_on "$host" "$user" "$line" > /dev/null 2>&1 && { pass "$what"; return; }; sleep 0.5; done; fail "$what"; }

# a person's kanban CLI on their dev host
as_person() { local host=$1; shift; sh_on "$host" "$(person "$host")" "$*"; }
# a field of a ticket, as the first dev host's person sees it
ticket() { as_person "$(first_dev)" "kanban ticket view $1" | jq -r "$2"; }
# one tick of a dev host's dispatcher, as cron runs it, waiting for its runs
tick() { sh_on "$1" agent-dispatch 'cd ~/.config/kanban-dispatch/web-app && umask 002 && kanban-dispatch tick --wait'; }
# a kanban client.json for a user
client() { printf '{ "url": "%s", "token": "%s" }\n' "$3" "$4" | on "$1" "$2" sh -c 'umask 077 && mkdir -p ~/.config/kanban && cat > ~/.config/kanban/client.json'; }

# on a failure: what the server, the dispatchers and their last runs said, where a person would look
diagnose() {
    printf '\n\033[1m== What happened\033[0m\n' >&2
    for id in $TICKETS; do
        echo "-- $id's log on the server:" >&2
        ticket "$id" '.log[-6:][] | del(.id) | tostring' 2> /dev/null >&2 || true
    done
    for host in $(dev_hosts); do
        echo "-- $host: the dispatcher's supervisor.log, with the hooks' output:" >&2
        on "$host" root sh -c 'tail -n 40 /var/lib/kanban-dispatch/web-app/logs/supervisor.log 2> /dev/null' >&2 || true
        echo "-- $host: the last run's log, what the agent printed:" >&2
        on "$host" root sh -c 'f=$(ls -t /var/lib/kanban-dispatch/web-app/logs/*/*.json 2> /dev/null | head -n 1) && [ -n "$f" ] && echo "$f" && tail -n 40 "$f"' >&2 || true
    done
}

finish() {
    local code=$?
    [ "$code" -ne 0 ] && diagnose
    if $keep; then
        echo "The containers are still up, to look at. To remove them: docker compose -p $COMPOSE_PROJECT_NAME --profile setup down -v" >&2
    else
        dc --profile setup down -v --remove-orphans > /dev/null 2>&1
    fi
    return "$code"
}
trap finish EXIT

# --- the steps every example shares ---

start() {
    step "Start tests from fresh state"
    dc --profile setup down -v --remove-orphans > /dev/null 2>&1 || true
    dc up -d --build --wait "$@"
    dc run --rm s3-setup > /dev/null
}

ssh_keys() {
    step "SSH: who may log in where"
    authorize() { printf '%s\n' "$3" | on "$1" root sh -c "cat >> '$2'"; }
    pub() { on "$1" root cat "$2"; }
    for host in $(dev_hosts); do
        # agent-dispatch pushes; agent-runner only fetches
        authorize git /srv/git/.ssh/authorized_keys "$(pub "$host" /home/agent-dispatch/.ssh/id_ed25519.pub)"
        authorize git /srv/git/.ssh/authorized_keys "command=\"git-read-only\",restrict $(pub "$host" /home/agent-runner/.ssh/id_ed25519.pub)"
        # each dev host's gate key logs in as deploy, and can only run the gate
        authorize remote /home/deploy/.ssh/authorized_keys "command=\"node /usr/local/lib/kanban-gate/gate.mjs host\",restrict $(pub "$host" /home/agent-runner/.ssh/kanban-gate.pub)"
        # each user trusts the hosts it connects to
        for user in agent-dispatch agent-runner; do sh_on "$host" "$user" 'ssh-keyscan git remote 2> /dev/null >> ~/.ssh/known_hosts'; done
    done
    # the gate's host only fetches, for its repository scripts
    authorize git /srv/git/.ssh/authorized_keys "command=\"git-read-only\",restrict $(pub remote /home/deploy/.ssh/product-read.pub)"
    sh_on remote deploy 'ssh-keyscan git 2> /dev/null >> ~/.ssh/known_hosts'
    pass "keys in place"

    # the read-only keys fetch: a refused push below is then the key's limit, not a broken key
    for host in $(dev_hosts); do
        expect "agent-runner on $host fetches from origin" 1 "$(sh_on "$host" agent-runner 'git ls-remote git@git:web-app.git main | wc -l')"
    done
    expect "the gate's host fetches from origin" 1 "$(sh_on remote deploy 'GIT_SSH_COMMAND="ssh -i ~/.ssh/product-read -o IdentitiesOnly=yes" git ls-remote git@git:web-app.git main | wc -l')"
}

checkouts() {
    step "The checkouts, shared with agent-runner"
    for host in $(dev_hosts); do
        sh_on "$host" agent-dispatch 'umask 002 && git clone -q -c core.sharedRepository=group git@git:web-app.git /srv/web-app'
        expect "the checkout on $host is on main" main "$(sh_on "$host" agent-dispatch 'git -C /srv/web-app branch --show-current')"
    done
}

# what agent-runner can't do on each dev host
runner_limits() {
    step "What agent-runner can't do"
    for host in $(dev_hosts); do
        refuses "on $host, reading $(person "$host")'s token" on "$host" agent-runner cat "/home/$(person "$host")/.config/kanban/client.json"
        refuses "on $host, reading the dispatcher's token" on "$host" agent-runner cat /home/agent-dispatch/.config/kanban/client.json
        refuses "on $host, changing the dispatcher's config" on "$host" agent-runner sh -c 'echo > /home/agent-dispatch/.config/kanban-dispatch/web-app/kanban-dispatch.json'
        refuses "on $host, pushing to origin" on "$host" agent-runner ssh -o BatchMode=yes git@git "git-receive-pack 'web-app.git'"
        refuses "on $host, a shell on remote with the gate's key" on "$host" agent-runner ssh -o BatchMode=yes -i /home/agent-runner/.ssh/kanban-gate deploy@remote id
    done
}

# the ID of the gate request a ticket is blocked on
request_of() {
    local reason
    reason=$(ticket "$1" '[.log[] | select(.type == "block")] | last | .reason')
    sed -n 's/^Owner: approve \([0-9A-Z]*\) on remote$/\1/p' <<< "$reason"
}

# approve <host> <ticket>: the host's person takes the code from the gate's message, comments it, and unblocks
approve() {
    local host=$1 id=$2 request code
    request=$(request_of "$id")
    [ -n "$request" ] || fail "$id isn't blocked on an approval"
    # on a real host the code arrives by Telegram; here it is in the gate's log
    code=$(sh_on remote deploy "grep -oE '\\b$request-[0-9A-Z]{4}\\b' /var/log/kanban-gate/notify.log | tail -n 1")
    [ -n "$code" ] || fail "no code for $request in the gate's log"
    as_person "$host" "kanban ticket comment $id '$code' && kanban ticket unblock $id" > /dev/null
    expect "$(person "$host") approved $request for $id with $code" false "$(ticket "$id" .blocked)"
    APPROVED_CODE=$code
}

# runs_recorded <ticket>: what the server recorded of its runs: the build, the deploy that asked the gate, and the
# approved deploy, each with the mock claude's usage
runs_recorded() {
    local id=$1 runs first
    runs=$(as_person "$(first_dev)" "kanban runs list --ticket $id")
    expect "$id's runs, in order" "build:moved deploy:blocked deploy:moved" "$(jq -r '[.[] | "\(.startStatus):\(.outcome)"] | join(" ")' <<< "$runs")"
    expect "every run of $id ended" 0 "$(jq '[.[] | select(.endedAt == null)] | length' <<< "$runs")"
    expect "each run has the agent's tokens and cost" "1300 500 9000 2000 0.25" "$(jq -r '[.[] | "\(.inputTokens) \(.outputTokens) \(.cacheReadTokens) \(.cacheWriteTokens) \(.costUsd)"] | unique | join(",")' <<< "$runs")"
    first=$(jq -r '.[0].id' <<< "$runs")
    expect "the build used two models" "claude-haiku-5-5 claude-sonnet-5-5" "$(as_person "$(first_dev)" "kanban runs view $first" | jq -r '[.models[].model] | sort | join(" ")')"
    expect "the builder's comment names its agent and run" "builder $first" "$(ticket "$id" '[.log[] | select(.type == "comment" and .role == "agent")][0] | "\(.agent) \(.run)"')"
}

# backups <ticket>: the server to a folder and to the bucket, each restored into a fresh server and compared
backups() {
    local id=$1
    step "Backups: a folder, and the S3 bucket"
    sh_on "$KANBAN_HOST" kanban 'rm -rf /tmp/export && kanban export /tmp/export' > /dev/null
    expect "the export holds every ticket" "$(wc -w <<< "$TICKETS" | tr -d ' ')" "$(on "$KANBAN_HOST" kanban jq .counts.tickets /tmp/export/manifest.json)"
    sh_on "$KANBAN_HOST" kanban 'kanban backup export --prefix hourly' > /dev/null
    expect "one backup under hourly/" 1 "$(sh_on "$KANBAN_HOST" kanban 'kanban backup list --prefix hourly' | jq length)"

    restore from-bucket 7421 'kanban backup import --prefix hourly' "$id"
    restore from-folder 7422 'kanban import /tmp/export' "$id"
}

# a fresh server beside the first, with its own database and first owner token, as a new host would be
restore() {
    local name=$1 port=$2 how=$3 id=$4 token original restored
    dc exec -d -u kanban "$KANBAN_HOST" sh -c "KANBAN_DB_URL=sqlite:/var/lib/kanban/data/$name.db KANBAN_LISTEN=127.0.0.1:$port exec kanban-server"
    until_ok "the $name server is up" "node -e \"fetch('http://127.0.0.1:$port/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))\"" "$KANBAN_HOST" kanban
    token=$(on "$KANBAN_HOST" kanban sh -c "KANBAN_DB_URL=sqlite:/var/lib/kanban/data/$name.db kanban-server token create human --role human" | jq -r .token)
    sh_on "$KANBAN_HOST" kanban "KANBAN_URL=http://127.0.0.1:$port KANBAN_TOKEN=$token $how" > /dev/null
    original=$(as_person "$(first_dev)" "kanban ticket view $id" | jq -c '{status, title, log: [.log[] | .type]}')
    restored=$(sh_on "$KANBAN_HOST" kanban "KANBAN_URL=http://127.0.0.1:$port KANBAN_TOKEN=$token kanban ticket view $id" | jq -c '{status, title, log: [.log[] | .type]}')
    expect "$id restored by $how" "$original" "$restored"
    original=$(as_person "$(first_dev)" "kanban runs list --ticket $id" | jq -c '[.[] | {id, outcome, costUsd}]')
    restored=$(sh_on "$KANBAN_HOST" kanban "KANBAN_URL=http://127.0.0.1:$port KANBAN_TOKEN=$token kanban runs list --ticket $id" | jq -c '[.[] | {id, outcome, costUsd}]')
    expect "$id's runs restored by $how" "$original" "$restored"
}
