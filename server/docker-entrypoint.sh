#!/bin/sh
# Container entrypoint for the Smart Home Web Server.
# Seeds /app/data/rules.json and /app/data/rfid_cards.json from their tracked
# *.example.json files on first startup, so a fresh bind-mounted volume gets
# the example rule set and RFID whitelist instead of empty ones. Runtime
# changes to those files live only on the host volume.
set -e
# Restrict permissions on runtime SQLite DBs / seeded config files (0600/0700).
umask 077

seed_example_file() {
    # $1 = runtime file path, $2 = example file path, $3 = human-readable label
    if [ ! -f "$1" ] && [ -f "$2" ]; then
        # Best-effort seed: if the bind mount (or $1) is not writable by
        # the container user (uid 1000), log a warning and continue. The
        # server tolerates a missing file, so a read-only volume must not
        # crash-loop the container under 'set -e'.
        if cp "$2" "$1" 2>/dev/null; then
            echo "[entrypoint] Seeded $1 from $3"
        else
            echo "[entrypoint] WARNING: could not seed $1 (read-only or not writable by uid $(id -u))." >&2
        fi
    fi
}

RULES_FILE="${RULES_FILE:-/app/data/rules.json}"
seed_example_file "$RULES_FILE" "/app/data/rules.example.json" "rules.example.json"
if [ ! -f "$RULES_FILE" ]; then
    echo "[entrypoint] WARNING: starting server without rules file; RuleEngine will run with no rules." >&2
fi

RFID_FILE="${RFID_FILE:-/app/data/rfid_cards.json}"
seed_example_file "$RFID_FILE" "/app/data/rfid_cards.example.json" "rfid_cards.example.json"
if [ ! -f "$RFID_FILE" ]; then
    echo "[entrypoint] WARNING: starting server without RFID whitelist file; /api/rfid will serve an empty list." >&2
fi

exec "$@"
