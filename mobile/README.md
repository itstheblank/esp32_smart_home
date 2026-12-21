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

## Server transport: SSE + REST over HTTPS (post WSS→SSE migration)

The app no longer opens an MQTT/WSS connection to EMQX. Since the WSS→SSE
migration it talks **only to the Python Smart Home server** over HTTPS:

|            | Transport                                            | Purpose                                          |
| ---------- | ---------------------------------------------------- | ------------------------------------------------ |
| Telemetry  | **SSE** — `GET /api/stream` (`ServerStreamClient` + `SseFrameParser`) | Live `smarthome/logs`/`smarthome/cmd` frames relayed by the server |
| Commands   | **REST** — `POST /api/cmd` (`ServerApiClient.sendCommand`)           | JSON command published by the server onto `smarthome/cmd` |
| Scheme     | **HTTPS** (docker hardened default publishes the web listener on **`:8443`**; the code-level fallback port is 5000) | TLS with the internal CA or a publicly trusted cert |

- **Auth**: every call carries `Authorization: Bearer <token>`; the token lives
  in SecureStore (`sm_server_api_token`), never in AsyncStorage.
- **No broker credentials**: the retired WSS fields (port, path, SSL switch,
  per-broker MQTT username/password) are stripped by a one-time cleanup
  migration (`appStorage.ts`) on pre-SSE installs; the `sm_mqtt_password`
  SecureStore key is retired as well.
- **Cold-join hydration** (`src/services/coldJoinHydrator.ts`) still goes
  through the same authenticated client: transient network failures fail open
  (empty snapshot), an HTTP **401** surfaces as an explicit "auth required"
  state.

### How HTTPS/SSE certificate validation works in Expo

The SSE client (XHR/fetch-based `ServerStreamClient`) does **not** implement
TLS itself — it delegates certificate validation to the platform network stack
(OkHttp/NSURLSession on Android/iOS, browser fetch on web). Consequences:

1. **System-trusted CAs work automatically — including Expo Go.**
   Any certificate signed by a CA already trusted by the OS/browser (Let's
   Encrypt, ZeroSSL, corporate roots in the OS trust store…) validates with no
   app-side configuration. A LAN deployment with a public hostname +
   Let's Encrypt cert on the server works in Expo Go out of the box.

2. **Private / self-signed CA certificates are NOT supported in the JS layer.**
   There is no JS-level hook to install a custom CA or pin certificates. Your
   options, in order of preference:
   - Use a **publicly trusted certificate** (e.g. Let's Encrypt + a LAN DNS name
     like `server.home.example.com` pointed at the server's LAN IP) for the
     HTTPS listener on `:8443`.
   - **Install the private CA (`certs/ca.crt`) into the OS trust store** of every
     device that should connect (Android: Settings → Security → Install a
     certificate; iOS: profile install + full trust). After that, the platform
     network stack validates the server's HTTPS/SSE certificate against it
     automatically — no code change (see threat model [R4](../docs/security/threat-model.md)).
   - If per-app **certificate pinning** is a hard requirement, it cannot be done
     from JS: use a custom dev/production build with a native networking layer
     (not Expo Go).

3. **Hostname mismatch fails closed** — the platform rejects certificates whose
   CN/SAN does not match the server hostname you typed in Settings.

### Server listener setup (matching the defaults)

The docker-compose web server in this repo publishes its TLS listener on
**`8443`** (native `http.server` + `ssl`, `WEB_TLS_CERT`/`WEB_TLS_KEY`); see
`docker-compose.yml` and `docs/security/` (Phase 5A/5B PKI bootstrap) at the
repository root for certificate generation and the hardened defaults. EMQX
keeps only the **MQTTS `8883`** listener for its two remaining clients (ESP32
and the Python server).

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
