/**
 * ServerApiClient — REST client for the Smart Home Web Server
 * (`http://<brokerHost>:5000`).
 *
 * Endpoints (server/controllers/api_controller.py):
 *   GET    /api/logs              → ServerLogEntry[]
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
 * Pure TypeScript (no React/MQTT imports) so it is unit-testable in Vitest.
 */
import { RfidCardView } from '@repo/contracts';

export const DEFAULT_SERVER_PORT = 5000;
const DEFAULT_TIMEOUT_MS = 8000;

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
}

/**
 * Builds the REST base URL from the MQTT broker host configured in Settings:
 * trims whitespace, strips any scheme/path/explicit port, and defaults the
 * port to 5000. Empty input falls back to the loopback address so callers
 * never build an invalid URL.
 */
export function buildServerBaseUrl(host: string, port: number = DEFAULT_SERVER_PORT): string {
  const raw = (host ?? '').trim();
  if (!raw) return `http://127.0.0.1:${port}`;

  let hostPart = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  hostPart = hostPart.split('/')[0];

  // Bracketed IPv6 literal: keep the brackets, drop any trailing port.
  if (hostPart.startsWith('[')) {
    const end = hostPart.indexOf(']');
    if (end !== -1) hostPart = hostPart.slice(0, end + 1);
  } else {
    const colonIndex = hostPart.lastIndexOf(':');
    if (colonIndex !== -1 && /^\d+$/.test(hostPart.slice(colonIndex + 1))) {
      hostPart = hostPart.slice(0, colonIndex);
    }
  }

  if (!hostPart || hostPart === '[') return `http://127.0.0.1:${port}`;
  return `http://${hostPart}:${port}`;
}

export class ServerApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly authToken: string;

  constructor({
    baseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchFn,
    authToken,
  }: ServerApiClientOptions) {
    if (!baseUrl || typeof baseUrl !== 'string') {
      throw new ServerApiError('ServerApiClient requires a valid baseUrl');
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    // Trimmed once at construction; the token only travels in the
    // Authorization header and is never included in errors or logs.
    this.authToken = (authToken ?? '').trim();
    // Dependency-injectable fetch so unit tests never hit the network.
    this.fetchFn =
      fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  }

  private async request<TResponse>(
    path: string,
    options: { method?: string; body?: unknown } = {}
  ): Promise<TResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // Task 4: attach the Bearer token on every request when configured.
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.authToken) headers['Authorization'] = `Bearer ${this.authToken}`;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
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

    const text = await response.text().catch(() => '');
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

  private extractErrorMessage(payload: unknown, status: number): string {
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      if (typeof record.message === 'string' && record.message.trim()) return record.message;
      if (typeof record.error === 'string' && record.error.trim()) return record.error;
      const nested = record.error;
      if (nested && typeof nested === 'object') {
        const message = (nested as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) return message;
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
