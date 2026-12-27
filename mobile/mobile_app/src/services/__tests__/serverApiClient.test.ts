import { describe, it, expect, vi } from 'vitest';
import {
  ServerApiClient,
  ServerApiError,
  buildServerBaseUrl,
  buildStreamUrl,
  parseServerUrlInput,
  resolveServerApiBaseUrl,
  DEFAULT_SERVER_PORT,
} from '../serverApiClient';

type FetchCall = { input: string; init: RequestInit | undefined };

/** Injectable fetch double: records every call and replies from a handler. */
function makeFetch(
  handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response
) {
  const calls: FetchCall[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input: String(input), init });
    return handler(String(input), init);
  });
  return { fetchFn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const SAMPLE_RULE = {
  id: 'abc123',
  name: 'Motion light',
  enabled: true,
  match: { device: 'MOTION_SENSOR', id: null },
  conditions: [{ field: 'action', operator: 'eq', value: 'MOTION_DETECTED' }],
  actions: [{ type: 'command', device: 'LIGHT', id: 1, action: 'ON' }],
  cooldownSec: 0,
  triggerCount: 0,
};

describe('buildServerBaseUrl', () => {
  it('builds https://<host>:8443 from a bare IPv4 host (hardened HTTPS default)', () => {
    expect(buildServerBaseUrl('192.168.1.15')).toBe('https://192.168.1.15:8443');
  });

  it('uses the default port 8443 matching Docker Compose hardened TLS', () => {
    expect(DEFAULT_SERVER_PORT).toBe(8443);
    expect(buildServerBaseUrl('mybroker.local')).toBe('https://mybroker.local:8443');
  });

  it('trims whitespace around the host', () => {
    expect(buildServerBaseUrl('  10.0.0.2  ')).toBe('https://10.0.0.2:8443');
  });

  it('strips an explicit broker websocket port from the host', () => {
    expect(buildServerBaseUrl('192.168.1.15:8083')).toBe('https://192.168.1.15:8443');
  });

  it('strips scheme and path if a full URL is pasted', () => {
    expect(buildServerBaseUrl('http://192.168.1.15:9000/api')).toBe('https://192.168.1.15:8443');
    expect(buildServerBaseUrl('https://broker.lan/mqtt')).toBe('https://broker.lan:8443');
  });

  it('falls back to loopback for empty or unsafe userinfo input (M-1)', () => {
    expect(buildServerBaseUrl('')).toBe('https://127.0.0.1:8443');
    expect(buildServerBaseUrl('   ')).toBe('https://127.0.0.1:8443');
    expect(buildServerBaseUrl('user:pass@evil.lan')).toBe('https://127.0.0.1:8443');
    expect(parseServerUrlInput('good.lan@evil.lan').invalid).toBe(true);
    expect(parseServerUrlInput('ftp://192.168.1.15').invalid).toBe(true);
    expect(parseServerUrlInput('[::1]:8443')).toEqual({ host: '[::1]', port: 8443 });
  });

  it('supports a custom port and an explicit http scheme (Phase 5F)', () => {
    expect(buildServerBaseUrl('192.168.1.15', 8080)).toBe('https://192.168.1.15:8080');
    expect(buildServerBaseUrl('192.168.1.15', 8443, 'https')).toBe('https://192.168.1.15:8443');
    expect(buildServerBaseUrl('192.168.1.15', 5000, 'http')).toBe('http://192.168.1.15:5000');
  });
});

describe('parseServerUrlInput + resolveServerApiBaseUrl (Phase 5F — Task F3)', () => {
  it('parses pasted URLs into host + optional scheme/port, keeping bare hosts intact', () => {
    expect(parseServerUrlInput('192.168.1.15')).toEqual({ host: '192.168.1.15' });
    expect(parseServerUrlInput('http://192.168.1.15:8443/api')).toEqual({
      host: '192.168.1.15',
      port: 8443,
      scheme: 'http',
    });
    expect(parseServerUrlInput('https://broker.lan')).toEqual({
      host: 'broker.lan',
      scheme: 'https',
    });
    expect(parseServerUrlInput('   ')).toEqual({ host: '' });
  });

  it('resolves the base URL from server config, falling back to the broker host', () => {
    expect(
      resolveServerApiBaseUrl(
        { scheme: 'https', serverPort: 5000 },
        '192.168.1.15'
      )
    ).toBe('https://192.168.1.15:5000');
    expect(
      resolveServerApiBaseUrl(
        { scheme: 'http', serverPort: 8443, serverHost: 'api.lan' },
        '192.168.1.15'
      )
    ).toBe('http://api.lan:8443');
    // Empty/whitespace serverHost falls back to the broker host
    expect(
      resolveServerApiBaseUrl(
        { scheme: 'https', serverPort: 5000, serverHost: '   ' },
        '192.168.1.15'
      )
    ).toBe('https://192.168.1.15:5000');
  });
});

describe('ServerApiClient — logs', () => {
  it('fetchLogs builds /api/logs with query parameters', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse([{ device: 'LIGHT', action: 'ON' }]));
    const client = new ServerApiClient({ baseUrl: 'http://192.168.1.15:5000', fetchFn });

    const logs = await client.fetchLogs({ device: 'LIGHT', limit: 150, offset: 0 });

    expect(calls[0].input).toBe(
      'http://192.168.1.15:5000/api/logs?device=LIGHT&limit=150&offset=0'
    );
    expect(calls[0].init?.method).toBe('GET');
    expect(logs).toEqual([{ device: 'LIGHT', action: 'ON' }]);
  });

  it('fetchLogs omits empty query when no params are given', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse([]));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await client.fetchLogs();

    expect(calls[0].input).toBe('http://h:5000/api/logs');
  });

  it('clearServerLogs posts to /api/clear', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    const result = await client.clearServerLogs();

    expect(calls[0].input).toBe('http://h:5000/api/clear');
    expect(calls[0].init?.method).toBe('POST');
    expect(result.status).toBe('ok');
  });
});

