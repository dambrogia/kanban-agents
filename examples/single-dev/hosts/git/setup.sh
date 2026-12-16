#!/bin/bash
# The product's repository, as a bare repo over SSH: git@git:web-app.git. It stands in for GitHub or similar.
# Keys with write access are added as they are; read-only keys with command="git-read-only".
set -euo pipefail

useradd --create-home --home-dir /srv/git --shell /usr/bin/git-shell git
install -d -o git -g git -m 700 /srv/git/.ssh
install -o git -g git -m 600 /dev/null /srv/git/.ssh/authorized_keys

# git-shell runs a forced command only by name, from ~/git-shell-commands. With that folder, it would also give a key
# without one a prompt: no-interactive-login turns that off
install -d -o root -g root -m 755 /srv/git/git-shell-commands
cat > /srv/git/git-shell-commands/git-read-only <<'EOF'
#!/bin/sh
# Only fetches and clones: anything else, such as a push, is refused
case "$SSH_ORIGINAL_COMMAND" in
    "git-upload-pack "*) exec git-shell -c "$SSH_ORIGINAL_COMMAND" ;;
    *) echo "this key may only fetch" >&2; exit 1 ;;
esac
EOF
cat > /srv/git/git-shell-commands/no-interactive-login <<'EOF'
#!/bin/sh
echo "git only" >&2
exit 128
EOF
chmod 755 /srv/git/git-shell-commands/git-read-only /srv/git/git-shell-commands/no-interactive-login

# the product's first commit, from product/ in the example
runuser -u git -- git init -q --bare -b main /srv/git/web-app.git
seed=$(mktemp -d)
cp -R /example/product/. "$seed"
git -C "$seed" init -q -b main
git -C "$seed" add -A
git -C "$seed" -c user.name=setup -c user.email=setup@example.invalid commit -q -m "web-app"
chown -R git:git "$seed"
runuser -u git -- git -C "$seed" push -q /srv/git/web-app.git main
rm -rf "$seed"

ssh-keygen -A
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/keys-only.conf
mkdir -p /run/sshd

touch /run/setup-done
exec /usr/sbin/sshd -D -e
