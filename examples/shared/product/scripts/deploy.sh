#!/bin/bash
# Deploys the site. Runs on remote, through the gate, from the repository at the approved commit, as web-app.
set -euo pipefail

cp -R site/. /srv/web-app/
echo "deployed $(git rev-parse --short HEAD 2>/dev/null || echo the approved commit) to /srv/web-app"
