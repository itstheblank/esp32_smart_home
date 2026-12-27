/**
 * ServerStreamClient — dependency-free incremental SSE client for
 * `GET /api/stream` (server/controllers/api_controller.py).
 *
 * Uses XHR `onprogress` (.responseText grows monotonically) instead of
 * fetch/EventSource so React Native receives bytes incrementally without any
 * polyfill, and so abort/reconnect semantics stay explicit.
 *
 * Behaviour:
 *   - `Authorization: Bearer <token>` from a per-attempt token provider.
 *   - 200 → frames are parsed by SseFrameParser → onEntry / onHeartbeat.
 *   - 401 → onAuthRequired + DISCONNECTED, NO automatic retry (credentials
 *     need user action; the next explicit/foreground connect retries).
 *   - 429 → honours the `Retry-After` header (seconds) before reconnecting.
 *   - any other response, network error, server close, or 30s of stream
 *     silence (staleness) → abort + reconnect with exponential backoff.
 *   - `stop()` aborts the socket, cancels every timer, and is final.
 */
import { SseFrameParser } from './sseParser';
import type { ServerLogEntry } from './serverApiClient';

export type StreamConnectionStatus =
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'DISCONNECTED';

export interface StreamStatusInfo {
  /** Failed attempts since the last successful connect (0 = first attempt). */
  attempt: number;
  /** Epoch ms when the next automatic reconnect fires (RECONNECTING only). */
  nextRetryAtMs: number | null;
}

/** Minimal XHR surface used by the client (DI-friendly for Vitest). */
export interface XhrLike {
  open: (method: string, url: string, async?: boolean) => void;
  setRequestHeader: (name: string, value: string) => void;
  send: (body?: string | null) => void;
  abort: () => void;
  getResponseHeader: (name: string) => string | null;
  onprogress: ((ev?: unknown) => void) | null;
  onload: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onabort: ((ev?: unknown) => void) | null;
  ontimeout: ((ev?: unknown) => void) | null;
  status: number;
  responseText: string;
}

export type XhrCtor = new () => XhrLike;

