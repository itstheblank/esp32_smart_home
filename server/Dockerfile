# Dockerfile for Smart Home Web Server
FROM python:3.12-slim

LABEL maintainer="Smart Home Team"
LABEL description="Web Service and MQTT Test Center for ESP32 Smart Home"

WORKDIR /app

# Keep Python output unbuffered for real-time docker logs
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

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
# broker-info API is Bearer-gated.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/api/health', timeout=4)" || exit 1

# Run web service (entrypoint seeds /app/data/rules.json if missing)
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["python3", "main.py"]
