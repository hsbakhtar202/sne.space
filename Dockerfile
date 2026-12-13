# Multi-stage Dockerfile for sne.space (Easypanel & Coolify compatible)
FROM python:3.11-slim-bookworm

# Install PHP-CLI and system utilities required for dynamic rendering and astronomical libraries
RUN apt-get update && apt-get install -y --no-install-recommends \
    php-cli \
    curl \
    git \
    procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The site server is standard-library Python plus php-cli.
# requirements-mcp.txt is for the optional MCP process and is not installed here,
# so a build does not depend on PyPI.

# Copy application files
COPY . /app

# Ensure proper environment variables.
#
# All mutable state lives under /data so EasyPanel / Docker operators only need
# ONE persistent volume mounted at /data (or separate mounts for SNE_DATA_DIR
# and SNE_RUNTIME_DIR). Do NOT declare Dockerfile VOLUME directives here: a
# subpath VOLUME in the image causes Docker to overlay an anonymous ephemeral
# volume over a parent /data mount, wiping runtime data on every redeploy.
ENV PYTHONUNBUFFERED=1 \
    OSC_HOST=0.0.0.0 \
    OSC_PORT=8080 \
    PHP_BIN=php \
    SNE_DATA_DIR=/data/astrocats/astrocats/supernovae/output \
    SNE_RUNTIME_DIR=/data/sne-runtime \
    SNE_CACHE_DIR=/data/sne-runtime/cache \
    SNE_GIT_REVISION=unknown

# Stamp the build with the commit it came from. Without this there is no way to tell
# which revision is actually deployed: a health check that returns 200 proves *a*
# container is up, not that it is the intended one. Easypanel/Coolify pass no build
# args by default, so the fallback is "unknown" and the running code's git describe
# is reported instead. Override at build time with:
#   docker build --build-arg GIT_REVISION=$(git rev-parse HEAD) .
ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.revision="${GIT_REVISION}" \
      org.opencontainers.image.title="sne.space" \
      org.opencontainers.image.description="Open Supernova Catalog server"
# Also make it visible to the running process so /healthz can report it. ARG values
# are not available at runtime, so this is set as a real environment variable.
ENV SNE_GIT_REVISION=${GIT_REVISION}

# Expose HTTP port
EXPOSE 8080

# Health check hits the liveness endpoint, which never touches the catalog, a
# provider, or the SQLite index. The old check used "/" and therefore paid a full
# homepage render on every probe.
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
  CMD curl -fsS http://localhost:8080/healthz || exit 1

RUN chmod +x /app/docker-entrypoint.sh

# The entrypoint seeds the data volume on first boot and then execs the server.
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["python3", "serve/server.py"]
