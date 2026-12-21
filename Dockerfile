# Dockerfile for EMQX MQTT Broker
# Project: ESP32 Smart Home
FROM emqx/emqx-enterprise:6.2.4

LABEL maintainer="Smart Home Team"
LABEL description="EMQX MQTT Broker for ESP32 Smart Home Project"

# Configure Node Name and Security Profile
# legacy profile allows anonymous MQTT connections within local/lab network
ENV EMQX_NODE_NAME=emqx@broker.smart-home.local
ENV EMQX_SECURITY_PROFILE=legacy
# Auth is enabled by default via docker-compose.yml
# (EMQX_AUTH_ENABLED=${EMQX_AUTH_ENABLED:-true}) and controlled at runtime by
# docker/emqx/entrypoint.sh, which fails fast when auth is on without the
# three role passwords. Do not pin the flag here: image builds stay policy-free.

# Port 1883:  Standard MQTT TCP Port (ESP32, Android app, MQTTX)
# Port 8083:  MQTT over WebSocket (Mobile App / Prototype)
# Port 8883:  MQTT over TLS (enabled at runtime via EMQX_TLS_ENABLED + certs/)
# Port 18083: EMQX Web Dashboard
EXPOSE 1883 8083 8883 18083

# Task 4: ship the ACL template (rendered per-profile at startup by the
# entrypoint wrapper) and the auth-aware entrypoint.
COPY docker/emqx/acl.conf /opt/emqx/etc/acl.conf
COPY docker/emqx/acl.conf /opt/emqx/etc/acl.conf.template
COPY --chmod=0755 docker/emqx/entrypoint.sh /usr/local/bin/smart-home-emqx-entrypoint.sh

# Phase 5I — Trivy fix: the emqx/emqx-enterprise:6.2.4 base image ships
# login.defs + passwd 1:4.17.4-2+deb13u1, which Trivy flags as
# CVE-2026-150246 (HIGH, fixed in 1:4.17.5-0+deb13u1 in the trixie-security
# repo). The base image already enables trixie-security in
# /etc/apt/sources.list.d/debian.sources, so `apt-get update` +
# `--only-upgrade` pulls the patched versions — no new apt source needed.
# Build-time only: the final USER directive (below) restores the
# non-root emqx runtime identity.
USER root
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends --only-upgrade login.defs passwd; \
    rm -rf /var/lib/apt/lists/*

# Run as the dedicated non-root emqx user shipped by the base image (Trivy DS-0031).
USER emqx

# Health check: verify the EMQX node is up and responsive.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
    CMD emqx ctl status || exit 1

# Task 4: wrapper renders the ACL profile, optionally enables password
# authentication, then chains to the stock /usr/bin/docker-entrypoint.sh.
ENTRYPOINT ["/usr/local/bin/smart-home-emqx-entrypoint.sh"]
CMD ["emqx", "foreground"]
