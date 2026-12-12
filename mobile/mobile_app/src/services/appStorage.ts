import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ASYNC_CONFIG, type StructuredLogEvent } from '@repo/contracts';
import type { LanguageCode } from '../constants/translations';
import { generateEphemeralClientId, isReservedClientId } from './connectionLifecycle';

export type AppTab = 'home' | 'events' | 'settings';

export interface PersistedBrokerConfig {
  host: string;
  port: number;
  path: string;
  clientId: string;
  keepAlive: number;
  useSsl: boolean;
}

export const DOOR_OPEN_THRESHOLD_OPTIONS = [30, 60, 120] as const;
export type DoorOpenThresholdSec = (typeof DOOR_OPEN_THRESHOLD_OPTIONS)[number];

export interface NotificationConfig {
  doorToggle: boolean;
  lightToggle: boolean;
  securityAck: boolean;
  brokerStatus: boolean;
  deniedAlert: boolean;
  doorOpen: boolean;
  doorOpenThresholdSec: DoorOpenThresholdSec;
  motionAlert: boolean;
  lwtAlert: boolean;
}

export const DEFAULT_NOTIFICATION_CONFIG: NotificationConfig = {
  doorToggle: true,
  lightToggle: true,
  securityAck: true,
  brokerStatus: true,
  deniedAlert: true,
  doorOpen: true,
  doorOpenThresholdSec: 60,
  motionAlert: true,
  lwtAlert: true,
};

export type SoundVolumeLevel = 'subtle' | 'normal' | 'loud';

export interface SensoryConfig {
  hapticsEnabled: boolean;
  soundEnabled: boolean;
  uiClickSounds: boolean;
  soundVolume: SoundVolumeLevel;
}

export const DEFAULT_SENSORY_CONFIG: SensoryConfig = {
  hapticsEnabled: true,
  soundEnabled: true,
  uiClickSounds: false,
  soundVolume: 'normal',
};

export const STORAGE_KEYS = {
  UNLOCKED: 'APP_IS_UNLOCKED',
  TAB: 'APP_CURRENT_TAB',
  THEME: 'APP_THEME_MODE',
  LANG: 'APP_LANG_CODE',
  BROKER_CONFIG: 'MQTT_BROKER_CONFIG',
  LOGS_CACHE: 'APP_LOGS_CACHE',
  NOTIF_CONFIG: 'SMARTHOME_NOTIF_CFG_STATE',
  SENSORY_CONFIG: 'SMARTHOME_SENSORY_CFG_STATE',
  GUIDE_DISMISSED: 'esp32_guide_dismissed',
} as const;

const VALID_TABS = new Set<AppTab>(['home', 'events', 'settings']);
const VALID_LANGS = new Set<LanguageCode>(['vi', 'en']);
const VALID_DOOR_THRESHOLDS = new Set<number>(DOOR_OPEN_THRESHOLD_OPTIONS);
const VALID_SOUND_VOLUMES = new Set<SoundVolumeLevel>(['subtle', 'normal', 'loud']);

function getWebStorage(): Storage | null {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  return null;
}

let storageDegradedFlag = false;

export function isStorageDegraded(): boolean {
  return storageDegradedFlag;
}

export function resetStorageDegradedFlag(): void {
  storageDegradedFlag = false;
}

async function safeGetItem(key: string): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(key);
  } catch {
    storageDegradedFlag = true;
    return null;
  }
}

async function safeSetItem(
  key: string,
  value: string,
  legacyWebMirror?: { key: string; value: string }
): Promise<boolean> {
  let ok = true;
  try {
    await AsyncStorage.setItem(key, value);
  } catch {
    storageDegradedFlag = true;
    ok = false;
  }
  const webStorage = getWebStorage();
  if (webStorage) {
    try {
      webStorage.setItem(key, value);
      if (legacyWebMirror) {
        webStorage.setItem(legacyWebMirror.key, legacyWebMirror.value);
      }
    } catch {
      storageDegradedFlag = true;
      ok = false;
    }
  }
  return ok;
}

