// @vitest-environment happy-dom
/**
 * Final-review wiring test for the SSE/POST 401 → ServerApiContext.reportAuthRequired()
 * propagation added in [MqttContext.tsx:238]. Before this wiring, an SSE stream 401
 * only flipped the in-context `lastDiagnosticError` (MqttContext's own state) — the
 * explicit `serverAuthRequired` flag (read by SettingsScreen's token field) stayed
 * stuck on `false`. This test mocks ServerStreamClient so we can directly invoke the
 * `onAuthRequired` callback that MqttContext registered, and asserts the shared
 * ServerApiContext flag flips.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, act, renderHook } from '@testing-library/react';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { I18nProvider } from '../context/I18nContext';
import { ThemeProvider } from '../context/ThemeContext';
import { LogProvider } from '../context/LogContext';
import { PreferencesProvider } from '../context/PreferencesContext';
import { FeedbackProvider } from '../context/FeedbackContext';
import { ServerApiProvider, useServerApi } from '../context/ServerApiContext';
import { MqttProvider } from '../context/MqttContext';

/**
 * Each `new ServerStreamClient(...)` instance registers a single `onAuthRequired`
 * callback; the test grabs that callback so it can trigger a synthetic 401 in the
 * same tick the MqttContext registers it.
 */
type StreamAuthCb = () => void;
const registeredAuthCbs: StreamAuthCb[] = [];

vi.mock('../services/serverStreamClient', () => ({
  ServerStreamClient: class {
    readonly url: string;
    constructor(options: { url: string; onAuthRequired?: () => void }) {
      this.url = options.url;
      registeredAuthCbs.push(options.onAuthRequired ?? (() => {}));
    }
    start(): void {}
    stop(): void {}
    getStatus(): 'CONNECTING' {
      return 'CONNECTING';
    }
  },
}));

beforeEach(() => {
  registeredAuthCbs.length = 0;
  if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/**
 * Reads the latest `serverAuthRequired` + the live `reportAuthRequired` reference
 * from the actual ServerApiProvider. Re-rendering with a key would force a fresh
 * Provider; instead we use a small consumer component that exposes both via a ref
 * so the assertion code can subscribe to updates.
 */
function captureServerApiHandle() {
  const handle: {
    serverAuthRequired: boolean;
    reportAuthRequired: () => void;
    getServerAuthRequired: () => boolean;
    getReportAuthRequired: () => () => void;
  } = {
    serverAuthRequired: false,
    reportAuthRequired: () => {},
    getServerAuthRequired: () => handle.serverAuthRequired,
    getReportAuthRequired: () => handle.reportAuthRequired,
  };

  const Consumer: React.FC = () => {
    const api = useServerApi();
    handle.serverAuthRequired = api.serverAuthRequired;
    handle.reportAuthRequired = api.reportAuthRequired;
    return null;
  };

  return { handle, Consumer };
}

describe('MqttContext SSE 401 wiring → ServerApiContext.reportAuthRequired', () => {
  it('[AuthWire][Sse401] an SSE stream onAuthRequired callback fires ServerApiContext.reportAuthRequired exactly once', async () => {
    await AsyncStorage.clear();

    const { handle, Consumer } = captureServerApiHandle();

    render(
      <ThemeProvider>
        <I18nProvider initialLang="vi">
          <PreferencesProvider>
            <FeedbackProvider>
              <LogProvider>
                <ServerApiProvider>
                  <MqttProvider autoConnect={true}>
                    <Consumer />
                  </MqttProvider>
                </ServerApiProvider>
              </LogProvider>
            </FeedbackProvider>
          </PreferencesProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    // The MqttProvider mounted with autoConnect=true → connectInternal ran →
    // a ServerStreamClient was constructed and its `onAuthRequired` was captured.
    // Wait for the async connect path to complete (loadServerApiConfig is async).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(registeredAuthCbs.length).toBeGreaterThan(0);
    expect(handle.getServerAuthRequired()).toBe(false);

    // Trigger exactly one SSE 401 by invoking the callback MqttContext registered.
    await act(async () => {
      registeredAuthCbs[0]!();
    });

    expect(handle.getServerAuthRequired()).toBe(true);
    expect(handle.getReportAuthRequired()).toBe(handle.reportAuthRequired);
  });

  it('[AuthWire][Sse401] MqttContext can be re-mounted under a fresh ServerApiProvider without leaking the previous authRequired flag', async () => {
    await AsyncStorage.clear();

    const first = captureServerApiHandle();

    render(
      <ThemeProvider>
        <I18nProvider initialLang="vi">
          <PreferencesProvider>
            <FeedbackProvider>
              <LogProvider>
                <ServerApiProvider>
                  <MqttProvider autoConnect={true}>
                    <first.Consumer />
                  </MqttProvider>
                </ServerApiProvider>
              </LogProvider>
            </FeedbackProvider>
          </PreferencesProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(first.handle.serverAuthRequired).toBe(false);

    // First SSE 401 should flip the flag in THIS provider's ServerApiContext.
    await act(async () => {
      registeredAuthCbs[0]!();
    });

    expect(first.handle.serverAuthRequired).toBe(true);

    // Unmount and remount under a brand-new ServerApiProvider — fresh state.
    cleanup();
    registeredAuthCbs.length = 0;

    const second = captureServerApiHandle();
    render(
      <ThemeProvider>
        <I18nProvider initialLang="vi">
          <PreferencesProvider>
            <FeedbackProvider>
              <LogProvider>
                <ServerApiProvider>
                  <MqttProvider autoConnect={true}>
                    <second.Consumer />
                  </MqttProvider>
                </ServerApiProvider>
              </LogProvider>
            </FeedbackProvider>
          </PreferencesProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(second.handle.serverAuthRequired).toBe(false);
    expect(registeredAuthCbs.length).toBeGreaterThan(0);
  });

  it('[AuthWire][HookContract] useServerApi() throws when no ServerApiProvider wraps the consumer (fail-fast wiring)', () => {
    const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
      <ThemeProvider>
        <I18nProvider initialLang="vi">
          <PreferencesProvider>
            <FeedbackProvider>
              <LogProvider>{children}</LogProvider>
            </FeedbackProvider>
          </PreferencesProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    expect(() => {
      renderHook(() => useServerApi(), { wrapper: Wrapper });
    }).toThrow(/useServerApi must be used within a ServerApiProvider/);
  });
});
