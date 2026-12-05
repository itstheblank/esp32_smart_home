import { describe, it, expect, vi } from 'vitest';
import { ServerApiClient, buildServerBaseUrl } from '../services/serverApiClient';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

type FetchCalls = [string, RequestInit][];

function requestHeaders(fetchMock: { mock: { calls: unknown[][] } }): Record<string, string> {
  const calls = fetchMock.mock.calls as unknown as FetchCalls;
  const last = calls[calls.length - 1];
  return (last?.[1]?.headers ?? {}) as Record<string, string>;
}

describe('ServerApiClient Bearer token (Task 4)', () => {
  it('attaches Authorization: Bearer header on requests when authToken is set', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      authToken: '  task4-token  ',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await client.clearServerLogs();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = requestHeaders(fetchMock);
    expect(headers['Authorization']).toBe('Bearer task4-token');
  });

  it('omits the Authorization header when authToken is empty or undefined', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await client.listRules();

    const headers = requestHeaders(fetchMock);
    expect(headers['Authorization']).toBeUndefined();
    expect(headers['Content-Type']).toBeUndefined();
  });

  it('attaches the token on GET, POST, PUT and DELETE alike', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      authToken: 'tok',
      fetchFn: fetchMock as unknown as typeof fetch,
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

    const calls = fetchMock.mock.calls as unknown as FetchCalls;
    const methods = calls.map(([, init]) => init?.method ?? 'GET');
    expect(methods).toEqual(['GET', 'POST', 'PUT', 'DELETE']);
    for (const [, init] of calls) {
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer tok' });
    }
  });

  it('never echoes the token in thrown error messages', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ status: 'error', message: 'Unauthorized' }, 401)
    );
    const client = new ServerApiClient({
      baseUrl: 'http://192.168.1.50:5000',
      authToken: 'super-secret-token',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await expect(client.clearServerLogs()).rejects.toThrow(/Unauthorized/);
    await expect(client.clearServerLogs()).rejects.not.toThrow(/super-secret-token/);
  });

  it('still resolves base URLs exactly as before (regression guard)', () => {
    expect(buildServerBaseUrl('192.168.1.50')).toBe('http://192.168.1.50:5000');
    expect(buildServerBaseUrl('http://192.168.1.50:9000/api')).toBe('http://192.168.1.50:5000');
    expect(buildServerBaseUrl('')).toBe('http://127.0.0.1:5000');
  });
});
