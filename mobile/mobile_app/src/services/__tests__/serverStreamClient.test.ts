import { describe, it, expect, vi } from 'vitest';
import { ServerStreamClient, type XhrLike } from '../serverStreamClient';

/**
 * Server stream contract (server/controllers/api_controller.py `GET /api/stream`):
 *   200 text/event-stream → `data: {entryJson}\n\n` frames + `: keepalive\n\n`
 *   401 (hardened, bad/missing Bearer)  → no retry, surface onAuthRequired
 *   429 (rate limit / SSE cap)          → honour Retry-After, then reconnect
 *   silence > 30s                       → stale → abort + reconnect
 * The client is XHR-based (onprogress incremental) with a DI-able XhrCtor and
 * DI-able timers so Vitest never touches the network or real time.
 */

class FakeXhr implements Partial<XhrLike> {
  static instances: FakeXhr[] = [];

  method = '';
  url = '';
  status = 0;
  responseText = '';
  aborted = false;
  headers: Record<string, string> = {};

  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;

  responseHeaders: Record<string, string> = {};

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(): void {
    FakeXhr.instances.push(this);
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.onabort?.();
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name] ?? null;
  }

  /** Test helper: server responded with an HTTP status + full body so far. */
  emit(status: number, text: string, responseHeaders: Record<string, string> = {}): void {
    this.status = status;
    this.responseText = text;
    this.responseHeaders = responseHeaders;
    this.onprogress?.();
  }

  /** Test helper: more stream bytes arrived (status already 200). */
  append(text: string): void {
    this.responseText += text;
    this.onprogress?.();
  }
}

type TimerId = ReturnType<typeof setTimeout>;

interface TimerHarness {
  setTimeoutFn: (fn: () => void, ms: number) => TimerId;
  clearTimeoutFn: (id: TimerId) => void;
  pendingCount: () => number;
  advance: (ms: number) => void;
  nowMs: () => number;
}

/** Deterministic manual clock + timer wheel (no vi.useFakeTimers needed). */
function makeTimers(): TimerHarness {
  let clockMs = 0;
  let seq = 0;
  const pending = new Map<number, { atMs: number; fn: () => void }>();

  const setTimeoutFn = (fn: () => void, ms: number): TimerId => {
    const id = ++seq;
    pending.set(id, { atMs: clockMs + Math.max(0, ms), fn });
    return id as unknown as TimerId;
  };
  const clearTimeoutFn = (id: TimerId): void => {
    pending.delete(Number(id));
  };

  const fireDue = (): void => {
    // Loop: callbacks may schedule new timers that are also due.
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.atMs <= clockMs);
      if (due.length === 0) return;
      for (const [id, timer] of due) {
        pending.delete(id);
        timer.fn();
      }
    }
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    pendingCount: () => pending.size,
    advance: (ms: number) => {
      clockMs += ms;
      fireDue();
    },
    nowMs: () => clockMs,
  };
}

interface ClientHarness {
  client: ServerStreamClient;
  xhrs: FakeXhr[];
  timers: TimerHarness;
  entries: unknown[];
  heartbeats: number;
  statuses: Array<{ status: string; attempt?: number; nextRetryAtMs?: number | null }>;
  authRequiredCount: number;
  rateLimitedWith: number[];
}

