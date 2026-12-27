/**
 * ServerApiClient — REST client for the Smart Home Web Server
 * (`https://<brokerHost>:5000` by default; scheme configurable in Settings).
 *
 * Endpoints (server/controllers/api_controller.py):
 *   GET    /api/stream            → SSE frames of ServerLogEntry (ServerStreamClient)
 *   GET    /api/logs              → ServerLogEntry[]
 *   POST   /api/cmd               → { status }  (device command dispatch)
 *   POST   /api/clear             → { status }
 *   GET    /api/stats/energy      → EnergyStats
 *   GET    /api/rules             → RuleRecord[]
 *   POST   /api/rules             → { status, rule }
 *   PUT    /api/rules/:id         → { status, rule }
 *   POST   /api/rules/:id/toggle  → { status, rule }
 *   DELETE /api/rules/:id         → { status }
 *   GET    /api/rfid              → RfidCardView[]
 *   POST   /api/rfid              → { status, card }
 *   PUT    /api/rfid/:uid         → { status, card }
 *   DELETE /api/rfid/:uid         → { status }
 *
 * Pure TypeScript (no React/transport imports) so it is unit-testable in Vitest.
 */
import { RfidCardView } from '@repo/contracts';

export const DEFAULT_SERVER_PORT = 8443;
export const LEGACY_HTTP_SERVER_PORT = 5000;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2_097_152; // 2 MiB ceiling against oversized responses
const MAX_ERROR_MESSAGE_LENGTH = 200;

export interface HealthStatusResponse {
  status: string;
}

export interface AuthStatusResponse {
  auth_enabled?: boolean;
  authEnabled?: boolean;
  profile?: string;
}

/** Raw log dict shape served by `GET /api/logs` (server/services/mqtt_service.py). */
export interface ServerLogEntry {
  time?: string;
  ts?: number;
  topic?: string;
  device?: string;
  id?: string | number;
  action?: string;
  success?: boolean | null;
  data?: Record<string, unknown>;
  raw?: string;
}

export interface RuleCondition {
  field: string;
  operator: string;
  value?: unknown;
}

export interface RuleActionInput {
  type: 'command' | 'notify' | 'webhook';
  device?: string;
  id?: number;
  action?: string;
  data?: Record<string, unknown>;
  durationSec?: number;
  offAction?: string;
  message?: string;
  url?: string;
  payload?: Record<string, unknown>;
}

export interface RuleRecord {
  id: string;
  name: string;
  enabled: boolean;
  match: { device: string; id: number | null };
  logic?: 'AND' | 'OR';
  conditions: RuleCondition[];
  actions: RuleActionInput[];
  cooldownSec?: number;
  triggerCount?: number;
  createdAt?: string;
  lastTriggered?: string | null;
}

export type RuleCreateInput = Omit<
  RuleRecord,
  'id' | 'triggerCount' | 'createdAt' | 'lastTriggered'
>;

export interface RfidCardInput {
  uid: string;
  cardName: string;
  ownerName?: string;
  isActive?: boolean;
}

export interface RfidCardPatch {
  cardName?: string;
  ownerName?: string | null;
  isActive?: boolean;
}

export interface ServerStatusResponse {
  status: string;
  message?: string;
}

/**
 * Light energy telemetry served by `GET /api/stats/energy`
 * (server/services/event_db.py `EventDatabase.compute_light_energy_stats`).
 */
export interface EnergyStats {
  /** Width of the analyzed window in hours (e.g. 24). */
  windowHours: number;
  /** Seconds the light was ON inside the window. */
  onSeconds: number;
  /** Total window width in seconds (`windowHours * 3600`). */
  windowSeconds: number;
  /** Percentage of the window the light was ON (0..100, 2 decimals). */
  dutyCyclePercent: number;
  /** Estimated energy consumption in Wh for the window. */
  estimatedWh: number;
  /** Assumed device power draw in Watts used for the estimate. */
  powerWatts: number;
  /** Reconstructed light state: 'ON', 'OFF', or 'UNKNOWN' with no data. */
  lightState: 'ON' | 'OFF' | 'UNKNOWN';
  /** Number of ON/OFF transitions found inside the window. */
  sampleCount: number;
  /** False when the server has no usable LIGHT ON/OFF telemetry at all. */
  hasData: boolean;
}

