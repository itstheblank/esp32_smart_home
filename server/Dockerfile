# Dockerfile for Smart Home Web Server
FROM python:3.12-slim

LABEL maintainer="Smart Home Team"
LABEL description="Web Service and MQTT Test Center for ESP32 Smart Home"

WORKDIR /app

# Keep Python output unbuffered for real-time docker logs
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# Patch Debian slim OS packages at build time (Trivy OS-level CVEs)
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Non-root user (uid/gid 1000 matches the typical host user that owns the
# bind-mounted ./server/data volume, so runtime rule persistence stays writable)
RUN groupadd --gid 1000 appuser \
    && useradd --uid 1000 --gid 1000 --create-home appuser

# Install Python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source code
COPY . .

# Entrypoint seeds rules.json from the tracked example on first start
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /app/data \
    && chown -R appuser:appuser /app

USER appuser

# Expose web dashboard port
EXPOSE 5000

# Health check: /api/health stays open without a token even in the hardened
# profile (Phase 5C), so the loopback probe keeps working while the
# broker-info API is Bearer-gated. Phase E2: when WEB_TLS_CERT is configured
# the listener speaks TLS, so the probe switches to https://. Phase E review
# L2: the CA is the first EXISTING file of WEB_TLS_CA -> MQTT_TLS_CA ->
# /run/certs/ca.crt; when none exists the probe falls back to the system
# trust store (ssl.create_default_context()) instead of crashing with
# FileNotFoundError — verification is never skipped when a CA is available.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD python3 -c "import os, ssl, urllib.request; tls_cert=os.environ.get('WEB_TLS_CERT','').strip(); url='http://127.0.0.1:5000/api/health' if not tls_cert else 'https://127.0.0.1:5000/api/health'; ca=next((p for p in (os.environ.get('WEB_TLS_CA','').strip(), os.environ.get('MQTT_TLS_CA','').strip(), '/run/certs/ca.crt') if p and os.path.isfile(p)), '') if tls_cert else ''; tls_ctx=(ssl.create_default_context(cafile=ca) if ca else ssl.create_default_context()) if tls_cert else None; urllib.request.urlopen(url, timeout=4, context=tls_ctx)" || exit 1

# Run web service (entrypoint seeds /app/data/rules.json if missing)
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["python3", "main.py"]
