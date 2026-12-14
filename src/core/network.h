#ifndef NETWORK_H
#define NETWORK_H

#include <Arduino.h>

void network_begin(const char *ssid, const char *password);
void network_loop();
bool network_connected();
// True once SNTP has synced the wall clock (security_policy::tls_clock_synced).
// Only used by the TLS transport (MqttService defers its handshake until this
// passes); plain builds compile it too but never call it.
bool network_time_synced();

#endif // NETWORK_H
