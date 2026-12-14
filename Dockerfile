# Dockerfile for EMQX MQTT Broker
# Project: ESP32 Smart Home
FROM emqx/emqx-enterprise:6.3.1

LABEL maintainer="Smart Home Team"
LABEL description="EMQX MQTT Broker for ESP32 Smart Home Project"

# Configure Node Name and Security Profile
# legacy profile allows anonymous MQTT connections within local/lab network
ENV EMQX_NODE_NAME=emqx@broker.smart-home.local
ENV EMQX_SECURITY_PROFILE=legacy
# Task 4: authentication is disabled by default. Set EMQX_AUTH_ENABLED=true
# plus EMQX_ESP32_PASSWORD / EMQX_SERVER_PASSWORD / EMQX_MOBILE_PASSWORD to
# enable password authentication and the hardened ACL profile.
ENV EMQX_AUTH_ENABLED=false

# Port 1883:  Standard MQTT TCP Port (ESP32, Android app, MQTTX)
# Port 8083:  MQTT over WebSocket (Mobile App / Prototype)
# Port 8883:  MQTT over TLS (optional; only with certificates configured)
# Port 8084:  MQTT over WebSocket Secure (optional; only with certificates)
# Port 18083: EMQX Web Dashboard
EXPOSE 1883 8083 18083

# Task 4: ship the ACL template (rendered per-profile at startup by the
# entrypoint wrapper) and the auth-aware entrypoint.
COPY docker/emqx/acl.conf /opt/emqx/etc/acl.conf
COPY docker/emqx/acl.conf /opt/emqx/etc/acl.conf.template
COPY docker/emqx/entrypoint.sh /usr/local/bin/smart-home-emqx-entrypoint.sh
RUN chmod +x /usr/local/bin/smart-home-emqx-entrypoint.sh

# Health check: verify the EMQX node is up and responsive.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
    CMD emqx ctl status || exit 1

# Task 4: wrapper renders the ACL profile, optionally enables password
# authentication, then chains to the stock /usr/bin/docker-entrypoint.sh.
ENTRYPOINT ["/usr/local/bin/smart-home-emqx-entrypoint.sh"]
CMD ["emqx", "foreground"]
