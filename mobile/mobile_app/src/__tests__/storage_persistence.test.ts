import { describe, it, expect, vi, beforeEach } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ASYNC_CONFIG, type StructuredLogEvent } from '@repo/contracts';
import {
  STORAGE_KEYS,
  loadUnlockedState,
  saveUnlockedState,
  loadSavedTab,
  saveTab,
  loadThemeMode,
  saveThemeMode,
  loadLanguageCode,
  saveLanguageCode,
  loadBrokerConfig,
  saveBrokerConfig,
  loadCachedLogs,
  saveCachedLogs,
  DEFAULT_NOTIFICATION_CONFIG,
  DEFAULT_SENSORY_CONFIG,
  DOOR_OPEN_THRESHOLD_OPTIONS,
  loadNotificationConfig,
  saveNotificationConfig,
  loadSensoryConfig,
  saveSensoryConfig,
  sanitizeNotificationConfig,
  sanitizeSensoryConfig,
  isStorageDegraded,
  resetStorageDegradedFlag,
  loadGuideDismissed,
  saveGuideDismissed,
} from '../services/appStorage';

const DEFAULT_BROKER = {
  host: '192.168.137.1',
  port: 8083,
  path: '/mqtt',
  clientId: 'App_Mobile_test',
  keepAlive: 30,
  useSsl: false,
};

const makeLog = (index: number): StructuredLogEvent => ({
  id: `evt_${index}`,
  timestamp: '2026-12-12T10:00:00.000Z',
  timeFormatted: '10:00:00',
  category: 'LIGHT',
  level: 'INFO',
  translationKey: 'LOG_LIGHT_ON',
  params: {},
});