describe('ServerApiClient — rules CRUD', () => {
  it('listRules returns the server array', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse([SAMPLE_RULE]));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    const rules = await client.listRules();

    expect(calls[0].input).toBe('http://h:5000/api/rules');
    expect(rules).toHaveLength(1);
    expect(rules[0].name).toBe('Motion light');
  });

  it('createRule posts the rule payload as JSON', async () => {
    const { fetchFn, calls } = makeFetch(() =>
      jsonResponse({ status: 'ok', rule: SAMPLE_RULE }, 201)
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    const result = await client.createRule({
      name: 'Motion light',
      enabled: true,
      match: { device: 'MOTION_SENSOR', id: null },
      conditions: [{ field: 'action', operator: 'eq', value: 'MOTION_DETECTED' }],
      actions: [{ type: 'command', device: 'LIGHT', id: 1, action: 'ON' }],
    });

    expect(calls[0].input).toBe('http://h:5000/api/rules');
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body)).name).toBe('Motion light');
    expect(result.rule.id).toBe('abc123');
  });

  it('updateRule, toggleRule and deleteRule target the encoded rule id', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok', rule: SAMPLE_RULE }));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await client.updateRule('abc123', { enabled: false });
    await client.toggleRule('abc123');
    await client.deleteRule('abc 123');

    expect(calls[0].input).toBe('http://h:5000/api/rules/abc123');
    expect(calls[0].init?.method).toBe('PUT');
    expect(calls[1].input).toBe('http://h:5000/api/rules/abc123/toggle');
    expect(calls[1].init?.method).toBe('POST');
    expect(calls[2].input).toBe('http://h:5000/api/rules/abc%20123');
    expect(calls[2].init?.method).toBe('DELETE');
  });
});

