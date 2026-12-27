#!/usr/bin/env bash
# =============================================================================
# Phase 5A (Task A1) — local PKI bootstrap for the Smart Home stack
# =============================================================================
# Generates a private root CA plus the leaf certificates for every TLS
# endpoint of the stack. Dependency: openssl only, so CI and classroom
# machines can regenerate everything with a single command.
#
#   ca.key / ca.crt          Root CA (4096-bit RSA), CN=SmartHome Root CA, 10 years
#   server.key / server.crt  Python web server (SANs localhost,
#                            smart-home-server.local, 127.0.0.1, + LAN IP)
#   broker.key / broker.crt  EMQX broker (SANs broker.smart-home.local,
#                            broker, smart-home-emqx, localhost, 127.0.0.1,
#                            + LAN IP) for MQTTS :8883
#   esp32.key / esp32.crt    ESP32 client cert for a later mutual-TLS phase
#   README.md                which component needs which file
#
# Usage:
#   scripts/gen-certs.sh [--out-dir <dir>] [--reuse-ca] [<lan-ip[,ip2,...]>]
#
#     <lan-ip>     optional IPv4 or comma-separated IPv4 list (e.g.
#                  192.168.1.20 or 192.168.1.20,192.168.137.1) added to server
#                  and broker cert SANs so phones & ESP32 on Wi-Fi/Hotspot trust
#                  the stack
#     --reuse-ca   keep existing ca.key/ca.crt when present and only re-issue
#                  leaf certs (avoids re-installing ca.crt on phones & ESP32
#                  when switching demo Wi-Fi networks)
#     --out-dir    output directory (default: <repo>/certs, which is gitignored)
#
# Private keys are written unencrypted (headless-friendly) but chmod 0600 and
# the whole certs/ directory is gitignored. Never commit or ship *.key files.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OUT_DIR=""
LAN_IP=""
REUSE_CA="false"

log() { echo "[gen-certs] $*"; }
die() { echo "[gen-certs] ERROR: $*" >&2; exit 1; }

usage() {
    cat <<'USAGE'
Usage: scripts/gen-certs.sh [--out-dir <dir>] [--reuse-ca] [<lan-ip[,ip2,...]>]

  <lan-ip>     optional IPv4 or comma-separated IPv4 list added to cert SANs
  --reuse-ca   preserve existing ca.key/ca.crt and re-sign only leaf certs
  --out-dir    output directory (default: <repo>/certs)
USAGE
}

while [ $# -gt 0 ]; do
    case "$1" in
        --out-dir)
            [ $# -ge 2 ] || die "--out-dir requires a value"
            OUT_DIR="$2"
            shift 2
            ;;
        --out-dir=*)
            OUT_DIR="${1#*=}"
            shift
            ;;
        --reuse-ca)
            REUSE_CA="true"
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        --)
            shift
            break
            ;;
        -*)
            die "unknown option: $1 (see --help)"
            ;;
        *)
            if [ -z "$LAN_IP" ]; then
                LAN_IP="$1"
            else
                die "unexpected extra argument: $1"
            fi
            shift
            ;;
    esac
done

OUT_DIR="${OUT_DIR:-$REPO_ROOT/certs}"

