#!/bin/sh
# Container entrypoint for the Smart Home Web Server.
# Seeds /app/data/rules.json from the tracked rules.example.json on first
# startup, so a fresh bind-mounted volume gets the example rule set instead of
# an empty one. Runtime changes to rules.json live only on the host volume.
set -e

RULES_FILE="${RULES_FILE:-/app/data/rules.json}"
EXAMPLE_FILE="/app/data/rules.example.json"

if [ ! -f "$RULES_FILE" ] && [ -f "$EXAMPLE_FILE" ]; then
    cp "$EXAMPLE_FILE" "$RULES_FILE"
    echo "[entrypoint] Seeded $RULES_FILE from rules.example.json"
fi

exec "$@"