export interface EnergyStatsParams {
  /** Analysis window length in hours (0 < hours <= 168). */
  hours?: number;
  /** Assumed device power draw in Watts (0 < watts <= 10000). */
  watts?: number;
}

export interface FetchLogsParams {
  device?: string;
  limit?: number;
  offset?: number;
  since?: number | string;
}

/** Typed error carrying the HTTP status and the server-provided message. */
export class ServerApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ServerApiError';
    this.status = status;
  }
}

export interface ServerApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  /**
   * Optional Bearer token for protected write endpoints (Task 4). Attached as
   * `Authorization: Bearer <token>` on every request when non-empty; never
   * echoed in error messages or logs. Empty/undefined keeps requests
   * token-free so zero-auth deployments behave exactly as before.
   */
  authToken?: string;
  /**
   * Phase 5F (Task F3): per-request token source (SecureStore-backed in
   * production). Consulted on EVERY request so rotated secrets are picked up
   * without reconstructing the client. Takes precedence over the static
   * `authToken`. A provider failure fails CLOSED (ServerApiError) instead of
   * silently downgrading to an unauthenticated request.
   */
  authTokenProvider?: () => string | null | Promise<string | null>;
}

export type ServerApiScheme = 'http' | 'https';

function isSafeHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  // Reject whitespace, control chars, userinfo, query/fragment/path/backslash delimiters
  if (/[\s\x00-\x1F\x7F@?#\\/]/.test(host)) return false;
  if (host.startsWith('[')) {
    return /^\[[0-9a-fA-F:.]+\]$/.test(host);
  }
  return /^[a-zA-Z0-9.-]+$/.test(host);
}

/**
 * Builds the REST base URL from the host configured in Settings:
 * trims whitespace, strips any scheme/path/explicit port, and defaults the
 * port to 8443 (matching Docker Compose hardened HTTPS). Empty or unsafe input
 * falls back to loopback so callers never build an invalid/malicious URL.
 */
export function buildServerBaseUrl(
  host: string,
  port: number = DEFAULT_SERVER_PORT,
  scheme: ServerApiScheme = 'https'
): string {
  const raw = (host ?? '').trim();
  const safePort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_SERVER_PORT;
  if (!raw) return `${scheme}://127.0.0.1:${safePort}`;

  const parsed = parseServerUrlInput(raw);
  if (!parsed.host || !isSafeHost(parsed.host)) return `${scheme}://127.0.0.1:${safePort}`;
  return `${scheme}://${parsed.host}:${safePort}`;
}

export interface ParsedServerUrlInput {
  host: string;
  port?: number;
  scheme?: ServerApiScheme;
  invalid?: boolean;
}

/**
 * Parses a pasted "Server URL" input into `{ host, port?, scheme? }` for
 * persistence. Rejects `userinfo@` spoofing, query/fragment/backslash injection,
 * non-http(s) schemes, and preserves explicit ports on IPv6 literals `[::1]:8443`.
 */
export function parseServerUrlInput(raw: string): ParsedServerUrlInput {
  const input = (raw ?? '').trim();
  if (!input) return { host: '' };
  if (/[\x00-\x1F\x7F\s\\]/.test(input)) return { host: '', invalid: true };

  let scheme: ServerApiScheme | undefined;
  let rest = input;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rest);
  if (schemeMatch) {
    const lowerScheme = schemeMatch[1].toLowerCase();
    if (lowerScheme === 'https') scheme = 'https';
    else if (lowerScheme === 'http') scheme = 'http';
    else return { host: '', invalid: true };
    rest = rest.slice(schemeMatch[0].length);
  }

  // Strip path only; query/fragment/userinfo in the authority portion are rejected.
  const slashIdx = rest.indexOf('/');
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (!authority || authority.includes('@') || authority.includes('?') || authority.includes('#')) {
    return { host: '', invalid: true };
  }

  let host = authority;
  let port: number | undefined;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end === -1) return { host: '', invalid: true };
    host = authority.slice(0, end + 1);
    const tail = authority.slice(end + 1);
    if (tail) {
      if (!tail.startsWith(':') || !/^\d+$/.test(tail.slice(1))) {
        return { host: '', invalid: true };
      }
      const parsedPort = parseInt(tail.slice(1), 10);
      if (parsedPort < 1 || parsedPort > 65535) return { host: '', invalid: true };
      port = parsedPort;
    }
  } else {
    const colonIndex = authority.lastIndexOf(':');
    if (colonIndex !== -1) {
      const maybePort = authority.slice(colonIndex + 1);
      if (!/^\d+$/.test(maybePort)) return { host: '', invalid: true };
      const parsedPort = parseInt(maybePort, 10);
      if (parsedPort < 1 || parsedPort > 65535) return { host: '', invalid: true };
      host = authority.slice(0, colonIndex);
      port = parsedPort;
    }
  }

  host = host.trim();
  if (!isSafeHost(host)) return { host: '', invalid: true };

  const result: ParsedServerUrlInput = { host };
  if (port !== undefined) result.port = port;
  if (scheme !== undefined) result.scheme = scheme;
  return result;
}

