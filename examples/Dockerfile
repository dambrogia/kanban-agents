# One image for every host in the examples: the kanban-agents packages, built from this repository, and the tools the
# hosts use. Each host's setup.sh decides which parts that host runs, as a person setting up a real one would.
# Built from the repository's root: see compose.yaml in each example.

FROM node:22.12.0-bookworm AS build

WORKDIR /opt/kanban-agents
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
# npm ci builds every package (prepare), then the build tools go
RUN npm ci && npm prune --omit=dev

FROM node:22.12.0-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git jq openssh-client openssh-server procps sudo \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/ssh/ssh_host_*

COPY --from=build /opt/kanban-agents /opt/kanban-agents

# kanban, kanban-server and kanban-dispatch on PATH, as npm link would put them
RUN for bin in cli/bin/kanban.js server/bin/kanban-server.js dispatch/bin/kanban-dispatch.js; do \
        chmod +x "/opt/kanban-agents/packages/$bin"; \
        ln -s "/opt/kanban-agents/packages/$bin" "/usr/local/bin/$(basename "$bin" .js)"; \
    done

# the gate is one file: the client on dev, and the SSH forced command on a host
RUN install -D -m 644 /opt/kanban-agents/packages/gate/dist/gate.mjs /usr/local/lib/kanban-gate/gate.mjs \
    && printf '#!/bin/sh\nexec node /usr/local/lib/kanban-gate/gate.mjs "$@"\n' > /usr/local/bin/kanban-gate \
    && chmod 755 /usr/local/bin/kanban-gate

# stands in for claude, so the examples need no login: see bin/claude
COPY examples/bin/claude /usr/local/bin/claude
RUN chmod 755 /usr/local/bin/claude
