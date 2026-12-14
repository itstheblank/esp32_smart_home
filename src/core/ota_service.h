#ifndef OTA_SERVICE_H
#define OTA_SERVICE_H

/**
 * Configure Wi-Fi OTA hostname and optional password.
 * Initialization of ArduinoOTA is deferred until Wi-Fi connects.
 */
void ota_begin(const char *hostname, const char *password);

/**
 * Start ArduinoOTA once Wi-Fi is connected and poll incoming OTA requests.
 */
void ota_loop(bool wifiConnected);

#endif // OTA_SERVICE_H