export function sanitizeBrokerConfig(
  raw: unknown,
  defaults: PersistedBrokerConfig
): PersistedBrokerConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaults };
  }
  const obj = raw as Record<string, unknown>;
  const host =
    typeof obj.host === 'string' && obj.host.trim().length > 0 ? obj.host.trim() : defaults.host;
  const port =
    typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1 && obj.port <= 65535
      ? obj.port
      : defaults.port;
  const path =
    typeof obj.path === 'string' && obj.path.trim().length > 0 ? obj.path.trim() : defaults.path;
  // Ephemeral session clientId: NEVER inherit persisted clientId across tabs/devices
  // and hard-block reserved hardware/server IDs (ESP32_SmartHome_Core, SmartHome_Web_Service).
  const safeDefaultClientId =
    typeof defaults.clientId === 'string' &&
    defaults.clientId.trim().length > 0 &&
    !isReservedClientId(defaults.clientId)
      ? defaults.clientId.trim()
      : generateEphemeralClientId(Platform.OS);
  const clientId = safeDefaultClientId;
  const keepAlive =
    typeof obj.keepAlive === 'number' &&
    Number.isInteger(obj.keepAlive) &&
    obj.keepAlive >= 5 &&
    obj.keepAlive <= 3600
      ? obj.keepAlive
      : defaults.keepAlive;
  const useSsl = typeof obj.useSsl === 'boolean' ? obj.useSsl : defaults.useSsl;

  return { host, port, path, clientId, keepAlive, useSsl };
}

function isStructuredLogEvent(item: unknown): item is StructuredLogEvent {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.timestamp === 'string' &&
    typeof obj.timeFormatted === 'string' &&
    typeof obj.category === 'string' &&
    typeof obj.level === 'string' &&
    typeof obj.translationKey === 'string' &&
    obj.params !== null &&
    typeof obj.params === 'object' &&
    !Array.isArray(obj.params)
  );
}

export function parseCachedLogs(raw: string | null): StructuredLogEvent[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isStructuredLogEvent).slice(0, ASYNC_CONFIG.RING_BUFFER_MAX_SIZE);
  } catch {
    return [];
  }
}

export async function loadUnlockedState(): Promise<boolean | null> {
  const saved = await safeGetItem(STORAGE_KEYS.UNLOCKED);
  if (saved === 'true') return true;
  if (saved === 'false') return false;
  return null;
}

export function readUnlockedStateSync(): boolean {
  const webStorage = getWebStorage();
  return webStorage?.getItem(STORAGE_KEYS.UNLOCKED) === 'true';
}

export function saveUnlockedState(unlocked: boolean): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.UNLOCKED, unlocked ? 'true' : 'false');
}

export async function loadSavedTab(): Promise<AppTab | null> {
  const saved = await safeGetItem(STORAGE_KEYS.TAB);
  return saved && VALID_TABS.has(saved as AppTab) ? (saved as AppTab) : null;
}

export function readSavedTabSync(): AppTab {
  const saved = getWebStorage()?.getItem(STORAGE_KEYS.TAB);
  return saved && VALID_TABS.has(saved as AppTab) ? (saved as AppTab) : 'home';
}

export function saveTab(tab: AppTab): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.TAB, tab);
}

export async function loadThemeMode(): Promise<boolean | null> {
  const saved = await safeGetItem(STORAGE_KEYS.THEME);
  if (!saved) return null;
  if (saved === 'DARK' || saved === 'dark') return true;
  if (saved === 'LIGHT' || saved === 'light') return false;
  return null;
}

export function readThemeModeSync(fallback: boolean): boolean {
  const webStorage = getWebStorage();
  const saved = webStorage?.getItem(STORAGE_KEYS.THEME) || webStorage?.getItem('esp32_theme');
  if (saved === 'DARK' || saved === 'dark') return true;
  if (saved === 'LIGHT' || saved === 'light') return false;
  return fallback;
}

