#!/bin/bash
# The kanban host: the server, as the kanban service user, with its database in that user's home. No agents run here.
# The backups run here too, as the same user, with an owner token named backup.
set -euo pipefail

useradd --system --create-home --home-dir /var/lib/kanban --shell /usr/sbin/nologin kanban
chmod 700 /var/lib/kanban
install -d -o kanban -g kanban -m 700 /var/lib/kanban/data

# notifications go to a log in the examples, where test.sh reads them. On a real host: telegram, a webhook or a command
install -d -o kanban -g kanban -m 755 /var/log/kanban

# The server listens on every address, for the dev hosts, unless the example says otherwise, such as only 127.0.0.1 when
# the agents are on this host
install -d -m 755 /etc/kanban
cat > /etc/kanban/server.env <<EOF
KANBAN_DB_URL=sqlite:/var/lib/kanban/data/kanban.db
KANBAN_LISTEN=${SERVER_LISTEN:-0.0.0.0:7420}
KANBAN_WORKER_SECONDS=2
EOF
chmod 644 /etc/kanban/server.env

# backups to the s3 host: the bucket in backup.json, the credentials in the AWS SDK's own file, both only for kanban
install -d -o kanban -g kanban -m 700 /var/lib/kanban/.config /var/lib/kanban/.config/kanban /var/lib/kanban/.aws
cat > /var/lib/kanban/.config/kanban/backup.json <<'EOF'
{ "bucket": "kanban-backups", "endpoint": "http://s3:8333", "region": "us-east-1", "forcePathStyle": true, "profile": "s3" }
EOF
cat > /var/lib/kanban/.aws/credentials <<'EOF'
[s3]
aws_access_key_id = kanban-backup
aws_secret_access_key = example-backup-secret
EOF
chown kanban:kanban /var/lib/kanban/.config/kanban/backup.json /var/lib/kanban/.aws/credentials
chmod 600 /var/lib/kanban/.config/kanban/backup.json /var/lib/kanban/.aws/credentials

touch /run/setup-done
# what a systemd unit would run: the server applies its migrations, then serves
exec runuser -u kanban -- sh -c 'set -a && . /etc/kanban/server.env && exec kanban-server'