describe('ServerApiClient — RFID CRUD', () => {
  it('listRfidCards returns RfidCardView array', async () => {
    const cards = [
      {
        uid: 'C44E0307',
        cardName: 'Master Card',
        isActive: true,
        registeredAt: '2026-01-01T00:00:00+00:00',
      },
    ];
    const { fetchFn, calls } = makeFetch(() => jsonResponse(cards));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    const result = await client.listRfidCards();

    expect(calls[0].input).toBe('http://h:5000/api/rfid');
    expect(result).toEqual(cards);
  });

  it('addRfidCard posts the card payload', async () => {
    const card = { uid: 'C44E0307', cardName: 'Master Card', isActive: true, registeredAt: 'x' };
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok', card }, 201));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    const result = await client.addRfidCard({ uid: 'c4 4e 03 07', cardName: 'Master Card' });

    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      uid: 'c4 4e 03 07',
      cardName: 'Master Card',
    });
    expect(result.card.uid).toBe('C44E0307');
  });

  it('updateRfidCard and deleteRfidCard target the encoded uid', async () => {
    const card = { uid: 'C44E0307', cardName: 'Master', isActive: false, registeredAt: 'x' };
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok', card }));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await client.updateRfidCard('C44E0307', { isActive: false });
    await client.deleteRfidCard('C4:4E:03:07');

    expect(calls[0].input).toBe('http://h:5000/api/rfid/C44E0307');
    expect(calls[0].init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ isActive: false });
    expect(calls[1].input).toBe('http://h:5000/api/rfid/C4%3A4E%3A03%3A07');
    expect(calls[1].init?.method).toBe('DELETE');
  });
});

describe('ServerApiClient — error propagation', () => {
  it('throws ServerApiError with the server message and status', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse({ status: 'error', message: 'Card with UID C44E0307 already exists' }, 409)
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await expect(client.addRfidCard({ uid: 'C44E0307', cardName: 'Dup' })).rejects.toMatchObject({
      name: 'ServerApiError',
      status: 409,
      message: 'Card with UID C44E0307 already exists',
    });
  });

  it('falls back to a generic message when the body is not JSON', async () => {
    const { fetchFn } = makeFetch(
      () =>
        ({
          ok: false,
          status: 502,
          text: async () => '<html>Bad Gateway</html>',
        }) as unknown as Response
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    const error = await client.listRules().catch((e) => e);
    expect(error).toBeInstanceOf(ServerApiError);
    expect(error.status).toBe(502);
    expect(error.message).toContain('502');
  });

  it('maps the plain {"error": "..."} shape used by 404 routes', async () => {
    const { fetchFn } = makeFetch(() => jsonResponse({ error: 'Not Found' }, 404));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await expect(client.listRfidCards()).rejects.toMatchObject({
      status: 404,
      message: 'Not Found',
    });
  });

  it('wraps network failures (server unreachable)', async () => {
    const { fetchFn } = makeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await expect(client.listRules()).rejects.toMatchObject({
      name: 'ServerApiError',
      message: 'fetch failed',
    });
  });

  it('surfaces timeout as ServerApiError when the request is aborted', async () => {
    const fetchFn = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener('abort', () => {
              const abortError = new Error('The operation was aborted');
              abortError.name = 'AbortError';
              reject(abortError);
            });
          }
        })
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', timeoutMs: 25, fetchFn });

    await expect(client.listRules()).rejects.toMatchObject({
      name: 'ServerApiError',
      message: expect.stringContaining('timed out'),
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('ServerApiClient — construction', () => {
  it('rejects an empty baseUrl', () => {
    expect(() => new ServerApiClient({ baseUrl: '' })).toThrow(ServerApiError);
  });

  it('strips trailing slashes from the baseUrl', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse([]));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000///', fetchFn });

    await client.listRules();

    expect(calls[0].input).toBe('http://h:5000/api/rules');
  });
});

describe('ServerApiClient — Bearer token (Task 4)', () => {
  it('attaches Authorization: Bearer header on requests when authToken is set', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      authToken: '  task4-token  ',
      fetchFn,
    });

    await client.clearServerLogs();

    expect(calls).toHaveLength(1);
    // The token is trimmed once at construction before reaching the header.
    expect(calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer task4-token' });
  });

  it('omits the Authorization header when authToken is empty or undefined', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse([]));
    const client = new ServerApiClient({ baseUrl: 'http://192.168.1.50:5000', fetchFn });

    await client.listRules();

    const headers = (calls[0].init?.headers ?? {}) as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();
    expect(headers['Content-Type']).toBeUndefined();
  });

  it('attaches the token on GET, POST, PUT and DELETE alike', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      authToken: 'tok',
      fetchFn,
    });

    await client.listRfidCards();
    await client.createRule({
      name: 'r',
      enabled: true,
      match: { device: 'MOTION_SENSOR', id: null },
      conditions: [],
      actions: [{ type: 'notify', message: 'm' }],
    });
    await client.updateRule('r1', { name: 'r2' });
    await client.deleteRule('r1');

    expect(calls.map((c) => c.init?.method ?? 'GET')).toEqual(['GET', 'POST', 'PUT', 'DELETE']);
    for (const call of calls) {
      expect(call.init?.headers).toMatchObject({ Authorization: 'Bearer tok' });
    }
  });

  it('never echoes the token in thrown error messages', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse({ status: 'error', message: 'Unauthorized' }, 401)
    );
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      authToken: 'super-secret-token',
      fetchFn,
    });

    await expect(client.clearServerLogs()).rejects.toThrow(/Unauthorized/);
    await expect(client.clearServerLogs()).rejects.not.toThrow(/super-secret-token/);
  });
});