export function saveThemeMode(dark: boolean): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.THEME, dark ? 'DARK' : 'LIGHT', {
    key: 'esp32_theme',
    value: dark ? 'dark' : 'light',
  });
}

export async function loadLanguageCode(): Promise<LanguageCode | null> {
  const saved = await safeGetItem(STORAGE_KEYS.LANG);
  return saved && VALID_LANGS.has(saved as LanguageCode) ? (saved as LanguageCode) : null;
}

export function readLanguageCodeSync(fallback: LanguageCode): LanguageCode {
  const webStorage = getWebStorage();
  const saved = webStorage?.getItem(STORAGE_KEYS.LANG) || webStorage?.getItem('esp32_lang');
  return saved && VALID_LANGS.has(saved as LanguageCode) ? (saved as LanguageCode) : fallback;
}

export function saveLanguageCode(lang: LanguageCode): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.LANG, lang, { key: 'esp32_lang', value: lang });
}

export async function loadBrokerConfig(
  defaults: PersistedBrokerConfig
): Promise<PersistedBrokerConfig> {
  const saved = await safeGetItem(STORAGE_KEYS.BROKER_CONFIG);
  if (!saved) return { ...defaults };
  try {
    return sanitizeBrokerConfig(JSON.parse(saved), defaults);
  } catch {
    return { ...defaults };
  }
}

export function readBrokerConfigSync(defaults: PersistedBrokerConfig): PersistedBrokerConfig {
  const saved = getWebStorage()?.getItem(STORAGE_KEYS.BROKER_CONFIG);
  if (!saved) return { ...defaults };
  try {
    return sanitizeBrokerConfig(JSON.parse(saved), defaults);
  } catch {
    return { ...defaults };
  }
}

export function saveBrokerConfig(config: PersistedBrokerConfig): Promise<boolean> {
  // Intentionally omit `clientId` from persisted storage so multiple tabs or cloned backups
  // never collide on the same MQTT clientId and kick each other off EMQX.
  const persisted = {
    host: config.host,
    port: config.port,
    path: config.path,
    keepAlive: config.keepAlive,
    useSsl: config.useSsl,
  };
  return safeSetItem(STORAGE_KEYS.BROKER_CONFIG, JSON.stringify(persisted));
}

export async function loadCachedLogs(): Promise<StructuredLogEvent[]> {
  return parseCachedLogs(await safeGetItem(STORAGE_KEYS.LOGS_CACHE));
}

export function readCachedLogsSync(): StructuredLogEvent[] {
  return parseCachedLogs(getWebStorage()?.getItem(STORAGE_KEYS.LOGS_CACHE) ?? null);
}

export function saveCachedLogs(logs: StructuredLogEvent[]): Promise<boolean> {
  const bounded = logs.slice(0, ASYNC_CONFIG.RING_BUFFER_MAX_SIZE);
  return safeSetItem(STORAGE_KEYS.LOGS_CACHE, JSON.stringify(bounded));
}

export function sanitizeNotificationConfig(raw: unknown): NotificationConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_NOTIFICATION_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const doorOpenThresholdSec =
    typeof obj.doorOpenThresholdSec === 'number' &&
    VALID_DOOR_THRESHOLDS.has(obj.doorOpenThresholdSec)
      ? (obj.doorOpenThresholdSec as DoorOpenThresholdSec)
      : DEFAULT_NOTIFICATION_CONFIG.doorOpenThresholdSec;

  return {
    doorToggle: typeof obj.doorToggle === 'boolean' ? obj.doorToggle : DEFAULT_NOTIFICATION_CONFIG.doorToggle,
    lightToggle: typeof obj.lightToggle === 'boolean' ? obj.lightToggle : DEFAULT_NOTIFICATION_CONFIG.lightToggle,
    securityAck: typeof obj.securityAck === 'boolean' ? obj.securityAck : DEFAULT_NOTIFICATION_CONFIG.securityAck,
    brokerStatus: typeof obj.brokerStatus === 'boolean' ? obj.brokerStatus : DEFAULT_NOTIFICATION_CONFIG.brokerStatus,
    deniedAlert: typeof obj.deniedAlert === 'boolean' ? obj.deniedAlert : DEFAULT_NOTIFICATION_CONFIG.deniedAlert,
    doorOpen: typeof obj.doorOpen === 'boolean' ? obj.doorOpen : DEFAULT_NOTIFICATION_CONFIG.doorOpen,
    doorOpenThresholdSec,
    motionAlert: typeof obj.motionAlert === 'boolean' ? obj.motionAlert : DEFAULT_NOTIFICATION_CONFIG.motionAlert,
    lwtAlert: typeof obj.lwtAlert === 'boolean' ? obj.lwtAlert : DEFAULT_NOTIFICATION_CONFIG.lwtAlert,
  };
}

