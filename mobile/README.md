# ESP32 Smart Home — Mobile (`mobile/`)

React Native / Expo (SDK 58) monorepo: `mobile_app/` + workspace packages
(`@repo/contracts`, `@repo/validators`, `@repo/design-tokens`). Package manager:
**pnpm** (run all commands from this `mobile/` directory).

```bash
pnpm install          # bootstrap workspace
pnpm test             # Vitest (headless-first: pure services, no device needed)
pnpm lint             # ESLint 9 (expo config + import-boundary rules)
pnpm validate:contract
pnpm check:all
```

---

## MQTT over secure WebSockets (WSS) — Phase 5F (Task F2)

The app talks to EMQX via **paho-mqtt JS** over a WebSocket:

|             | Plain (legacy)               | Secure (default since Phase 5F)                          |
| ----------- | ---------------------------- | -------------------------------------------------------- |
| URL         | `ws://<broker-ip>:8083/mqtt` | `wss://<broker-ip>:8084/mqtt`                            |
| App default | —                            | **`DEFAULT_BROKER_CONFIG`: port `8084`, `useSsl: true`** |

Credentials (EMQX username/password) are stored as follows:

- **Username** — non-secret, persisted in AsyncStorage as part of
  `MQTT_BROKER_CONFIG`.
- **Password** — **never** persisted in AsyncStorage. It lives in
  **SecureStore** (iOS Keychain / Android Keystore with
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY`) under the stable ref
  `sm_mqtt_password`; the config only carries the ref (`passwordRef`).
  `MqttContext` resolves it at connect time and passes
  `client.connect({ userName, password, useSSL, ... })`. Both keys are
  omitted (never empty strings) when no credentials are configured, so
  zero-auth deployments keep working.
- **Legacy migration** — a one-time idempotent migration
  (`migrateSecretsToSecureStorage()` in `src/services/appStorage.ts`) moves any
  plaintext legacy secrets into SecureStore on boot and rewrites AsyncStorage to
  hold only refs. On **web** SecureStore is unavailable; the adapter falls back
  to `window.localStorage` with an explicit demo-only console warning.

### How WSS certificate validation works with paho-mqtt JS

paho-mqtt JS does **not** implement TLS itself — it opens a standard WebSocket
and delegates all certificate validation to the platform network stack (browser
WebSocket API on web, OkHttp/NSURLSession on Android/iOS). Consequences:

1. **System-trusted CAs work automatically — including Expo Go.**
   Any certificate signed by a CA already trusted by the OS/browser (Let's
   Encrypt, ZeroSSL, corporate roots in the OS trust store…) validates with no
   app-side configuration. A LAN deployment with a public hostname +
   Let's Encrypt cert therefore works in Expo Go out of the box.

2. **Private / self-signed CA certificates are NOT supported in the JS layer.**
   paho-mqtt exposes no hook to install a custom CA or pin certificates. Your
   options, in order of preference:
   - Use a **publicly trusted certificate** (e.g. Let's Encrypt + a LAN DNS name
     like `broker.home.example.com` pointed at the broker's LAN IP).
   - **Install the private CA into the OS trust store** of every device that
     should connect (Android: Settings → Security → Install a certificate; iOS:
     profile install + full trust). After that, the platform WebSocket stack
     validates `wss://` against it automatically — no code change.
   - If per-app **certificate pinning** is a hard requirement, paho-mqtt cannot
     do it: follow up with a native MQTT module (e.g. `react-native-mqtt`) in a
     custom dev build (not Expo Go).

3. **Hostname mismatch fails closed** — the platform rejects certificates whose
   CN/SAN does not match the broker hostname you typed in Settings.

### EMQX listener setup (matching the defaults)

The docker-compose EMQX in this repo exposes the secure listener on **`8443`
(TLS) → broker port 8084**; see `docker-compose.yml` and
`docs/security/` (Phase 5A/5B PKI bootstrap) at the repository root for
certificate generation and the hardened EMQX defaults.

---

## Server REST API + Bearer auth (Phase 5F — Task F3)

`ServerApiClient` (`src/services/serverApiClient.ts`) is the single REST client
for the Smart Home web server:

- **Base URL scheme**: `buildServerBaseUrl` defaults to **`https`** and supports
  switching to `http` for local-only debugging (scheme stored in
  `SMARTHOME_SERVER_API_CFG` in AsyncStorage; port defaults to 5000).
- **Bearer token**: resolved **per request** from a SecureStore-backed provider
  (`sm_server_api_token`); attached as `Authorization: Bearer <token>` on every
  call when present, omitted entirely when not (zero-auth deployments behave as
  before). The token is never persisted in AsyncStorage and never echoed in
  error messages.
- **Cold-Join hydration** (`src/services/coldJoinHydrator.ts`) goes through the
  same client: transient network failures still fail open (empty snapshot), but
  an HTTP **401** now surfaces as an explicit "auth required" state instead of
  silently rendering empty data.

Configure both in **Settings → Server REST API**: server URL/scheme and a masked
API-token field (write-only; stored in SecureStore).
