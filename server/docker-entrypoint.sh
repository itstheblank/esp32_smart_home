#!/bin/sh
# Container entrypoint for the Smart Home Web Server.
# Seeds /app/data/rules.json from the tracked rules.example.json on first
# startup, so a fresh bind-mounted volume gets the example rule set instead of
# an empty one. Runtime changes to rules.json live only on the host volume.
set -e

RULES_FILE="${RULES_FILE:-/app/data/rules.json}"
EXAMPLE_FILE="/app/data/rules.example.json"

if [ ! -f "$RULES_FILE" ] && [ -f "$EXAMPLE_FILE" ]; then
    # Best-effort seed: if the bind mount (or $RULES_FILE) is not writable by
    # the container user (uid 1000), log a warning and continue. RuleEngine
    # tolerates a missing rules file, so a read-only volume must not crash-loop
    # the container under 'set -e'.
    if cp "$EXAMPLE_FILE" "$RULES_FILE" 2>/dev/null; then
        echo "[entrypoint] Seeded $RULES_FILE from rules.example.json"
    else
        echo "[entrypoint] WARNING: could not seed $RULES_FILE (read-only or not writable by uid $(id -u))." >&2
        echo "[entrypoint] WARNING: starting server without rules file; RuleEngine will run with no rules." >&2
    fi
fi

exec "$@"
