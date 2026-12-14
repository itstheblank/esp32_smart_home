#ifndef TLS_CERT_H
#define TLS_CERT_H

// Root CA PEM used by MqttService when SMARTHOME_MQTT_TLS=1 (env
// wt32-eth01-secure). The certificate is distributed out-of-band (certs/ca.crt
// from scripts/gen-certs.sh) and must never be committed: define
// SMARTHOME_CA_PEM in the gitignored src/config.local.h as newline-escaped
// string literals, e.g.
//
//   #define SMARTHOME_CA_PEM "-----BEGIN CERTIFICATE-----\n" \
//       "MIIBszCCAVmgAwIBAgIU...base64-body-lines...\n" \
//       "-----END CERTIFICATE-----\n"
//
// tls_cert.h pulls in config.local.h itself so the define reaches every TLS
// translation unit. The empty fallback keeps default (non-TLS) builds
// compiling; with TLS enabled and an empty CA,
// security_policy::mqtt_tls_config_valid() fails the connection closed.
//
// SNTP clock requirement (Phase 5H review, Medium #1) for wt32-eth01-secure:
// the TLS handshake validates the CA/notBefore/notAfter window against the
// wall clock, so the firmware starts an SNTP client in network_begin_sntp()
// (network.cpp: configTime with pool.ntp.org / time.nist.gov, UTC) and
// MqttService::loop() defers every handshake until
// security_policy::tls_clock_synced() passes — i.e. time(nullptr) >=
// TLS_CLOCK_MIN_EPOCH (2023-11-14T22:13:20Z). A deployment whose network
// blocks outbound UDP/123 never syncs and therefore never connects to the
// broker (MQTT stays fail-closed; everything else keeps running).
#if __has_include("config.local.h")
#include "config.local.h"
#endif

#ifndef SMARTHOME_CA_PEM
#define SMARTHOME_CA_PEM ""
#endif

#endif // TLS_CERT_H