export interface ServerStreamClientOptions {
  /** Full SSE endpoint, e.g. `https://<host>:5000/api/stream`. */
  url: string;
  /** Resolves the Bearer token per attempt; null/empty sends no auth header. */
  tokenProvider?: () => string | null | Promise<string | null>;
  /** Injectable XHR constructor (defaults to the platform global). */
  xhrCtor?: XhrCtor;
  /** One validated/parsed log entry dict from the server's LogStore. */
  onEntry?: (entry: ServerLogEntry) => void;
  /** Called for every `:` keep-alive comment from the server. */
  onHeartbeat?: () => void;
  onStatus?: (status: StreamConnectionStatus, info?: StreamStatusInfo) => void;
  /** HTTP 401: token rejected — surfaced once, no automatic retry. */
  onAuthRequired?: () => void;
  /** HTTP 429: carries the Retry-After seconds honoured by the client. */
  onRateLimited?: (retryAfterSec: number) => void;
  /** Stream silence longer than this aborts + reconnects. Default 30s. */
  staleTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  /** Fallback for a missing/invalid Retry-After header. Default 1s. */
  rateLimitFallbackSec?: number;
  /** Maximum characters buffered in XHR.responseText before recycling the socket (H-3). Default 2 MiB. */
  maxResponseChars?: number;
  /** Optional bounded jitter ratio in [0, 1] applied to exponential backoff (H-4). Default 0 (deterministic). */
  jitterRatio?: number;
  /** Injectable PRNG in [0, 1) for reconnect jitter (H-4). */
  random?: () => number;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_STALE_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_RATE_LIMIT_FALLBACK_SEC = 1;
const MIN_RETRY_AFTER_SEC = 1;
const MAX_RETRY_AFTER_SEC = 300;
const DEFAULT_MAX_RESPONSE_CHARS = 2_097_152; // 2 MiB XHR recycle threshold (H-3)

function defaultXhrCtor(): XhrCtor {
  const globalRef = globalThis as unknown as { XMLHttpRequest?: XhrCtor };
  const ctor = globalRef.XMLHttpRequest;
  if (!ctor) {
    return function unavailableXhrCtor(): XhrLike {
      throw new Error('XMLHttpRequest is unavailable in this environment');
    } as unknown as XhrCtor;
  }
  return ctor;
}

function resolveTimeoutApi():
  | { setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void }
  | never {
  const globalRef = globalThis as unknown as {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  return { setTimeoutFn: globalRef.setTimeout.bind(globalRef), clearTimeoutFn: globalRef.clearTimeout.bind(globalRef) };
}

export class ServerStreamClient {
  private readonly url: string;
  private readonly tokenProvider?: () => string | null | Promise<string | null>;
  private readonly xhrCtor: XhrCtor;
  private readonly onEntry?: (entry: ServerLogEntry) => void;
  private readonly onHeartbeat?: () => void;
  private readonly onStatus?: (status: StreamConnectionStatus, info?: StreamStatusInfo) => void;
  private readonly onAuthRequired?: () => void;
  private readonly onRateLimited?: (retryAfterSec: number) => void;
  private readonly staleTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly rateLimitFallbackSec: number;
  private readonly maxResponseChars: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;

  private readonly parser: SseFrameParser;
  private xhr: XhrLike | null = null;
  private consumedChars = 0;
  private running = false;
  private stopped = false;
  private attempt = 0;
  private nextRetryAtMs: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stalenessTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while an abort() was issued by this client (not by stop()). */
  private deliberateAbort = false;
  private currentStatus: StreamConnectionStatus = 'DISCONNECTED';

  constructor(options: ServerStreamClientOptions) {
    if (!options.url || typeof options.url !== 'string') {
      throw new Error('ServerStreamClient requires a valid url');
    }
    this.url = options.url;
    this.tokenProvider = options.tokenProvider;
    this.xhrCtor = options.xhrCtor ?? defaultXhrCtor();
    this.onEntry = options.onEntry;
    this.onHeartbeat = options.onHeartbeat;
    this.onStatus = options.onStatus;
    this.onAuthRequired = options.onAuthRequired;
    this.onRateLimited = options.onRateLimited;
    this.staleTimeoutMs =
      typeof options.staleTimeoutMs === 'number' && options.staleTimeoutMs > 0
        ? options.staleTimeoutMs
        : DEFAULT_STALE_TIMEOUT_MS;
    this.reconnectBaseDelayMs =
      typeof options.reconnectBaseDelayMs === 'number' && options.reconnectBaseDelayMs > 0
        ? options.reconnectBaseDelayMs
        : DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs =
      typeof options.reconnectMaxDelayMs === 'number' && options.reconnectMaxDelayMs > 0
        ? options.reconnectMaxDelayMs
        : DEFAULT_RECONNECT_MAX_MS;
    this.rateLimitFallbackSec =
      typeof options.rateLimitFallbackSec === 'number' && options.rateLimitFallbackSec > 0
        ? options.rateLimitFallbackSec
        : DEFAULT_RATE_LIMIT_FALLBACK_SEC;
    this.maxResponseChars =
      typeof options.maxResponseChars === 'number' && options.maxResponseChars > 0
        ? Math.floor(options.maxResponseChars)
        : DEFAULT_MAX_RESPONSE_CHARS;
    this.jitterRatio =
      typeof options.jitterRatio === 'number' && options.jitterRatio > 0
        ? Math.min(1, options.jitterRatio)
        : 0;
    this.random = options.random ?? (() => Math.random());
    this.now = options.now ?? (() => Date.now());
    const defaults = resolveTimeoutApi();
    this.setTimeoutFn = options.setTimeoutFn ?? defaults.setTimeoutFn;
    this.clearTimeoutFn = options.clearTimeoutFn ?? defaults.clearTimeoutFn;

    this.parser = new SseFrameParser({
      onEvent: (event) => this.handleEvent(event),
      onComment: () => {
        // Any comment (server keep-alive) proves the stream is alive.
        this.armStaleness();
        this.onHeartbeat?.();
      },
    });
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /** Opens the stream. Idempotent while running; final after stop(). */
  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.attempt = 0;
    this.nextRetryAtMs = null;
    void this.connectAttempt();
  }

  /** Aborts the socket, cancels all timers, and never reconnects afterwards. */
  stop(): void {
    if (this.stopped && !this.running) return;
    this.stopped = true;
    this.running = false;
    this.cancelTimers();
    this.abortSocket();
    this.nextRetryAtMs = null;
    this.setStatus('DISCONNECTED');
  }

  getStatus(): StreamConnectionStatus {
    return this.currentStatus;
  }

  isRunning(): boolean {
    return this.running && !this.stopped;
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private cancelTimers(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.stalenessTimer !== null) {
      this.clearTimeoutFn(this.stalenessTimer);
      this.stalenessTimer = null;
    }
  }

  private abortSocket(): void {
    const xhr = this.xhr;
    this.xhr = null;
    if (!xhr) return;
    this.deliberateAbort = true;
    try {
      xhr.abort();
    } catch {
      // Socket may already be gone.
    }
  }

  private setStatus(status: StreamConnectionStatus, info?: StreamStatusInfo): void {
    this.currentStatus = status;
    this.onStatus?.(status, info);
  }

  private async connectAttempt(): Promise<void> {
    if (this.stopped || !this.running) return;

    // The retry is no longer pending once the attempt actually starts.
    this.nextRetryAtMs = null;
    this.setStatus(this.attempt === 0 ? 'CONNECTING' : 'RECONNECTING', {
      attempt: this.attempt,
      nextRetryAtMs: null,
    });

    let token: string | null = null;
    if (this.tokenProvider) {
      try {
        const candidate = this.tokenProvider();
        const resolved = candidate instanceof Promise ? await candidate : candidate;
        token = (resolved ?? '').trim() || null;
      } catch {
        // Fail-closed: never send an unauthenticated downgrade; retry later.
        this.scheduleReconnect();
        return;
      }
    }
    if (this.stopped || !this.running) return;

    const xhr = new this.xhrCtor();
    this.xhr = xhr;
    this.consumedChars = 0;

    xhr.open('GET', this.url, true);
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }
    xhr.setRequestHeader('Accept', 'text/event-stream');

    xhr.onprogress = () => this.handleProgress(xhr);
    xhr.onload = () => {
      // Server closed the stream cleanly (e.g. proxy timeout): reconnect.
      if (this.stopped || !this.running || this.xhr !== xhr) return;
      this.scheduleReconnect();
    };
    xhr.onerror = () => {
      if (this.stopped || !this.running || this.xhr !== xhr) return;
      this.scheduleReconnect();
    };
    xhr.onabort = () => {
      if (!this.deliberateAbort) return;
      this.deliberateAbort = false;
      // Deliberate aborts schedule their own follow-up; nothing to do here.
    };
    xhr.ontimeout = () => {
      if (this.stopped || !this.running || this.xhr !== xhr) return;
      this.scheduleReconnect();
    };

    // Staleness also covers a connect attempt that never receives headers.
    this.armStaleness();

    try {
      xhr.send();
    } catch {
      if (this.stopped || !this.running) return;
      this.scheduleReconnect();
    }
  }

  private handleProgress(xhr: XhrLike): void {
    if (this.stopped || !this.running || this.xhr !== xhr) return;

    const status = xhr.status;
    if (status === 0) {
      // Headers not available yet; wait for a later progress or error event.
      return;
    }

    if (status === 401) {
      // Terminal until the next explicit start(): credentials need user action.
      this.running = false;
      this.cancelTimers();
      this.abortSocket();
      this.nextRetryAtMs = null;
      this.setStatus('DISCONNECTED');
      this.onAuthRequired?.();
      return;
    }

    if (status === 429) {
      const retryAfterSec = this.parseRetryAfter(xhr);
      this.abortSocket();
      this.onRateLimited?.(retryAfterSec);
      this.scheduleReconnect(retryAfterSec * 1000);
      return;
    }

    if (status !== 200) {
      this.abortSocket();
      this.scheduleReconnect();
      return;
    }

    // M-8: reject non-SSE HTTP 200 bodies (e.g. HTML captive portal / proxy error page)
    // whenever Content-Type is exposed by the transport.
    let contentType: string | null = null;
    try {
      contentType = xhr.getResponseHeader('Content-Type');
    } catch {
      contentType = null;
    }
    if (contentType && !contentType.toLowerCase().includes('text/event-stream')) {
      this.abortSocket();
      this.scheduleReconnect();
      return;
    }

    if (this.currentStatus !== 'CONNECTED') {
      this.attempt = 0;
      this.nextRetryAtMs = null;
      this.setStatus('CONNECTED');
    }

    this.armStaleness();
    const chunk = xhr.responseText.slice(this.consumedChars);
    if (chunk) {
      this.consumedChars = xhr.responseText.length;
      this.parser.push(chunk);
    }

    // H-3: XHR.responseText grows monotonically for the life of the socket;
    // cleanly recycle once it exceeds maxResponseChars so heap stays bounded.
    if (xhr.responseText.length >= this.maxResponseChars) {
      this.parser.reset();
      this.abortSocket();
      this.scheduleReconnect(0);
    }
  }

  private parseRetryAfter(xhr: XhrLike): number {
    let raw: string | null = null;
    try {
      raw = xhr.getResponseHeader('Retry-After');
    } catch {
      raw = null;
    }
    const parsed = raw === null ? NaN : parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return this.rateLimitFallbackSec;
    // H-4: clamp Retry-After to [1, 300]s — prevents 0ms reconnect storms and
    // 32-bit timer overflow (>24.8 days) or indefinite freezes.
    return Math.min(MAX_RETRY_AFTER_SEC, Math.max(MIN_RETRY_AFTER_SEC, parsed));
  }

  private handleEvent(event: { data: string }): void {
    if (this.stopped || !this.running) return;
    try {
      const entry = JSON.parse(event.data) as ServerLogEntry;
      // L-6: ignore JSON arrays / non-objects / entries missing a topic string.
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        this.onEntry?.(entry);
      }
    } catch {
      // A frame that is not a JSON entry is ignored; the stream continues.
    }
  }

