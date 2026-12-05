// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { ThemeProvider } from '../context/ThemeContext';
import { I18nProvider } from '../context/I18nContext';
import { SettingsScreen } from '../screens/SettingsScreen';

// Mock the broker connection context: the RFID whitelist is fetched from
// `http://<brokerHost>:5000/api/rfid`.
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
    connect: vi.fn(),
    disconnect: vi.fn(),
  }),
}));

const SERVER_BASE = 'http://192.168.1.50:5000';

const masterCard = {
  uid: 'C44E0307',
  cardName: 'Master Card',
  ownerName: 'Admin Root',
  isActive: true,
  registeredAt: '2026-01-01T00:00:00+00:00',
};

const memberCard = {
  uid: 'A1B2C3D4',
  cardName: 'Member Card',
  isActive: false,
  registeredAt: '2026-01-02T00:00:00+00:00',
};

let cardsState: any[];
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  cardsState = [{ ...masterCard }, { ...memberCard }];
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (url === `${SERVER_BASE}/api/rfid` && method === 'GET') {
      return jsonResponse(cardsState);
    }
    if (url === `${SERVER_BASE}/api/rfid` && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      if (cardsState.some((c) => c.uid === body.uid.replace(/[\s:-]+/g, '').toUpperCase())) {
        return jsonResponse(
          { status: 'error', message: `Card with UID ${body.uid} already exists` },
          409
        );
      }
      const created = {
        isActive: true,
        registeredAt: '2026-12-05T00:00:00+00:00',
        ...body,
        uid: body.uid.replace(/[\s:-]+/g, '').toUpperCase(),
      };
      cardsState = [...cardsState, created];
      return jsonResponse({ status: 'ok', card: created }, 201);
    }
    if (url.startsWith(`${SERVER_BASE}/api/rfid/`) && method === 'PUT') {
      const uid = decodeURIComponent(url.split('/')[5]);
      const body = JSON.parse(String(init?.body));
      const card = cardsState.find((c) => c.uid === uid);
      if (!card) return jsonResponse({ status: 'error', message: 'RFID card not found' }, 404);
      Object.assign(card, body);
      return jsonResponse({ status: 'ok', card });
    }
    if (url.startsWith(`${SERVER_BASE}/api/rfid/`) && method === 'DELETE') {
      const uid = decodeURIComponent(url.split('/')[5]);
      cardsState = cardsState.filter((c) => c.uid !== uid);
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
        <SettingsScreen />
      </I18nProvider>
    </ThemeProvider>
  );
}

describe('SettingsScreen — dynamic RFID whitelist (RfidCardView)', () => {
  it('replaces the hardcoded cards with dynamic cards fetched from GET /api/rfid', async () => {
    renderScreen();

    expect(await screen.findByText('Master Card — Admin Root')).toBeTruthy();
    expect(screen.getByText('Member Card')).toBeTruthy();
    expect(screen.getByText(/C44E0307/)).toBeTruthy();
    expect(screen.getByText(/A1B2C3D4/)).toBeTruthy();
    expect(screen.getByText(/Hoạt động/)).toBeTruthy();
    expect(screen.getByText(/Đã tắt/)).toBeTruthy();

    // The old static JSX must be gone.
    expect(screen.queryByText('F3 44 2E 12 (Admin Root)')).toBeNull();
    expect(screen.queryByText('A1 B2 C3 D4 (Family Member)')).toBeNull();

    const [calledUrl] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe(`${SERVER_BASE}/api/rfid`);
  });

  it('adds a card via POST /api/rfid from UID + Card Name + Owner inputs', async () => {
    renderScreen();
    await screen.findByText('Master Card — Admin Root');

    fireEvent.change(screen.getByPlaceholderText('C4 4E 03 07'), {
      target: { value: 'de ad be ef' },
    });
    fireEvent.change(screen.getByPlaceholderText('Master Card'), {
      target: { value: 'Guest Card' },
    });
    fireEvent.change(screen.getByPlaceholderText('Admin'), {
      target: { value: 'Guest' },
    });
    fireEvent.click(screen.getByText('Thêm thẻ'));

    await waitFor(() => {
      expect(screen.getByText('Guest Card — Guest')).toBeTruthy();
    });

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => url === `${SERVER_BASE}/api/rfid` && init?.method === 'POST'
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(String(postCall![1].body))).toEqual({
      uid: 'de ad be ef',
      cardName: 'Guest Card',
      ownerName: 'Guest',
      isActive: true,
    });
  });

  it('shows the duplicate UID (409) server message inline', async () => {
    renderScreen();
    await screen.findByText('Master Card — Admin Root');

    fireEvent.change(screen.getByPlaceholderText('C4 4E 03 07'), {
      target: { value: 'C44E0307' },
    });
    fireEvent.change(screen.getByPlaceholderText('Master Card'), {
      target: { value: 'Duplicate' },
    });
    fireEvent.click(screen.getByText('Thêm thẻ'));

    expect(await screen.findByText('Card with UID C44E0307 already exists')).toBeTruthy();
  });

  it('requires UID and Card Name before submitting', async () => {
    renderScreen();
    await screen.findByText('Master Card — Admin Root');

    fireEvent.click(screen.getByText('Thêm thẻ'));

    expect(await screen.findByText('UID (Hex) — required')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('toggles card active state via PUT /api/rfid/:uid', async () => {
    renderScreen();
    await screen.findByText('Master Card — Admin Root');

    fireEvent.click(screen.getByTestId('rfid-switch-C44E0307'));

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(
        ([url, init]) => url === `${SERVER_BASE}/api/rfid/C44E0307` && init?.method === 'PUT'
      );
      expect(putCall).toBeTruthy();
      expect(JSON.parse(String(putCall![1].body))).toEqual({ isActive: false });
    });
  });

  it('deletes a card via DELETE /api/rfid/:uid', async () => {
    renderScreen();
    await screen.findByText('Master Card — Admin Root');

    fireEvent.click(screen.getByTestId('rfid-delete-A1B2C3D4'));

    await waitFor(() => {
      expect(screen.queryByText('Member Card')).toBeNull();
    });
    const deleteCall = fetchMock.mock.calls.find(
      ([url, init]) => url === `${SERVER_BASE}/api/rfid/A1B2C3D4` && init?.method === 'DELETE'
    );
    expect(deleteCall).toBeTruthy();
  });

  it('shows a load error when the server is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('fetch failed')))
    );

    renderScreen();

    expect(await screen.findByText('Không thể tải danh sách thẻ từ máy chủ.')).toBeTruthy();
  });
});