interface HarnessOptions {
  token?: string | null;
  tokenProviderThrows?: boolean;
  staleTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

function makeClient(options: HarnessOptions = {}): ClientHarness {
  FakeXhr.instances = [];
  const timers = makeTimers();
  const entries: unknown[] = [];
  const statuses: ClientHarness['statuses'] = [];
  const rateLimitedWith: number[] = [];
  let heartbeats = 0;
  let authRequiredCount = 0;

  const tokenProvider =
    options.token === undefined && !options.tokenProviderThrows
      ? undefined
      : () => {
          if (options.tokenProviderThrows) throw new Error('securestore locked');
          return options.token ?? null;
        };

  const client = new ServerStreamClient({
    url: 'https://192.168.1.15:5000/api/stream',
    tokenProvider,
    xhrCtor: FakeXhr as unknown as new () => XhrLike,
    onEntry: (entry) => entries.push(entry),
    onHeartbeat: () => {
      heartbeats += 1;
    },
    onStatus: (status, info) => {
      statuses.push({ status, attempt: info?.attempt, nextRetryAtMs: info?.nextRetryAtMs ?? null });
    },
    onAuthRequired: () => {
      authRequiredCount += 1;
    },
    onRateLimited: (retryAfterSec) => {
      rateLimitedWith.push(retryAfterSec);
    },
    staleTimeoutMs: options.staleTimeoutMs ?? 30_000,
    reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? 1_000,
    reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? 30_000,
    now: timers.nowMs,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  return {
    client,
    get xhrs() {
      return FakeXhr.instances;
    },
    timers,
    entries,
    get heartbeats() {
      return heartbeats;
    },
    statuses,
    get authRequiredCount() {
      return authRequiredCount;
    },
    get rateLimitedWith() {
      return rateLimitedWith;
    },
  };
}

const ENTRY_FRAME = 'data: {"time":"10:00:00","ts_ms":1,"topic":"smarthome/logs","device":"LIGHT","id":1,"action":"ON","success":true,"data":{},"raw":"{}"}\n\n';

/** Flushes pending microtasks so the async connectAttempt creates its XHR. */
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('ServerStreamClient (XHR incremental SSE client for /api/stream)', () => {
  it('[Stream][Handshake] opens a GET with Accept and Authorization: Bearer from the token provider', async () => {
    const h = makeClient({ token: 'secret-token' });
    h.client.start();
    await flush();

    expect(h.xhrs).toHaveLength(1);
    const xhr = h.xhrs[0]!;
    expect(xhr.method).toBe('GET');
    expect(xhr.url).toBe('https://192.168.1.15:5000/api/stream');
    expect(xhr.headers['Authorization']).toBe('Bearer secret-token');
    expect(xhr.headers['Accept']).toBe('text/event-stream');
  });

  it('[Stream][Handshake] omits the Authorization header when no token resolves', async () => {
    const h = makeClient({ token: null });
    h.client.start();
    await flush();
    expect(h.xhrs[0]!.headers['Authorization']).toBeUndefined();
  });

  it('[Stream][Status] reports CONNECTING → CONNECTED on the first 200 bytes', () => {
    const h = makeClient();
    h.client.start();
    expect(h.statuses.map((s) => s.status)).toEqual(['CONNECTING']);

    h.xhrs[0]!.emit(200, ENTRY_FRAME);
    expect(h.statuses.map((s) => s.status)).toEqual(['CONNECTING', 'CONNECTED']);
    expect(h.client.getStatus()).toBe('CONNECTED');
    expect(h.client.isRunning()).toBe(true);
  });

  it('[Stream][Entries] dispatches parsed entries incrementally across split chunks', () => {
    const h = makeClient();
    h.client.start();
    const xhr = h.xhrs[0]!;
    xhr.emit(200, ENTRY_FRAME.slice(0, 40));
    expect(h.entries).toHaveLength(0);
    xhr.append(ENTRY_FRAME.slice(40));
    expect(h.entries).toHaveLength(1);
    expect(h.entries[0]).toMatchObject({ device: 'LIGHT', action: 'ON', topic: 'smarthome/logs' });

    xhr.append(': keepalive\n\n');
    expect(h.heartbeats).toBe(1);

    xhr.append('data: {"topic":"smarthome/cmd","raw":"{\\"device\\":\\"DOOR\\"}"}\n\n');
    expect(h.entries).toHaveLength(2);
    expect(h.entries[1]).toMatchObject({ topic: 'smarthome/cmd' });
  });

  it('[Stream][MalformedEntry] a data frame that is not JSON never crashes the stream', () => {
    const h = makeClient();
    h.client.start();
    const xhr = h.xhrs[0]!;
    xhr.emit(200, 'data: not-json\n\n');
    expect(h.entries).toHaveLength(0);
    xhr.append(ENTRY_FRAME);
    expect(h.entries).toHaveLength(1);
  });

  it('[Stream][Auth401] aborts, reports onAuthRequired + DISCONNECTED, and never schedules a retry', async () => {
    const h = makeClient({ token: 'wrong' });
    h.client.start();
    await flush();
    h.xhrs[0]!.emit(401, '{"status":"error","message":"Unauthorized"}');

    expect(h.authRequiredCount).toBe(1);
    expect(h.client.getStatus()).toBe('DISCONNECTED');
    expect(h.xhrs[0]!.aborted).toBe(true);
    expect(h.timers.pendingCount()).toBe(0);

    h.timers.advance(60_000);
    expect(h.xhrs).toHaveLength(1);
  });

  it('[Stream][Rate429] honours Retry-After seconds before reconnecting', async () => {
    const h = makeClient();
    h.client.start();
    await flush();
    h.xhrs[0]!.emit(429, '{"status":"error","message":"Too Many Requests"}', { 'Retry-After': '7' });

    expect(h.rateLimitedWith).toEqual([7]);
    expect(h.client.getStatus()).toBe('RECONNECTING');
    expect(h.timers.pendingCount()).toBe(1);

    h.timers.advance(6_999);
    expect(h.xhrs).toHaveLength(1);
    h.timers.advance(1);
    expect(h.xhrs).toHaveLength(2);
    expect(h.xhrs[1]!.aborted).toBe(false);
  });

  it('[Stream][Rate429] falls back to a 1s retry when the Retry-After header is missing', async () => {
    const h = makeClient();
    h.client.start();
    await flush();
    h.xhrs[0]!.emit(429, '{}');
    expect(h.rateLimitedWith).toEqual([1]);
    h.timers.advance(1_000);
    expect(h.xhrs).toHaveLength(2);
  });

  it('[Stream][Staleness] aborts and reconnects after 30s without any bytes', async () => {
    const h = makeClient({ staleTimeoutMs: 30_000 });
    h.client.start();
    await flush();
    h.xhrs[0]!.emit(200, ENTRY_FRAME);

    h.timers.advance(30_000);
    expect(h.xhrs[0]!.aborted).toBe(true);
    expect(h.client.getStatus()).toBe('RECONNECTING');
    h.timers.advance(1_000);
    expect(h.xhrs).toHaveLength(2);
  });

  it('[Stream][Staleness] server heartbeats reset the staleness timer (15s cadence stays alive)', async () => {
    const h = makeClient({ staleTimeoutMs: 30_000 });
    h.client.start();
    await flush();
    const xhr = h.xhrs[0]!;
    xhr.emit(200, ENTRY_FRAME);

    for (let i = 0; i < 10; i++) {
      h.timers.advance(15_000);
      xhr.append(': keepalive\n\n');
    }
    // 150s elapsed with only heartbeats: still connected on the SAME xhr
    expect(h.xhrs).toHaveLength(1);
    expect(xhr.aborted).toBe(false);
    expect(h.client.getStatus()).toBe('CONNECTED');
  });

  it('[Stream][ServerClose] reconnects with exponential backoff (1s, 2s, 4s) when the server closes the stream', async () => {
    const h = makeClient({ reconnectBaseDelayMs: 1_000, reconnectMaxDelayMs: 30_000 });
    h.client.start();
    await flush();

    // Each close happens before any successful 200 progress (attempt accumulates)
    h.xhrs[0]!.onload?.();
    expect(h.client.getStatus()).toBe('RECONNECTING');

    h.timers.advance(1_000);
    expect(h.xhrs).toHaveLength(2);
    h.xhrs[1]!.onload?.();

    h.timers.advance(2_000);
    expect(h.xhrs).toHaveLength(3);
    h.xhrs[2]!.onload?.();

    const before = h.timers.nowMs();
    h.timers.advance(3_999);
    expect(h.xhrs).toHaveLength(3);
    h.timers.advance(1);
    expect(h.xhrs).toHaveLength(4);
    expect(h.timers.nowMs() - before).toBe(4_000);
  });

  it('[Stream][NetworkError] treats onerror as a failed attempt and retries with backoff', async () => {
    const h = makeClient();
    h.client.start();
    await flush();
    h.xhrs[0]!.onerror?.();
    expect(h.client.getStatus()).toBe('RECONNECTING');
    h.timers.advance(1_000);
    expect(h.xhrs).toHaveLength(2);
  });

  it('[Stream][HttpError] a non-200/401/429 status (e.g. 500) falls into the backoff retry path', async () => {
    const h = makeClient();
    h.client.start();
    await flush();
    h.xhrs[0]!.emit(500, '{"error":"boom"}');
    expect(h.authRequiredCount).toBe(0);
    expect(h.client.getStatus()).toBe('RECONNECTING');
    h.timers.advance(1_000);
    expect(h.xhrs).toHaveLength(2);
  });

  it('[Stream][BackoffCap] growth is capped at reconnectMaxDelayMs', async () => {
    const h = makeClient({ reconnectBaseDelayMs: 1_000, reconnectMaxDelayMs: 5_000 });
    h.client.start();
    await flush();
    for (let i = 0; i < 6; i++) {
      const xhr = h.xhrs[h.xhrs.length - 1]!;
      xhr.onerror?.();
      h.timers.advance(5_000);
    }
    // Max delay 5s: 6 failures consumed at most 6 * 5s of waiting, all retries happened
    expect(h.xhrs.length).toBeGreaterThanOrEqual(6);
  });

  it('[Stream][BackoffReset] attempt counter resets after a successful (re)connect', async () => {
    const h = makeClient();
    h.client.start();
    await flush();
    h.xhrs[0]!.onerror?.();
    h.timers.advance(1_000);
    const retryStatus = h.statuses.find((s) => s.status === 'RECONNECTING');
    expect(retryStatus?.attempt).toBe(1);

    h.xhrs[1]!.emit(200, ENTRY_FRAME);
    h.xhrs[1]!.onload?.();
    h.timers.advance(1_000);
    h.xhrs[2]!.emit(200, '');
    h.xhrs[2]!.onload?.();
    h.timers.advance(1_000);

    const lastStatus = h.statuses[h.statuses.length - 1]!;
    expect(lastStatus.status).toBe('RECONNECTING');
    expect(lastStatus.attempt).toBe(1);
  });

  it('[Stream][Stop] aborts the socket, emits DISCONNECTED once, and no timer ever fires again', () => {
    const h = makeClient();
    h.client.start();
    h.xhrs[0]!.emit(200, ENTRY_FRAME);
    h.client.stop();

    expect(h.xhrs[0]!.aborted).toBe(true);
    expect(h.client.getStatus()).toBe('DISCONNECTED');
    expect(h.client.isRunning()).toBe(false);
    expect(h.timers.pendingCount()).toBe(0);

    h.timers.advance(120_000);
    expect(h.xhrs).toHaveLength(1);
    expect(h.statuses.filter((s) => s.status === 'DISCONNECTED')).toHaveLength(1);
  });

  it('[Stream][Stop][Idempotent] stop() is safe to call repeatedly and start() after stop is a no-op', () => {
    const h = makeClient();
    h.client.start();
    h.client.stop();
    h.client.stop();
    h.client.start();
    expect(h.xhrs).toHaveLength(1);
  });

  it('[Stream][Start][Idempotent] start() while already running never opens a second socket', () => {
    const h = makeClient();
    h.client.start();
    h.client.start();
    h.client.start();
    expect(h.xhrs).toHaveLength(1);
  });

  it('[Stream][TokenFailure] a throwing token provider is a failed attempt (fail-closed), retried with backoff', async () => {
    const h = makeClient({ tokenProviderThrows: true });
    h.client.start();
    await flush();
    expect(h.xhrs).toHaveLength(0);
    expect(h.client.getStatus()).toBe('RECONNECTING');
    h.timers.advance(1_000);
    expect(h.xhrs).toHaveLength(0);
  });

  it('[Stream][Security][H-4] clamps Retry-After into [1, 300]s (prevents 0ms storm & 32-bit overflow)', () => {
    const h = makeClient();
    h.client.start();
    h.xhrs[0]!.emit(429, '', { 'Retry-After': '0' });
    expect(h.rateLimitedWith[0]).toBe(1);

    h.timers.advance(1_000);
    h.xhrs[1]!.emit(429, '', { 'Retry-After': '999999999' });
    expect(h.rateLimitedWith[1]).toBe(300);
  });

  it('[Stream][Security][M-8] rejects HTTP 200 responses with non-SSE Content-Type (e.g. HTML portal)', () => {
    const h = makeClient();
    h.client.start();
    h.xhrs[0]!.emit(200, '<html>captive portal</html>', { 'Content-Type': 'text/html' });
    expect(h.xhrs[0]!.aborted).toBe(true);
    expect(h.client.getStatus()).toBe('RECONNECTING');
  });
});