/** Formats the active endpoint as `<host>:<port>` for Settings display. */
export function formatServerEndpointDisplay(
  config: ServerApiEndpointConfig,
  fallbackHost: string
): string {
  const host = (config.serverHost ?? '').trim() || fallbackHost.trim();
  if (!host) return '';
  return `${host}:${config.serverPort}`;
}

export type ParsedQuickSetup =
  | {
      valid: true;
      host: string;
      port: number;
      scheme: ServerApiScheme;
      token?: string;
    }
  | {
      valid: false;
      reason: 'empty' | 'format' | 'invalid_url' | 'invalid_token';
    };

const MAX_QUICK_SETUP_LENGTH = 2048;
const QUICK_SETUP_TOKEN_PATTERN = /^[\x21-\x7E]{16,256}$/;

/**
 * Parses a 1-paste setup bundle generated by `scripts/switch-mode.ps1 -CopySetup`:
 *   - `smarthome://setup?url=https%3A%2F%2F192.168.1.20%3A8443&token=<token>`
 *   - or JSON `{"url":"https://192.168.1.20:8443","token":"..."}`
 * Validates host/scheme/port strictly via `parseServerUrlInput` and validates
 * non-empty tokens against the same 16..256 printable non-whitespace rule as
 * `ApiTokenSchema`. Never echoes raw token content in errors.
 */
export function parseQuickSetupPayload(raw: string): ParsedQuickSetup {
  const input = (raw ?? '').trim();
  if (!input) return { valid: false, reason: 'empty' };
  if (input.length > MAX_QUICK_SETUP_LENGTH || /[\x00-\x1F\x7F]/.test(input)) {
    return { valid: false, reason: 'format' };
  }

  let rawUrl: string | null = null;
  let rawToken: string | null = null;

  if (/^smarthome:\/\/setup\?/i.test(input)) {
    const queryStr = input.slice(input.indexOf('?') + 1);
    const params = new URLSearchParams(queryStr);
    rawUrl = params.get('url');
    rawToken = params.get('token');
  } else if (input.startsWith('{') && input.endsWith('}')) {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { valid: false, reason: 'format' };
      }
      const record = parsed as Record<string, unknown>;
      rawUrl = typeof record.url === 'string' ? record.url : null;
      rawToken = typeof record.token === 'string' ? record.token : null;
    } catch {
      return { valid: false, reason: 'format' };
    }
  } else {
    return { valid: false, reason: 'format' };
  }

  if (!rawUrl || !rawUrl.trim()) {
    return { valid: false, reason: 'invalid_url' };
  }
  const urlParts = parseServerUrlInput(rawUrl);
  if (urlParts.invalid || !urlParts.host) {
    return { valid: false, reason: 'invalid_url' };
  }

  const scheme: ServerApiScheme = urlParts.scheme ?? 'https';
  const port =
    urlParts.port ?? (scheme === 'http' ? LEGACY_HTTP_SERVER_PORT : DEFAULT_SERVER_PORT);

  const trimmedToken = (rawToken ?? '').trim();
  if (trimmedToken) {
    if (!QUICK_SETUP_TOKEN_PATTERN.test(trimmedToken)) {
      return { valid: false, reason: 'invalid_token' };
    }
    return { valid: true, host: urlParts.host, port, scheme, token: trimmedToken };
  }

  return { valid: true, host: urlParts.host, port, scheme };
}

export interface ServerApiEndpointConfig {
  scheme: ServerApiScheme;
  serverPort: number;
  /** Optional dedicated REST host overriding the MQTT broker host. */
  serverHost?: string;
}

/** Command body for `POST /api/cmd` (server `validate_command_payload` contract). */
export interface ServerCommandPayload {
  device: string;
  id: number;
  action: string;
  data?: Record<string, unknown>;
}

