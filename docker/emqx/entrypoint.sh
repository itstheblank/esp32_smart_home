#!/bin/sh
# =============================================================================
# Smart Home EMQX entrypoint wrapper (Phase 4 — Task 4)
# =============================================================================
# Default (EMQX_AUTH_ENABLED=false or unset):
#   renders the legacy ACL (anonymous allow-all fallback, matching the
#   behaviour of Phases 1-3) and execs the stock EMQX docker entrypoint
#   unchanged, so `docker compose up` and local/classroom demos keep working
#   with zero authentication.
#
# EMQX_AUTH_ENABLED=true (case-insensitive):
#   - requires the per-role passwords (esp32, server) to be configured (fail fast);
#   - forces the hardened security profile (unless the operator explicitly
#     picked a non-legacy profile at runtime) and denies every topic that no
#     ACL rule explicitly allows (EMQX_AUTHORIZATION__NO_MATCH=deny);
#   - generates a password_based/built_in_database authenticator backed by a
#     salted SHA-256 bootstrap file. Plaintext passwords are read from the
#     environment only and are never printed, logged or persisted as-is;
#   - chains to the stock entrypoint.
#
# EMQX_TLS_ENABLED=true (case-insensitive) with certificates mounted into
# /opt/emqx/etc/certs/ (see scripts/gen-certs.sh):
#   - generates /opt/emqx/etc/emqx-tls.hocon with an MQTTS listener on
#     0.0.0.0:8883 presenting the broker certificate. Client certificates
#     stay OPTIONAL in Phase 5A
#     (verify_peer + fail_if_no_peer_cert=false): certs are validated when
#     presented but anonymous/username-only clients still connect. Mutual TLS
#     can be made mandatory in a later phase by flipping that one flag.
#   - Missing cert material only logs a WARNING so the legacy stack keeps
#     booting (identical fail-soft behaviour to the legacy ACL rendering).
#
# EMQX_ETC_DIR overrides the EMQX config directory (default /opt/emqx/etc, as
# in the official image). It exists so the wrapper can be exercised outside a
# container; production behaviour is unchanged.
# =============================================================================
set -eu

ETC_DIR="${EMQX_ETC_DIR:-/opt/emqx/etc}"
TEMPLATE_ACL="$ETC_DIR/acl.conf.template"
ACTIVE_ACL="$ETC_DIR/acl.conf"
AUTH_HOCON="$ETC_DIR/emqx-auth.hocon"
BOOTSTRAP_CSV="$ETC_DIR/emqx-auth-bootstrap.csv"
TLS_HOCON="$ETC_DIR/emqx-tls.hocon"
EMQX_CONF="$ETC_DIR/emqx.conf"
CERTS_DIR="$ETC_DIR/certs"

log() { echo "[smart-home-emqx] $*"; }

# -----------------------------------------------------------------------------
# Toggle-off hygiene (M1): when auth/TLS is disabled on an *existing* container,
# stale generated config from a previous enabled run must be removed too —
# otherwise EMQX keeps loading the old authenticator/listeners after a restart.
# -----------------------------------------------------------------------------
strip_include() {
    # strip_include <comment-marker> <hocon-path>
    # Removes the generated include block (marker comment line + include line)
    # from emqx.conf. No-op when emqx.conf or the include is absent.
    marker="$1"
    hocon="$2"
    [ -f "$EMQX_CONF" ] || return 0
    grep -qs "$hocon" "$EMQX_CONF" || return 0
    sed -e "\\|^## $marker|d" -e "\\|include \"$hocon\"|d" \
        "$EMQX_CONF" > "$EMQX_CONF.tmp"
    mv "$EMQX_CONF.tmp" "$EMQX_CONF"
    if [ "$(id -u)" = "0" ]; then
        chown emqx:emqx "$EMQX_CONF" 2>/dev/null || true
    fi
}

clear_auth_state() {
    rm -f "$AUTH_HOCON" "$BOOTSTRAP_CSV"
    strip_include "Smart Home password authentication" "$AUTH_HOCON"
}

clear_tls_state() {
    rm -f "$TLS_HOCON"
    strip_include "Smart Home TLS listeners" "$TLS_HOCON"
}

# -----------------------------------------------------------------------------
# Render the active ACL file from the tracked template.
#   legacy   -> drop the scoped block + final deny-all, allow everyone.
#   hardened -> keep the scoped block + final deny-all.
# -----------------------------------------------------------------------------
render_acl() {
    profile="$1"
    if [ ! -f "$TEMPLATE_ACL" ]; then
        log "WARNING: $TEMPLATE_ACL missing; leaving $ACTIVE_ACL untouched."
        return 0
    fi
    case "$profile" in
        hardened)
            sed -e '/{allow, {security_profile, legacy}}\./d' \
                "$TEMPLATE_ACL" > "$ACTIVE_ACL.tmp"
            ;;
        *)
            sed \
                -e '/SMART-HOME SCOPED ACL/,/END SCOPED ACL/d' \
                -e '/HARDENED FALLBACK/,/END HARDENED FALLBACK/d' \
                -e 's/{allow, {security_profile, legacy}}\.$/{allow, all}./' \
                "$TEMPLATE_ACL" > "$ACTIVE_ACL.tmp"
            ;;
    esac
    mv "$ACTIVE_ACL.tmp" "$ACTIVE_ACL"
    # The EMQX node runs as the unprivileged "emqx" user while this wrapper
    # runs as root: the rendered ACL must stay world-readable (the auth branch
    # sets umask 077, which would otherwise leave a root-owned 0600 file).
    chmod 0644 "$ACTIVE_ACL"
    if [ "$(id -u)" = "0" ]; then
        chown emqx:emqx "$ACTIVE_ACL" 2>/dev/null || true
    fi
    log "ACL profile '$profile' rendered to $ACTIVE_ACL"
}

