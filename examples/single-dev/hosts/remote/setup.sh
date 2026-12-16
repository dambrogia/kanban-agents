#!/bin/bash
# The host code is deployed to, only through the gate. No agents run here.
# - deploy: the user the gate's SSH key logs in as. Its only command is the gate. It owns the gate's state.
# - web-app: what approved scripts run as (the gate's runAs). It owns the site, and can't touch the gate.
set -euo pipefail

useradd --create-home --shell /bin/bash deploy
chmod 700 /home/deploy
install -d -o deploy -g deploy -m 700 /home/deploy/.ssh
install -o deploy -g deploy -m 600 /dev/null /home/deploy/.ssh/authorized_keys

useradd --system --no-create-home --shell /usr/sbin/nologin web-app
install -d -o web-app -g web-app -m 755 /srv/web-app

# approved scripts run as web-app, through sudo, as bash ./<script>
cat > /etc/sudoers.d/kanban-gate <<'EOF'
deploy ALL=(web-app) NOPASSWD: /usr/bin/bash, /bin/bash
EOF
chmod 440 /etc/sudoers.d/kanban-gate

# the gate's config: readable by deploy, writable only by root
install -d -o root -g deploy -m 750 /etc/kanban-gate
install -o root -g deploy -m 640 /example/hosts/remote/gate.json /etc/kanban-gate/config.json
install -d -o deploy -g deploy -m 700 /var/lib/kanban-gate
# codes go to a log in the examples, where test.sh reads them as the owner would read Telegram
install -d -o deploy -g deploy -m 755 /var/log/kanban-gate

# a read-only key for the product's repository, for the gate's repository scripts
runuser -u deploy -- ssh-keygen -q -t ed25519 -N '' -C deploy@remote -f /home/deploy/.ssh/product-read

ssh-keygen -A
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/keys-only.conf
mkdir -p /run/sshd

touch /run/setup-done
exec /usr/sbin/sshd -D -e