validate_ipv4() {
    local ip="$1" octet
    [[ "$ip" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || return 1
    local IFS='.'
    read -r -a octets <<<"$ip"
    for octet in "${octets[@]}"; do
        [ "$((10#$octet))" -le 255 ] || return 1
    done
}

LAN_IPS=()
if [ -n "$LAN_IP" ]; then
    IFS=',' read -r -a raw_ips <<<"$LAN_IP"
    for raw_ip in "${raw_ips[@]}"; do
        [ -n "$raw_ip" ] || die "LAN argument '$LAN_IP' contains an empty IPv4 entry"
        validate_ipv4 "$raw_ip" || die "LAN argument '$raw_ip' is not a valid IPv4 address"
        if [ "$raw_ip" = "127.0.0.1" ]; then
            continue
        fi
        duplicate="false"
        for existing_ip in "${LAN_IPS[@]+"${LAN_IPS[@]}"}"; do
            if [ "$existing_ip" = "$raw_ip" ]; then
                duplicate="true"
                break
            fi
        done
        if [ "$duplicate" = "false" ]; then
            LAN_IPS+=("$raw_ip")
        fi
    done
fi

# -----------------------------------------------------------------------------
# Safety guard: Docker creates a *directory* on the host whenever a bind-mount
# source file does not exist yet (e.g. a previous `docker compose up` before
# certs/ was generated). Writing through such a path would surface as a
# confusing openssl error, so fail fast with remediation instead.
# -----------------------------------------------------------------------------
for target in \
    "$OUT_DIR/ca.key" "$OUT_DIR/ca.crt" "$OUT_DIR/ca.srl" \
    "$OUT_DIR/server.key" "$OUT_DIR/server.crt" \
    "$OUT_DIR/broker.key" "$OUT_DIR/broker.crt" \
    "$OUT_DIR/esp32.key" "$OUT_DIR/esp32.crt" \
    "$OUT_DIR/README.md"; do
    if [ -d "$target" ]; then
        die "$target exists as a directory (a Docker bind-mount artifact from a previous 'docker compose up' without certs?). Remove it ('rm -rf') and re-run."
    fi
done

mkdir -p "$OUT_DIR"
umask 077

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
ERR_FILE="$WORK_DIR/openssl.err"

# N1: never swallow openssl stderr behind 2>/dev/null. Normal chatter (e.g.
# genrsa progress dots) stays out of the way, but when a command fails its
# stderr is replayed so the root cause reaches the operator.
run_openssl() {
    if ! "$@" 2>"$ERR_FILE"; then
        sed 's/^/[openssl] /' "$ERR_FILE" >&2
        die "openssl command failed: $*"
    fi
}

log "Output directory: $OUT_DIR"

# -----------------------------------------------------------------------------
# 1. Root CA: 4096-bit RSA, 10 years, CN=SmartHome Root CA
#    When --reuse-ca is passed and a valid ca.key + ca.crt pair already exists,
#    preserve it so phones & ESP32 devices keep trusting the same CA across
#    Wi-Fi venue switches.
# -----------------------------------------------------------------------------
if [ "$REUSE_CA" = "true" ] && [ -s "$OUT_DIR/ca.key" ] && [ -s "$OUT_DIR/ca.crt" ]; then
    run_openssl openssl x509 -in "$OUT_DIR/ca.crt" -noout
    run_openssl openssl rsa -in "$OUT_DIR/ca.key" -check -noout >/dev/null
    log "Reusing existing root CA at $OUT_DIR/ca.crt (zero CA churn)."
else
    log "Generating root CA (CN=SmartHome Root CA, 4096-bit RSA, 10 years)..."
    run_openssl openssl genrsa -out "$OUT_DIR/ca.key" 4096
    run_openssl openssl req -x509 -new -key "$OUT_DIR/ca.key" -sha256 -days 3650 \
        -subj "/CN=SmartHome Root CA" \
        -addext "basicConstraints=critical,CA:TRUE" \
        -addext "keyUsage=critical,keyCertSign,cRLSign" \
        -out "$OUT_DIR/ca.crt"
fi

issue_leaf() {
    # issue_leaf <name> <cn> <sans> <eku>
    local name="$1" cn="$2" sans="$3" eku="$4"
    log "Issuing $name certificate (CN=$cn)..."
    run_openssl openssl genrsa -out "$OUT_DIR/$name.key" 2048
    run_openssl openssl req -new -key "$OUT_DIR/$name.key" -sha256 -subj "/CN=$cn" \
        -out "$WORK_DIR/$name.csr"
    cat >"$WORK_DIR/$name.ext" <<EXT
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=$eku
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
subjectAltName=$sans
EXT
    run_openssl openssl x509 -req -in "$WORK_DIR/$name.csr" \
        -CA "$OUT_DIR/ca.crt" -CAkey "$OUT_DIR/ca.key" \
        -CAserial "$OUT_DIR/ca.srl" -CAcreateserial \
        -days 825 -sha256 -extfile "$WORK_DIR/$name.ext" \
        -out "$OUT_DIR/$name.crt"
}

SERVER_SANS="DNS:localhost,DNS:smart-home-server.local,IP:127.0.0.1"
# Phase E review C1: docker-compose points the web server at MQTT_BROKER=broker
# (the compose service name; container_name smart-home-emqx resolves too), so
# the broker leaf must carry those DNS SANs or paho's hostname verification
# fails on every mqtts:// connection. localhost covers loopback probes and
# the optional LAN IPs cover direct Wi-Fi / Hotspot access from ESP32 & mobile.
BROKER_SANS="DNS:broker.smart-home.local,DNS:broker,DNS:smart-home-emqx,DNS:localhost,IP:127.0.0.1"
for ip in "${LAN_IPS[@]+"${LAN_IPS[@]}"}"; do
    SERVER_SANS="$SERVER_SANS,IP:$ip"
    BROKER_SANS="$BROKER_SANS,IP:$ip"
done

# 2. Server certificate (browser/mobile HTTPS against the Python server)
issue_leaf server "smart-home-server.local" "$SERVER_SANS" "serverAuth"
# 3. Broker certificate (mqtts :8883)
issue_leaf broker "broker.smart-home.local" "$BROKER_SANS" "serverAuth"
# 4. ESP32 client certificate (optional mutual-TLS follow-up)
issue_leaf esp32 "esp32.smart-home.local" "DNS:esp32.smart-home.local" "clientAuth"

# -----------------------------------------------------------------------------
# 5. README with distribution instructions
# -----------------------------------------------------------------------------
cat >"$OUT_DIR/README.md" <<'README'
# TLS Certificates (auto-generated by `scripts/gen-certs.sh`)

Everything in this directory is **gitignored** — never commit private keys.

Regenerate from the repository root:

    scripts/gen-certs.sh                              # default: <repo>/certs
    scripts/gen-certs.sh 192.168.1.20                 # add your LAN IP to cert SANs
    scripts/gen-certs.sh --reuse-ca 192.168.1.20      # keep existing ca.crt, re-sign leaves only
    scripts/gen-certs.sh --reuse-ca 192.168.1.20,192.168.137.1  # Wi-Fi + Hotspot SANs
    scripts/gen-certs.sh --out-dir /tmp/pki

## Who needs which file

| Component      | Files needed                            | Where used                                                            |
| -------------- | --------------------------------------- | --------------------------------------------------------------------- |
| ESP32 firmware | `ca.crt` only                           | `WiFiClientSecure.setCACert()` for mqtts://:8883                      |
| EMQX broker    | `broker.crt` + `broker.key` + `ca.crt`  | mounted read-only into `/opt/emqx/etc/certs/` (docker-compose.yml)    |
| Python server  | `server.crt` + `server.key` + `ca.crt`  | HTTPS listener; `ca.crt` also as `MQTT_TLS_CA` for mqtts://           |
| Mobile app     | `ca.crt` only                           | install as trusted CA for https (or use a trusted CA)                 |

## Distribution rules

- `ca.crt` is the only PUBLIC root file: the firmware and the mobile app need
  nothing else from this directory.
- `*.key` files are PRIVATE and must stay on the machine that runs the
  matching component (`server.key` on the server host, `broker.key` on the
  broker host). The firmware embeds only `ca.crt`.
- Regenerating the CA invalidates every leaf certificate: re-run the script
  and redistribute `ca.crt` to all firmware/mobile devices afterwards.

## File permissions: the container UID 1000

The EMQX container runs as the unprivileged user `emqx` (UID/GID 1000), and
`broker.key` is written `chmod 0600`. The read-only bind mount therefore only
works if the host file is owned by UID 1000: if your host account has a
different UID (check with `id -u`), fix it after generating — otherwise the
broker cannot load its TLS key and the mqtts listener fails:

    sudo chown 1000:1000 certs/broker.key   # or run gen-certs.sh as UID 1000
README

chmod 0600 "$OUT_DIR/ca.key" "$OUT_DIR/server.key" "$OUT_DIR/broker.key" "$OUT_DIR/esp32.key"
chmod 0644 "$OUT_DIR/ca.crt" "$OUT_DIR/server.crt" "$OUT_DIR/broker.crt" "$OUT_DIR/esp32.crt" "$OUT_DIR/README.md"
if [ -f "$OUT_DIR/ca.srl" ]; then
    chmod 0644 "$OUT_DIR/ca.srl"
fi

# -----------------------------------------------------------------------------
# 6. Self-check: every leaf must chain to the fresh CA (fail loudly otherwise)
# -----------------------------------------------------------------------------
openssl verify -CAfile "$OUT_DIR/ca.crt" \
    "$OUT_DIR/server.crt" "$OUT_DIR/broker.crt" "$OUT_DIR/esp32.crt" >/dev/null ||
    die "generated certificates failed to verify against the new CA"

log "Done. server.crt, broker.crt and esp32.crt verify against ca.crt."
log "Private keys are chmod 0600; certs/ is gitignored — never commit or ship *.key files."
