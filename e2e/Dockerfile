# Pure black-box E2E runner image.
# Intentionally does NOT copy server/src; only copies the compiled black-box
# runtime artifact from the folio-server image into /opt/folio-bin for Phase D (stdio CLI black-box spawning).
ARG FOLIO_SERVER_IMAGE=folio-server:e2e

ARG TEST_BASE=node:24.22.1-bookworm-slim
FROM ${FOLIO_SERVER_IMAGE} AS server-bin

FROM ${TEST_BASE}

WORKDIR /e2e
ARG NPM_REGISTRY=""
ARG OFFLINE=0
COPY e2e/package.json e2e/package-lock.json* ./
RUN if [ "$OFFLINE" = 1 ]; then test -d node_modules; else \
    if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi && npm install --no-audit --no-fund; fi

COPY e2e/tsconfig.json e2e/vitest.config.ts ./
COPY e2e/fixtures ./fixtures
COPY e2e/tests ./tests

# Read-only compiled server binary solely for black-box stdio child-process testing.
COPY --from=server-bin /app /opt/folio-bin

ENV FOLIO_STDIO_BIN=/opt/folio-bin/dist/index.js \
    FOLIO_CLI_BIN=/opt/folio-bin/dist/cli.js

CMD ["npx", "vitest", "run"]