# Print one CSV bootstrap line: user_id, sha256(password + salt), salt, super.
# The plaintext password ($2) is never echoed or written to the file itself.
bootstrap_line() {
    salt="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    hash="$(printf '%s%s' "$2" "$salt" | sha256sum | awk '{print $1}')"
    printf '%s,%s,%s,%s\n' "$1" "$hash" "$salt" "$3"
}

SECURITY_PROFILE="${EMQX_SECURITY_PROFILE:-legacy}"
AUTH_ENABLED="$(echo "${EMQX_AUTH_ENABLED:-false}" | tr '[:upper:]' '[:lower:]')"

if [ "$AUTH_ENABLED" = "true" ]; then
    # Force the hardened profile unless explicitly overridden to another
    # non-legacy value at runtime.
    if [ "$SECURITY_PROFILE" = "legacy" ]; then
        SECURITY_PROFILE="hardened"
        export EMQX_SECURITY_PROFILE="hardened"
    fi

    # Deny every topic no ACL rule explicitly allows (hardened default).
    export EMQX_AUTHORIZATION__NO_MATCH="deny"

    # EMQX Enterprise 6.2.4 refuses to start with the default Erlang cookie
    # when EMQX_SECURITY_PROFILE=hardened. Generate a 32-byte hex cookie if
    # unset and write `node.cookie` into the 0600 auth HOCON so BOTH the EMQX
    # node and `emqx ctl status` (HEALTHCHECK) read the exact same cookie.
    NODE_COOKIE="${EMQX_NODE__COOKIE:-}"
    if [ -z "$NODE_COOKIE" ]; then
        NODE_COOKIE="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
        unset EMQX_NODE__COOKIE
    fi

    # Fail fast with a clear message when auth is requested without secrets.
    if [ -z "${EMQX_ESP32_PASSWORD:-}" ] \
        || [ -z "${EMQX_SERVER_PASSWORD:-}" ]; then
        echo "[smart-home-emqx] ERROR: EMQX_AUTH_ENABLED=true requires non-empty" >&2
        echo "[smart-home-emqx] ERROR: EMQX_ESP32_PASSWORD and EMQX_SERVER_PASSWORD." >&2
        exit 1
    fi

    # Build the hashed bootstrap file (header + one line per role). Only the
    # salted SHA-256 hashes reach disk; passwords stay in the environment.
    umask 077
    {
        echo "user_id,password_hash,salt,is_superuser"
        bootstrap_line "esp32" "$EMQX_ESP32_PASSWORD" "false"
        # Phase 5B Task B1: never bootstrap any role as superuser — the scoped
        # ACL already grants `server` full `smarthome/#` and a superuser would
        # bypass ACL evaluation entirely (E8).
        bootstrap_line "server" "$EMQX_SERVER_PASSWORD" "false"
    } > "$BOOTSTRAP_CSV"

    cat > "$AUTH_HOCON" <<EOF
## Generated by docker/emqx/entrypoint.sh (Task 4). Do not commit secrets.
node.cookie = "$NODE_COOKIE"
authentication = [
  {
    enable = true
    mechanism = password_based
    backend = built_in_database
    user_id_type = username
    bootstrap_file = "$BOOTSTRAP_CSV"
    # The bootstrap CSV carries 4 columns (user_id,password_hash,salt,
    # is_superuser): without an explicit bootstrap_type EMQX defaults to
    # "plain" and fails to parse the hashed rows.
    bootstrap_type = hash
    password_hash_algorithm {
      name = sha256
      salt_position = suffix
    }
  }
]
EOF

    # Chain the generated authenticator into the EMQX root config (idempotent).
    if ! grep -qs "$AUTH_HOCON" "$EMQX_CONF"; then
        printf '\n## Smart Home password authentication (docker/emqx/entrypoint.sh)\ninclude "%s"\n' \
            "$AUTH_HOCON" >> "$EMQX_CONF"
    fi

    # Keep the secret-derived files owner-readable only, whatever uid runs us.
    if [ "$(id -u)" = "0" ]; then
        chown emqx:emqx "$BOOTSTRAP_CSV" "$AUTH_HOCON" 2>/dev/null || true
    fi

    log "MQTT authentication ENABLED (users: esp32, server; only hashed secrets on disk)."