describe('ServerApiClient — per-request token provider (Phase 5F — Task F3)', () => {
  it('resolves the token from the SecureStore-backed provider on every request', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    // Simulates SecureStore: each call re-reads the (mutable) secret.
    let storedToken: string | null = 'token-v1';
    const client = new ServerApiClient({
      baseUrl: 'http://h:5000',
      authTokenProvider: async () => storedToken,
      fetchFn,
    });

    await client.listRules();
    expect(calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer token-v1' });

    // Token rotated in SecureStore → the next request picks it up (no stale copy).
    storedToken = 'token-v2';
    await client.listRules();
    expect(calls[1].init?.headers).toMatchObject({ Authorization: 'Bearer token-v2' });
  });

  it('omits the Authorization header when the provider resolves null/empty', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse([]));
    const client = new ServerApiClient({
      baseUrl: 'http://h:5000',
      authTokenProvider: async () => null,
      fetchFn,
    });

    await client.listRules();
    const headers = (calls[0].init?.headers ?? {}) as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();

    await client.listRules();
    const headers2 = (calls[1].init?.headers ?? {}) as Record<string, string>;
    expect(headers2['Authorization']).toBeUndefined();
  });

  it('provider errors surface as ServerApiError without a leaked token', async () => {
    const { fetchFn } = makeFetch(() => jsonResponse([]));
    const client = new ServerApiClient({
      baseUrl: 'http://h:5000',
      authTokenProvider: async () => {
        throw new Error('securestore boom super-secret');
      },
      fetchFn,
    });

    await expect(client.listRules()).rejects.toMatchObject({ name: 'ServerApiError' });
    await expect(client.listRules()).rejects.not.toThrow(/super-secret/);
  });

  it('trims tokens coming from the provider', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({
      baseUrl: 'http://h:5000',
      authTokenProvider: async () => '  padded-token  ',
      fetchFn,
    });

    await client.listRules();
    expect(calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer padded-token' });
  });
});

describe('ServerApiClient — command dispatch (WSS → SSE migration, POST /api/cmd)', () => {
  it('buildStreamUrl appends /api/stream to the REST base URL', () => {
    expect(buildStreamUrl('https://192.168.1.15:5000')).toBe(
      'https://192.168.1.15:5000/api/stream'
    );
    expect(buildStreamUrl('http://h:5000/')).toBe('http://h:5000/api/stream');
  });

  it('sendCommand posts the compact command JSON to /api/cmd with Content-Type + Bearer', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.15:5000',
      authToken: 'cmd-token',
      fetchFn,
    });

    const result = await client.sendCommand({
      device: 'DOOR',
      id: 1,
      action: 'OPEN',
      data: { tagId: 'C44E0307', tagLen: 4 },
    });

    expect(calls[0].input).toBe('http://192.168.1.15:5000/api/cmd');
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer cmd-token',
    });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      device: 'DOOR',
      id: 1,
      action: 'OPEN',
      data: { tagId: 'C44E0307', tagLen: 4 },
    });
    expect(result.status).toBe('ok');
  });

  it('sendCommand normalizes a missing data field to {} (server requires data present-or-absent)', async () => {
    const { fetchFn, calls } = makeFetch(() => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await client.sendCommand({ device: 'LIGHT', id: 1, action: 'OFF' });

    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      device: 'LIGHT',
      id: 1,
      action: 'OFF',
      data: {},
    });
  });

  it('maps HTTP 503 (broker not connected) to ServerApiError with the server message', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse({ status: 'failed', message: 'MQTT broker not connected' }, 503)
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await expect(client.sendCommand({ device: 'LIGHT', id: 1, action: 'ON' })).rejects.toMatchObject({
      name: 'ServerApiError',
      status: 503,
      message: 'MQTT broker not connected',
    });
  });

  it('maps HTTP 401 (hardened auth) and HTTP 429 (rate limited) to their statuses', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse({ status: 'error', message: 'Unauthorized' }, 401)
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });
    await expect(client.sendCommand({ device: 'LIGHT', id: 1, action: 'ON' })).rejects.toMatchObject({
      status: 401,
      message: 'Unauthorized',
    });

    const { fetchFn: fetchFn2 } = makeFetch(() =>
      jsonResponse({ status: 'error', message: 'Too Many Requests' }, 429)
    );
    const client2 = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn: fetchFn2 });
    await expect(
      client2.sendCommand({ device: 'LIGHT', id: 1, action: 'ON' })
    ).rejects.toMatchObject({ status: 429, message: 'Too Many Requests' });
  });

  it('maps HTTP 400 (payload validation) to ServerApiError with the validation message', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse(
        { status: 'error', message: "Invalid action 'CLOSED' for DOOR (allowed: OPEN, CLOSE)" },
        400
      )
    );
    const client = new ServerApiClient({ baseUrl: 'http://h:5000', fetchFn });

    await expect(client.sendCommand({ device: 'DOOR', id: 1, action: 'CLOSED' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('CLOSED'),
    });
  });
});