/**
 * Builds the incremental stream endpoint URL (`GET /api/stream`) from the
 * resolved REST base URL. Trailing slashes are tolerated.
 */
export function buildStreamUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/stream`;
}

/**
 * Phase 5F: resolves the REST base URL from stored server API config, falling
 * back to the MQTT broker host when no dedicated server host is configured.
 */
export function resolveServerApiBaseUrl(
  config: ServerApiEndpointConfig,
  fallbackHost: string
): string {
  const host = (config.serverHost ?? '').trim() || fallbackHost.trim();
  return buildServerBaseUrl(host, config.serverPort, config.scheme);
}

export class ServerApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly authToken: string;
  private readonly authTokenProvider?: () => string | null | Promise<string | null>;

  constructor({
    baseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchFn,
    authToken,
    authTokenProvider,
  }: ServerApiClientOptions) {
    if (!baseUrl || typeof baseUrl !== 'string' || !/^https?:\/\//i.test(baseUrl.trim())) {
      throw new ServerApiError('ServerApiClient requires a valid http(s) baseUrl');
    }
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    // Trimmed once at construction; the token only travels in the
    // Authorization header and is never included in errors or logs.
    this.authToken = (authToken ?? '').trim();
    this.authTokenProvider = authTokenProvider;
    // Dependency-injectable fetch so unit tests never hit the network.
    this.fetchFn =
      fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  }

  /**
   * Phase 5F: resolves the Bearer token for ONE request. Provider errors fail
   * closed (no unauthenticated downgrade) and never leak the token.
   */
  private async resolveAuthToken(): Promise<string | null> {
    if (this.authTokenProvider) {
      let resolved: string | null;
      try {
        resolved = await this.authTokenProvider();
      } catch {
        throw new ServerApiError('Failed to resolve auth token');
      }
      const trimmed = (resolved ?? '').trim();
      return trimmed ? trimmed : null;
    }
    return this.authToken || null;
  }

  /**
   * Resolves the current Bearer token for non-fetch transports (the SSE stream
   * client reads it once per connect attempt). Null when unauthenticated.
   */
  async getToken(): Promise<string | null> {
    return this.resolveAuthToken();
  }

  private async request<TResponse>(
    path: string,
    options: { method?: string; body?: unknown } = {}
  ): Promise<TResponse> {
    // Resolve the token BEFORE arming the timeout so provider failures never
    // leak the abort timer.
    const authToken = await this.resolveAuthToken();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // Task 4 + Phase 5F: attach the Bearer token on every request when a
    // token is available (static option or per-request provider).
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if ((error as { name?: string })?.name === 'AbortError') {
        throw new ServerApiError(`Server request timed out after ${this.timeoutMs}ms`);
      }
      throw new ServerApiError(error instanceof Error ? error.message : 'Network request failed');
    }
    clearTimeout(timer);

    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declaredBytes = parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_RESPONSE_BYTES) {
        throw new ServerApiError('Server response exceeded maximum allowed size', response.status);
      }
    }

    const text = await response.text().catch(() => '');
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new ServerApiError('Server response exceeded maximum allowed size', response.status);
    }
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (_) {
        payload = null;
      }
    }

    if (!response.ok) {
      throw new ServerApiError(this.extractErrorMessage(payload, response.status), response.status);
    }
    return payload as TResponse;
  }

  private sanitizeMessage(raw: string): string {
    return raw.replace(/[\x00-\x1F\x7F]/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_LENGTH);
  }

  private extractErrorMessage(payload: unknown, status: number): string {
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      if (typeof record.message === 'string' && record.message.trim()) {
        return this.sanitizeMessage(record.message);
      }
      if (typeof record.error === 'string' && record.error.trim()) {
        return this.sanitizeMessage(record.error);
      }
      const nested = record.error;
      if (nested && typeof nested === 'object') {
        const message = (nested as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) {
          return this.sanitizeMessage(message);
        }
      }
    }
    return `Server request failed (HTTP ${status})`;
  }

  private static buildQuery(params: FetchLogsParams): string {
    const search = new URLSearchParams();
    if (params.device !== undefined && params.device !== '') search.set('device', params.device);
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    if (params.since !== undefined) search.set('since', String(params.since));
    const query = search.toString();
    return query ? `?${query}` : '';
  }

  // ------------------------------------------------------------------
  // Health & Auth Probe (Settings live connection test)
  // ------------------------------------------------------------------
  async checkHealth(): Promise<HealthStatusResponse> {
    return this.request<HealthStatusResponse>('/api/health');
  }

  async checkAuthStatus(): Promise<AuthStatusResponse> {
    return this.request<AuthStatusResponse>('/api/auth/status');
  }

  // ------------------------------------------------------------------
  // Logs
  // ------------------------------------------------------------------
  async fetchLogs(params: FetchLogsParams = {}): Promise<ServerLogEntry[]> {
    const payload = await this.request<ServerLogEntry[]>(
      `/api/logs${ServerApiClient.buildQuery(params)}`
    );
    return Array.isArray(payload) ? payload : [];
  }

  async clearServerLogs(): Promise<ServerStatusResponse> {
    return this.request<ServerStatusResponse>('/api/clear', { method: 'POST' });
  }

  // ------------------------------------------------------------------
  // Command dispatch (POST /api/cmd)
  // ------------------------------------------------------------------

  /**
   * Publishes one device command through the server (the server relays it to
   * `smarthome/cmd` over MQTT). HTTP errors map cleanly onto `ServerApiError`:
   *   200 → { status: 'ok' }
   *   400 → payload validation (message from `validate_command_payload`)
   *   401 → hardened auth rejected the Bearer token
   *   429 → command rate limit hit
   *   503 → MQTT broker not connected on the server side
   */
  async sendCommand(command: ServerCommandPayload): Promise<ServerStatusResponse> {
    return this.request<ServerStatusResponse>('/api/cmd', {
      method: 'POST',
      body: {
        device: command.device,
        id: command.id,
        action: command.action,
        data: command.data ?? {},
      },
    });
  }

  // ------------------------------------------------------------------
  // Energy telemetry
  // ------------------------------------------------------------------
  async getEnergyStats(params: EnergyStatsParams = {}): Promise<EnergyStats> {
    const search = new URLSearchParams();
    if (params.hours !== undefined) search.set('hours', String(params.hours));
    if (params.watts !== undefined) search.set('watts', String(params.watts));
    const query = search.toString();
    return this.request<EnergyStats>(`/api/stats/energy${query ? `?${query}` : ''}`);
  }

  // ------------------------------------------------------------------
  // Rules
  // ------------------------------------------------------------------
  async listRules(): Promise<RuleRecord[]> {
    const payload = await this.request<RuleRecord[]>('/api/rules');
    return Array.isArray(payload) ? payload : [];
  }

  async createRule(rule: RuleCreateInput): Promise<{ status: string; rule: RuleRecord }> {
    return this.request<{ status: string; rule: RuleRecord }>('/api/rules', {
      method: 'POST',
      body: rule,
    });
  }

  async updateRule(
    id: string,
    rule: Partial<RuleCreateInput>
  ): Promise<{ status: string; rule: RuleRecord }> {
    return this.request<{ status: string; rule: RuleRecord }>(
      `/api/rules/${encodeURIComponent(id)}`,
      { method: 'PUT', body: rule }
    );
  }

  async toggleRule(id: string): Promise<{ status: string; rule: RuleRecord }> {
    return this.request<{ status: string; rule: RuleRecord }>(
      `/api/rules/${encodeURIComponent(id)}/toggle`,
      { method: 'POST' }
    );
  }

  async deleteRule(id: string): Promise<ServerStatusResponse> {
    return this.request<ServerStatusResponse>(`/api/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ------------------------------------------------------------------
  // RFID whitelist
  // ------------------------------------------------------------------
  async listRfidCards(): Promise<RfidCardView[]> {
    const payload = await this.request<RfidCardView[]>('/api/rfid');
    return Array.isArray(payload) ? payload : [];
  }

  async addRfidCard(card: RfidCardInput): Promise<{ status: string; card: RfidCardView }> {
    return this.request<{ status: string; card: RfidCardView }>('/api/rfid', {
      method: 'POST',
      body: card,
    });
  }

  async updateRfidCard(
    uid: string,
    patch: RfidCardPatch
  ): Promise<{ status: string; card: RfidCardView }> {
    return this.request<{ status: string; card: RfidCardView }>(
      `/api/rfid/${encodeURIComponent(uid)}`,
      { method: 'PUT', body: patch }
    );
  }

  async deleteRfidCard(uid: string): Promise<ServerStatusResponse> {
    return this.request<ServerStatusResponse>(`/api/rfid/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
    });
  }
}