export function sanitizeSensoryConfig(raw: unknown): SensoryConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SENSORY_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const soundVolume =
    typeof obj.soundVolume === 'string' && VALID_SOUND_VOLUMES.has(obj.soundVolume as SoundVolumeLevel)
      ? (obj.soundVolume as SoundVolumeLevel)
      : DEFAULT_SENSORY_CONFIG.soundVolume;

  return {
    hapticsEnabled:
      typeof obj.hapticsEnabled === 'boolean'
        ? obj.hapticsEnabled
        : DEFAULT_SENSORY_CONFIG.hapticsEnabled,
    soundEnabled:
      typeof obj.soundEnabled === 'boolean'
        ? obj.soundEnabled
        : DEFAULT_SENSORY_CONFIG.soundEnabled,
    uiClickSounds:
      typeof obj.uiClickSounds === 'boolean'
        ? obj.uiClickSounds
        : DEFAULT_SENSORY_CONFIG.uiClickSounds,
    soundVolume,
  };
}

export function readSensoryConfigSync(): SensoryConfig {
  const saved = getWebStorage()?.getItem(STORAGE_KEYS.SENSORY_CONFIG);
  if (!saved) return { ...DEFAULT_SENSORY_CONFIG };
  try {
    return sanitizeSensoryConfig(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_SENSORY_CONFIG };
  }
}

export async function loadSensoryConfig(): Promise<SensoryConfig | null> {
  const saved = await safeGetItem(STORAGE_KEYS.SENSORY_CONFIG);
  if (!saved) return null;
  try {
    return sanitizeSensoryConfig(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_SENSORY_CONFIG };
  }
}

export function saveSensoryConfig(config: SensoryConfig): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.SENSORY_CONFIG, JSON.stringify(config));
}

export function readNotificationConfigSync(): NotificationConfig {
  const saved = getWebStorage()?.getItem(STORAGE_KEYS.NOTIF_CONFIG);
  if (!saved) return { ...DEFAULT_NOTIFICATION_CONFIG };
  try {
    return sanitizeNotificationConfig(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_NOTIFICATION_CONFIG };
  }
}

export async function loadNotificationConfig(): Promise<NotificationConfig | null> {
  const saved = await safeGetItem(STORAGE_KEYS.NOTIF_CONFIG);
  if (!saved) return null;
  try {
    return sanitizeNotificationConfig(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_NOTIFICATION_CONFIG };
  }
}

export function saveNotificationConfig(config: NotificationConfig): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.NOTIF_CONFIG, JSON.stringify(config));
}

export function readGuideDismissedSync(): boolean {
  return getWebStorage()?.getItem(STORAGE_KEYS.GUIDE_DISMISSED) === 'true';
}

export async function loadGuideDismissed(): Promise<boolean | null> {
  const saved = await safeGetItem(STORAGE_KEYS.GUIDE_DISMISSED);
  if (saved === 'true') return true;
  if (saved === 'false') return false;
  return null;
}

export function saveGuideDismissed(dismissed: boolean): Promise<boolean> {
  return safeSetItem(STORAGE_KEYS.GUIDE_DISMISSED, dismissed ? 'true' : 'false');
}
