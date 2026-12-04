# syntax=docker/dockerfile:1
FROM node:24.22.1-trixie@sha256:f1e034976f948cf212ef1f659c12e5dd58ac7eab947831813e81a62401ca38be AS toolchain
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends build-essential python3 ca-certificates git && rm -rf /var/lib/apt/lists/*
FROM toolchain AS build
WORKDIR /opt/ours
# The host selection is private (0600); this non-secret image policy must be
# readable by arbitrary runtime UIDs while remaining root-owned and non-writable.
COPY --chmod=644 sources.json /opt/ours/sources.json
COPY --chmod=644 scripts/build/*.mjs /build-scripts/
COPY --chmod=644 scripts/maintenance/build-context.mjs scripts/maintenance/provenance-compare.mjs scripts/maintenance/release-graph.mjs /maintenance/
RUN --mount=type=secret,id=github_token --mount=type=cache,id=ours-dist-2-npm,target=/root/.npm,sharing=locked node /build-scripts/build.mjs
# Testing delivery: npm resolves transitive versions afresh; repeat builds may differ.
# build.mjs creates package.json once from the sources.json selections.
# Keep npm's generated lock and resolved tree in the image for this build's provenance.
RUN --mount=type=cache,id=ours-dist-2-npm,target=/root/.npm,sharing=locked npm install --omit=dev --no-audit --no-fund
RUN node /build-scripts/record-build.mjs
# Build provenance is non-secret, root-owned image content; arbitrary runtime UIDs
# must be able to read it. Protected state/host copies retain private ownership.
RUN chmod 755 /opt/ours /opt/ours/docker /opt/ours/docker/vendor && chmod 644 package.json package-lock.json dependency-tree.json build-context.json docker/vendor/*.tgz
LABEL network.ours.build-context="1"
COPY --chmod=644 scripts/maintenance/build-context.mjs scripts/maintenance/provenance-compare.mjs scripts/maintenance/release-graph.mjs /opt/ours/maintenance/
COPY --chmod=644 scripts/runtime/runtime-common.mjs /opt/ours/docker/runtime-common.mjs
COPY --chmod=644 scripts/runtime/check-client.mjs /opt/ours/docker/check-client.mjs
COPY --chmod=644 scripts/runtime/check-start.mjs /opt/ours/docker/check-start.mjs
COPY --chmod=644 scripts/runtime/client-setup.mjs scripts/runtime/notification-config.mjs /opt/ours/docker/
COPY --chmod=644 scripts/runtime/diagnostics.mjs /opt/ours/docker/diagnostics.mjs
COPY --chmod=644 scripts/runtime/entrypoint.sh /opt/ours/docker/entrypoint.sh
COPY --chmod=644 scripts/runtime/healthcheck.mjs /opt/ours/docker/healthcheck.mjs
COPY --chmod=644 scripts/runtime/start-telegram.sh scripts/runtime/health-telegram.sh scripts/runtime/start-cowork.sh scripts/runtime/health-cowork.sh scripts/runtime/start-messenger.sh scripts/runtime/health-messenger.mjs scripts/runtime/notifications-gateway.mjs scripts/runtime/supervise.mjs scripts/runtime/recover.mjs scripts/runtime/dependency-ready.mjs /opt/ours/docker/
COPY --chmod=644 scripts/runtime/daemon-client-prefix.mjs /opt/ours/docker/daemon-client-prefix.mjs
RUN chmod 755 /opt/ours/maintenance /opt/ours/docker
# Runtime needs TLS trust and flock, but no compilers, git or Python.
FROM node:24.22.1-trixie-slim@sha256:89c5244bc22a9bc3287d89ebc7e49b9cb5bb84cd40e6175ac3421d5a9f68b95a AS runtime-base
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends ca-certificates util-linux && rm -rf /var/lib/apt/lists/*
FROM runtime-base AS maintenance
LABEL network.ours.build-context="1"
WORKDIR /opt/ours
COPY --from=build /opt/ours /opt/ours
COPY --chmod=644 scripts/maintenance/*.mjs /opt/ours/docker/
COPY --chmod=644 scripts/maintenance/package.json /opt/ours/docker/package.json
RUN --mount=type=cache,id=ours-dist-2-npm,target=/root/.npm,sharing=locked npm install --prefix /opt/ours/docker --omit=dev --ignore-scripts --no-audit --no-fund
# Package acquisition is build-only; runtime and state operations invoke Node directly.
RUN rm -rf /usr/local/lib/node_modules/npm /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER 1000:1000
ENTRYPOINT ["node", "/opt/ours/docker/state-operation.mjs"]
FROM runtime-base AS runtime
LABEL network.ours.build-context="1"
WORKDIR /opt/ours
COPY --from=build /opt/ours /opt/ours
# Package acquisition is build-only; runtime and state operations invoke Node directly.
RUN rm -rf /usr/local/lib/node_modules/npm /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER 1000:1000
ENTRYPOINT ["/bin/sh", "/opt/ours/docker/entrypoint.sh"]
