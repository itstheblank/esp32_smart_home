// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { RulesScreen } from '../screens/RulesScreen';

// Mock the broker connection context: RulesScreen derives the server base URL
// (http://<brokerHost>:5000) from `useMqtt().brokerConfig.host`.
vi.mock('../context/MqttContext', () => ({
  useMqtt: () => ({
    brokerConfig: {
      host: '192.168.1.50',
      port: 8083,
      path: '/mqtt',
      clientId: 'vitest-client',
      keepAlive: 30,
      useSsl: false,
    },
    isConnected: true,
  }),
}));

const SERVER_BASE = 'http://192.168.1.50:5000';

const sampleRule = {
  id: 'abc123',
  name: 'Motion -> Light ON',
  enabled: true,
  match: { device: 'MOTION_SENSOR', id: null },
  logic: 'AND',
  conditions: [{ field: 'action', operator: 'eq', value: 'MOTION_DETECTED' }],
  actions: [{ type: 'command', device: 'LIGHT', id: 1, action: 'ON' }],
  cooldownSec: 0,
  triggerCount: 7,
};

let rulesState: any[];
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  rulesState = [{ ...sampleRule }];
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (url === `${SERVER_BASE}/api/rules` && method === 'GET') {
      return jsonResponse(rulesState);
    }
    if (url === `${SERVER_BASE}/api/rules` && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      // Simulate the server's protected-policy 400 (e.g. a rejected DOOR OPEN
      // payload) so the inline error path is exercised end-to-end.
      if (body.name === 'Evil door rule') {
        return jsonResponse(
          { status: 'error', message: 'Protected policy: dynamic rules cannot issue DOOR OPEN' },
          400
        );
      }
      const created = { ...body, id: 'def456', triggerCount: 0 };
      rulesState = [...rulesState, created];
      return jsonResponse({ status: 'ok', rule: created }, 201);
    }
    if (/\/api\/rules\/[^/]+\/toggle$/.test(url) && method === 'POST') {
      const id = url.split('/')[5];
      const rule = rulesState.find((r) => r.id === id);
      rule.enabled = !rule.enabled;
      return jsonResponse({ status: 'ok', rule });
    }
    if (/\/api\/rules\/[^/]+$/.test(url) && method === 'DELETE') {
      const id = decodeURIComponent(url.split('/')[5]);
      rulesState = rulesState.filter((r) => r.id !== id);
      return jsonResponse({ status: 'ok' });
    }
    return jsonResponse({ error: 'Not Found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderScreen() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <RulesScreen />
      </I18nProvider>
    </ThemeProvider>
  );
}

describe('RulesScreen (server-synced automation rules)', () => {
  it('lists rules fetched from GET /api/rules with match, actions and trigger count', async () => {
    renderScreen();

    expect(await screen.findByText('Motion -> Light ON')).toBeTruthy();
    expect(screen.getByText(/When: MOTION_SENSOR/)).toBeTruthy();
    expect(screen.getByText(/If: action eq MOTION_DETECTED/)).toBeTruthy();
    expect(screen.getByText(/Then: LIGHT ON/)).toBeTruthy();
    expect(screen.getByText('Kích hoạt: 7 lần')).toBeTruthy();

    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe(`${SERVER_BASE}/api/rules`);
    expect(calledInit?.method ?? 'GET').toBe('GET');
  });

  it('creates a rule via POST /api/rules from the collapsible form', async () => {
    renderScreen();
    await screen.findByText('Motion -> Light ON');

    fireEvent.click(screen.getByText('+ Thêm Quy Tắc'));

    const nameInput = screen.getByPlaceholderText('e.g. Motion -> Light ON');
    fireEvent.change(nameInput, { target: { value: 'Night motion notify' } });

    fireEvent.click(screen.getByText('Tạo Quy Tắc'));

    await waitFor(() => {
      expect(screen.getByText('Night motion notify')).toBeTruthy();
    });

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => url === `${SERVER_BASE}/api/rules` && init?.method === 'POST'
    );
    expect(postCall).toBeTruthy();
    const payload = JSON.parse(String(postCall![1].body));
    expect(payload.name).toBe('Night motion notify');
    expect(payload.match).toEqual({ device: 'MOTION_SENSOR', id: null });
    expect(payload.actions[0]).toMatchObject({ type: 'command', device: 'LIGHT', action: 'ON' });
  });

  it('requires a rule name before submitting (inline validation)', async () => {
    renderScreen();
    await screen.findByText('Motion -> Light ON');

    fireEvent.click(screen.getByText('+ Thêm Quy Tắc'));
    fireEvent.click(screen.getByText('Tạo Quy Tắc'));

    expect(await screen.findByText('Tên quy tắc — required')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('surfaces server validation errors inline (DOOR OPEN policy)', async () => {
    renderScreen();
    await screen.findByText('Motion -> Light ON');

    fireEvent.click(screen.getByText('+ Thêm Quy Tắc'));
    fireEvent.change(screen.getByPlaceholderText('e.g. Motion -> Light ON'), {
      target: { value: 'Evil door rule' },
    });
    fireEvent.click(screen.getByText('Tạo Quy Tắc'));

    expect(
      await screen.findByText('Protected policy: dynamic rules cannot issue DOOR OPEN')
    ).toBeTruthy();
    // The form stays open so the user can fix the payload.
    expect(screen.getByText('Tạo Quy Tắc')).toBeTruthy();
  });

  it('toggles a rule through POST /api/rules/:id/toggle', async () => {
    renderScreen();
    await screen.findByText('Motion -> Light ON');

    fireEvent.click(screen.getByTestId('rule-switch-abc123'));

    await waitFor(() => {
      const toggleCall = fetchMock.mock.calls.find(
        ([url, init]) => url === `${SERVER_BASE}/api/rules/abc123/toggle` && init?.method === 'POST'
      );
      expect(toggleCall).toBeTruthy();
    });
    // The switch reflects the server-returned state (enabled -> false).
    const checkbox = screen.getByTestId('rule-switch-abc123') as HTMLInputElement;
    await waitFor(() => expect(checkbox.checked).toBe(false));
  });

  it('deletes a rule through DELETE /api/rules/:id', async () => {
    renderScreen();
    await screen.findByText('Motion -> Light ON');

    fireEvent.click(screen.getByTestId('rule-delete-abc123'));

    await waitFor(() => {
      expect(screen.queryByText('Motion -> Light ON')).toBeNull();
    });
    const deleteCall = fetchMock.mock.calls.find(
      ([url, init]) => url === `${SERVER_BASE}/api/rules/abc123` && init?.method === 'DELETE'
    );
    expect(deleteCall).toBeTruthy();
  });

  it('shows the offline notice when the server is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('fetch failed')))
    );

    renderScreen();

    expect(
      await screen.findByText(
        'Không thể kết nối máy chủ (:5000). Kiểm tra mạng hoặc địa chỉ Broker.'
      )
    ).toBeTruthy();
  });
});