describe('parseQuickSetupPayload (1-paste demo setup)', () => {
  it('parses smarthome://setup HTTPS URL + valid token cleanly', async () => {
    const { parseQuickSetupPayload } = await import('../serverApiClient');
    const token = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
    const raw = `smarthome://setup?url=${encodeURIComponent('https://192.168.102.160:8443')}&token=${encodeURIComponent(token)}`;
    expect(parseQuickSetupPayload(raw)).toEqual({
      valid: true,
      host: '192.168.102.160',
      port: 8443,
      scheme: 'https',
      token,
    });
  });

  it('parses legacy HTTP setup URL without token and defaults port to 5000', async () => {
    const { parseQuickSetupPayload } = await import('../serverApiClient');
    const raw = `smarthome://setup?url=${encodeURIComponent('http://192.168.137.1')}`;
    expect(parseQuickSetupPayload(raw)).toEqual({
      valid: true,
      host: '192.168.137.1',
      port: 5000,
      scheme: 'http',
    });
  });

  it('parses JSON fallback payload cleanly', async () => {
    const { parseQuickSetupPayload } = await import('../serverApiClient');
    const token = 'demo-token-1234567890';
    const raw = JSON.stringify({ url: 'https://10.0.0.5:8443', token });
    expect(parseQuickSetupPayload(raw)).toEqual({
      valid: true,
      host: '10.0.0.5',
      port: 8443,
      scheme: 'https',
      token,
    });
  });

  it('rejects userinfo spoofing, invalid schemes, short tokens, and oversized payloads', async () => {
    const { parseQuickSetupPayload } = await import('../serverApiClient');
    expect(parseQuickSetupPayload('')).toEqual({ valid: false, reason: 'empty' });
    expect(parseQuickSetupPayload('https://192.168.1.10:8443')).toEqual({
      valid: false,
      reason: 'format',
    });
    expect(
      parseQuickSetupPayload(
        `smarthome://setup?url=${encodeURIComponent('https://evil@192.168.1.10:8443')}`
      )
    ).toEqual({ valid: false, reason: 'invalid_url' });
    expect(
      parseQuickSetupPayload(
        `smarthome://setup?url=${encodeURIComponent('javascript://alert(1)')}`
      )
    ).toEqual({ valid: false, reason: 'invalid_url' });
    expect(
      parseQuickSetupPayload(
        `smarthome://setup?url=${encodeURIComponent('https://192.168.1.10:8443')}&token=short`
      )
    ).toEqual({ valid: false, reason: 'invalid_token' });
    expect(
      parseQuickSetupPayload(`smarthome://setup?url=https://1.2.3.4:8443&token=${'a'.repeat(3000)}`)
    ).toEqual({ valid: false, reason: 'format' });
  });
});