else
    if [ "$SECURITY_PROFILE" = "hardened" ]; then
        echo "[smart-home-emqx] ERROR: EMQX_SECURITY_PROFILE=hardened cannot run with EMQX_AUTH_ENABLED=false." >&2
        echo "[smart-home-emqx] ERROR: Enable auth or explicitly opt out with EMQX_SECURITY_PROFILE=legacy." >&2
        exit 1
    fi
    # Toggle-off hygiene: an auth-enabled -> disabled switch on an existing
    # container must not leave the authenticator (or its hashed bootstrap
    # secrets) behind.
    clear_auth_state
    log "MQTT authentication disabled (EMQX_AUTH_ENABLED=false): anonymous access allowed."
fi

# -----------------------------------------------------------------------------
# TLS listener (Phase 5A — Task A2): MQTTS on 0.0.0.0:8883, driven by
# EMQX_TLS_ENABLED + mounted certificate files.
# -----------------------------------------------------------------------------
TLS_ENABLED="$(echo "${EMQX_TLS_ENABLED:-false}" | tr '[:upper:]' '[:lower:]')"

if [ "$TLS_ENABLED" = "true" ]; then
    if [ -f "$CERTS_DIR/broker.crt" ] && [ -r "$CERTS_DIR/broker.crt" ] && [ -s "$CERTS_DIR/broker.crt" ] \
        && [ -f "$CERTS_DIR/broker.key" ] && [ -r "$CERTS_DIR/broker.key" ] && [ -s "$CERTS_DIR/broker.key" ] \
        && [ -f "$CERTS_DIR/ca.crt" ] && [ -r "$CERTS_DIR/ca.crt" ] && [ -s "$CERTS_DIR/ca.crt" ]; then
        cat > "$TLS_HOCON" <<EOF
## Generated by docker/emqx/entrypoint.sh (Phase 5A Task A2). Do not edit by hand.
## Client certificates stay OPTIONAL (Phase 5A): verify_peer validates certs
## that clients choose to present while fail_if_no_peer_cert=false keeps
## anonymous/username-only clients working. Flip fail_if_no_peer_cert to true
## when mutual TLS becomes mandatory in a later phase.
listeners.ssl.default {
  bind = "0.0.0.0:8883"
  ssl_options {
    cacertfile = "$CERTS_DIR/ca.crt"
    certfile = "$CERTS_DIR/broker.crt"
    keyfile = "$CERTS_DIR/broker.key"
    versions = ["tlsv1.3", "tlsv1.2"]
    verify = verify_peer
    fail_if_no_peer_cert = false
  }
}
EOF

        # Hardened profile with TLS enabled: disable plaintext TCP (1883) and
        # unused plaintext WebSocket (8083) listeners so credentials never cross
        # the wire unencrypted.
        if [ "$SECURITY_PROFILE" = "hardened" ]; then
            export EMQX_LISTENERS__TCP__DEFAULT__ENABLE=false
            export EMQX_LISTENERS__WS__DEFAULT__ENABLE=false
        fi

        # Chain the generated TLS listeners into the EMQX root config
        # (idempotent, same guard as the auth include above).
        if ! grep -qs "$TLS_HOCON" "$EMQX_CONF"; then
            printf '\n## Smart Home TLS listeners (docker/emqx/entrypoint.sh)\ninclude "%s"\n' \
                "$TLS_HOCON" >> "$EMQX_CONF"
        fi

        # The HOCON only carries file paths (no secrets), so it stays
        # world-readable for the unprivileged "emqx" user that runs the node.
        chmod 0644 "$TLS_HOCON"
        if [ "$(id -u)" = "0" ]; then
            chown emqx:emqx "$TLS_HOCON" 2>/dev/null || true
        fi

        log "TLS listener ENABLED (mqtts://0.0.0.0:8883; client certs optional)."
    else
        # Fail-soft must also mean state-clean: stale listeners from a
        # previous enabled run would reference the (now missing) cert files.
        clear_tls_state
        if [ "$SECURITY_PROFILE" = "hardened" ]; then
            echo "[smart-home-emqx] ERROR: EMQX_SECURITY_PROFILE=hardened with EMQX_TLS_ENABLED=true requires readable broker.crt, broker.key, and ca.crt under $CERTS_DIR." >&2
            echo "[smart-home-emqx] ERROR: Run scripts/gen-certs.sh before starting the hardened stack." >&2
            exit 1
        fi
        log "WARNING: EMQX_TLS_ENABLED=true but $CERTS_DIR/broker.crt, $CERTS_DIR/broker.key or $CERTS_DIR/ca.crt is missing; TLS listeners NOT enabled. Run scripts/gen-certs.sh and keep the compose cert mounts."
    fi
else
    # Toggle-off hygiene: switching EMQX_TLS_ENABLED=true -> false on an
    # existing container must actually disable the TLS listeners.
    clear_tls_state
    log "TLS listeners disabled (EMQX_TLS_ENABLED=false)."
fi

render_acl "$SECURITY_PROFILE"

exec /usr/bin/docker-entrypoint.sh "$@"