  /** (Re)arms the staleness watchdog; called on every sign of life. */
  private armStaleness(): void {
    if (this.stopped || !this.running) return;
    if (this.stalenessTimer !== null) {
      this.clearTimeoutFn(this.stalenessTimer);
    }
    this.stalenessTimer = this.setTimeoutFn(() => {
      this.stalenessTimer = null;
      if (this.stopped || !this.running) return;
      this.abortSocket();
      this.scheduleReconnect();
    }, this.staleTimeoutMs);
  }

  private scheduleReconnect(delayOverrideMs?: number): void {
    if (this.stopped || !this.running) return;
    // Leaving the active attempt: the staleness watchdog must not fire while
    // waiting for the backoff timer (it would double-schedule and inflate the
    // attempt counter without any real attempt).
    if (this.stalenessTimer !== null) {
      this.clearTimeoutFn(this.stalenessTimer);
      this.stalenessTimer = null;
    }
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const baseBackoff = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** this.attempt
    );
    // H-4: add bounded jitter when jitterRatio > 0 (production MqttContext sets 0.2).
    const jitter =
      this.jitterRatio > 0
        ? Math.floor(baseBackoff * this.jitterRatio * Math.min(1, Math.max(0, this.random())))
        : 0;
    const backoff = Math.min(this.reconnectMaxDelayMs, baseBackoff + jitter);
    const delay = Math.max(0, delayOverrideMs ?? backoff);
    this.attempt += 1;
    this.nextRetryAtMs = this.now() + delay;
    // Surface the scheduled retry immediately so consumers can render a
    // countdown without waiting for the timer to fire.
    this.setStatus('RECONNECTING', {
      attempt: this.attempt,
      nextRetryAtMs: this.nextRetryAtMs,
    });
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null;
      void this.connectAttempt();
    }, delay);
  }
}