describe('AppStorage Production Persistence & Fail-Closed Hydration', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    resetStorageDegradedFlag();
    vi.restoreAllMocks();
  });

  it('[Storage][AppState] persists and restores unlock flag, tab, theme mode, and language', async () => {
    expect(await loadUnlockedState()).toBeNull();
    await saveUnlockedState(true);
    expect(await loadUnlockedState()).toBe(true);
    await saveUnlockedState(false);
    expect(await loadUnlockedState()).toBe(false);

    await saveTab('events');
    expect(await loadSavedTab()).toBe('events');

    await saveThemeMode(true);
    expect(await loadThemeMode()).toBe(true);
    await saveThemeMode(false);
    expect(await loadThemeMode()).toBe(false);

    await saveLanguageCode('en');
    expect(await loadLanguageCode()).toBe('en');
    await saveLanguageCode('vi');
    expect(await loadLanguageCode()).toBe('vi');
  });

  it('[Storage][FailClosed] rejects unknown tabs, invalid language codes, and corrupt JSON safely', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.TAB, 'invalid_tab');
    expect(await loadSavedTab()).toBeNull();

    await AsyncStorage.setItem(STORAGE_KEYS.LANG, 'fr');
    expect(await loadLanguageCode()).toBeNull();

    await AsyncStorage.setItem(STORAGE_KEYS.BROKER_CONFIG, '{corrupt json');
    expect(await loadBrokerConfig(DEFAULT_BROKER)).toEqual(DEFAULT_BROKER);

    await AsyncStorage.setItem(STORAGE_KEYS.LOGS_CACHE, 'not-an-array');
    expect(await loadCachedLogs()).toEqual([]);
  });

  it('[Storage][Broker] persists valid broker config and sanitizes out-of-range port/host on hydration', async () => {
    const custom = { ...DEFAULT_BROKER, host: '192.168.1.50', port: 9001, path: '/ws' };
    await saveBrokerConfig(custom);
    expect(await loadBrokerConfig(DEFAULT_BROKER)).toEqual(custom);

    // Corrupted partial config with invalid port & empty host falls back to safe defaults
    await AsyncStorage.setItem(
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({ host: '   ', port: 99999, keepAlive: -5, path: '/ok' })
    );
    const hydrated = await loadBrokerConfig(DEFAULT_BROKER);
    expect(hydrated.host).toBe(DEFAULT_BROKER.host);
    expect(hydrated.port).toBe(DEFAULT_BROKER.port);
    expect(hydrated.keepAlive).toBe(DEFAULT_BROKER.keepAlive);
    expect(hydrated.path).toBe('/ok');
  });

  it('[Storage][MultiUserClientId] never shares persisted clientId across tabs/sessions and rejects reserved ESP32 clientId', async () => {
    // Tab 1 saves broker config
    await saveBrokerConfig({ ...DEFAULT_BROKER, host: '127.0.0.1', clientId: 'App_Mobile_tab1' });
    const rawSaved = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.BROKER_CONFIG)) ?? '{}');
    expect(rawSaved.clientId).toBeUndefined();

    // Even if legacy storage contains an old clientId or reserved ESP32 ID, Tab 2 uses its own ephemeral clientId
    await AsyncStorage.setItem(
      STORAGE_KEYS.BROKER_CONFIG,
      JSON.stringify({ host: '127.0.0.1', port: 8083, clientId: 'ESP32_SmartHome_Core' })
    );
    const tab2Defaults = { ...DEFAULT_BROKER, clientId: 'App_Mobile_web_tab2fresh' };
    const tab2Hydrated = await loadBrokerConfig(tab2Defaults);
    expect(tab2Hydrated.host).toBe('127.0.0.1');
    expect(tab2Hydrated.clientId).toBe('App_Mobile_web_tab2fresh');
  });

  it('[Storage][Logs] caps hydrated log cache at RING_BUFFER_MAX_SIZE (50) and drops malformed entries', async () => {
    const mixed = [
      ...Array.from({ length: 60 }, (_, i) => makeLog(i + 1)),
      { bad: 'entry' } as unknown as StructuredLogEvent,
    ];
    await AsyncStorage.setItem(STORAGE_KEYS.LOGS_CACHE, JSON.stringify(mixed));

    const restored = await loadCachedLogs();
    expect(restored).toHaveLength(ASYNC_CONFIG.RING_BUFFER_MAX_SIZE);
    expect(restored[0]?.id).toBe('evt_1');
    expect(restored[49]?.id).toBe('evt_50');

    await saveCachedLogs([makeLog(99)]);
    expect((await loadCachedLogs()).map((l) => l.id)).toEqual(['evt_99']);
  });

  it('[Storage][Settings] persists notification toggles & guide dismissal and sanitizes corrupt values', async () => {
    await saveNotificationConfig({ ...DEFAULT_NOTIFICATION_CONFIG, doorToggle: false });
    const restored = await loadNotificationConfig();
    expect(restored?.doorToggle).toBe(false);
    expect(restored?.lightToggle).toBe(true);

    // Corrupt notification JSON falls back safely to defaults
    await AsyncStorage.setItem(STORAGE_KEYS.NOTIF_CONFIG, '{corrupt');
    expect(await loadNotificationConfig()).toEqual(DEFAULT_NOTIFICATION_CONFIG);

    await saveGuideDismissed(true);
    expect(await loadGuideDismissed()).toBe(true);
  });

  it('[Storage][NotificationThreshold] persists doorOpenThresholdSec (30/60/120) and rejects unsupported values fail-closed', async () => {
    expect(DOOR_OPEN_THRESHOLD_OPTIONS).toEqual([30, 60, 120]);
    expect(DEFAULT_NOTIFICATION_CONFIG.doorOpenThresholdSec).toBe(60);

    await saveNotificationConfig({
      ...DEFAULT_NOTIFICATION_CONFIG,
      doorOpenThresholdSec: 120,
      securityAck: false,
    });
    const restored = await loadNotificationConfig();
    expect(restored?.doorOpenThresholdSec).toBe(120);
    expect(restored?.securityAck).toBe(false);

    // Invalid threshold values fall back to default 60s
    expect(sanitizeNotificationConfig({ doorOpenThresholdSec: 45 }).doorOpenThresholdSec).toBe(60);
    expect(sanitizeNotificationConfig({ doorOpenThresholdSec: -10 }).doorOpenThresholdSec).toBe(60);
    expect(sanitizeNotificationConfig({ doorOpenThresholdSec: '30' }).doorOpenThresholdSec).toBe(60);
  });

  it('[Storage][Sensory] persists SensoryConfig and sanitizes malformed or partial payloads safely', async () => {
    expect(await loadSensoryConfig()).toBeNull();

    const custom = {
      ...DEFAULT_SENSORY_CONFIG,
      hapticsEnabled: false,
      soundEnabled: true,
      uiClickSounds: true,
      soundVolume: 'subtle' as const,
    };
    await saveSensoryConfig(custom);
    expect(await loadSensoryConfig()).toEqual(custom);

    // Malformed partial payload falls back field-by-field
    const sanitized = sanitizeSensoryConfig({
      hapticsEnabled: 'yes',
      soundEnabled: false,
      uiClickSounds: 1,
      soundVolume: 'ear-piercing',
    });
    expect(sanitized).toEqual({
      hapticsEnabled: DEFAULT_SENSORY_CONFIG.hapticsEnabled,
      soundEnabled: false,
      uiClickSounds: DEFAULT_SENSORY_CONFIG.uiClickSounds,
      soundVolume: DEFAULT_SENSORY_CONFIG.soundVolume,
    });

    await AsyncStorage.setItem(STORAGE_KEYS.SENSORY_CONFIG, '{bad json');
    expect(await loadSensoryConfig()).toEqual(DEFAULT_SENSORY_CONFIG);
  });

  it('[Storage][IOError] fails closed without throwing and sets storageDegraded flag when AsyncStorage rejects', async () => {
    expect(isStorageDegraded()).toBe(false);
    vi.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('Disk I/O error'));
    expect(await loadSavedTab()).toBeNull();
    expect(isStorageDegraded()).toBe(true);

    resetStorageDegradedFlag();
    vi.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('Quota exceeded'));
    await expect(saveTab('settings')).resolves.toBe(false);
    expect(isStorageDegraded()).toBe(true);
    resetStorageDegradedFlag();
  });
});
