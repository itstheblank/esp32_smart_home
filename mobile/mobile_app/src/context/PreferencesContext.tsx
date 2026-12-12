import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import {
  loadNotificationConfig,
  loadSensoryConfig,
  readNotificationConfigSync,
  readSensoryConfigSync,
  saveNotificationConfig,
  saveSensoryConfig,
  type DoorOpenThresholdSec,
  type NotificationConfig,
  type SensoryConfig,
  type SoundVolumeLevel,
} from '../services/appStorage';

export type NotificationBooleanKey = Exclude<keyof NotificationConfig, 'doorOpenThresholdSec'>;
export type SensoryBooleanKey = Exclude<keyof SensoryConfig, 'soundVolume'>;

export interface PreferencesContextValue {
  notifCfg: NotificationConfig;
  sensoryCfg: SensoryConfig;
  toggleNotif: (key: NotificationBooleanKey) => void;
  setDoorOpenThresholdSec: (seconds: DoorOpenThresholdSec) => void;
  toggleSensoryFlag: (key: SensoryBooleanKey) => void;
  setSoundVolume: (volume: SoundVolumeLevel) => void;
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null);

export const PreferencesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [notifCfg, setNotifCfg] = useState<NotificationConfig>(() => readNotificationConfigSync());
  const [sensoryCfg, setSensoryCfg] = useState<SensoryConfig>(() => readSensoryConfigSync());
  const notifDirtyRef = useRef(false);
  const sensoryDirtyRef = useRef(false);

  useEffect(() => {
    let active = true;
    loadNotificationConfig().then((saved) => {
      if (active && !notifDirtyRef.current && saved !== null) {
        setNotifCfg(saved);
      }
    });
    loadSensoryConfig().then((saved) => {
      if (active && !sensoryDirtyRef.current && saved !== null) {
        setSensoryCfg(saved);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const toggleNotif = useCallback((key: NotificationBooleanKey) => {
    notifDirtyRef.current = true;
    setNotifCfg((prev) => {
      const updated: NotificationConfig = { ...prev, [key]: !prev[key] };
      void saveNotificationConfig(updated);
      return updated;
    });
  }, []);

  const setDoorOpenThresholdSec = useCallback((seconds: DoorOpenThresholdSec) => {
    notifDirtyRef.current = true;
    setNotifCfg((prev) => {
      if (prev.doorOpenThresholdSec === seconds) return prev;
      const updated: NotificationConfig = { ...prev, doorOpenThresholdSec: seconds };
      void saveNotificationConfig(updated);
      return updated;
    });
  }, []);

  const toggleSensoryFlag = useCallback((key: SensoryBooleanKey) => {
    sensoryDirtyRef.current = true;
    setSensoryCfg((prev) => {
      const updated: SensoryConfig = { ...prev, [key]: !prev[key] };
      void saveSensoryConfig(updated);
      return updated;
    });
  }, []);

  const setSoundVolume = useCallback((volume: SoundVolumeLevel) => {
    sensoryDirtyRef.current = true;
    setSensoryCfg((prev) => {
      if (prev.soundVolume === volume) return prev;
      const updated: SensoryConfig = { ...prev, soundVolume: volume };
      void saveSensoryConfig(updated);
      return updated;
    });
  }, []);

  return (
    <PreferencesContext.Provider
      value={{
        notifCfg,
        sensoryCfg,
        toggleNotif,
        setDoorOpenThresholdSec,
        toggleSensoryFlag,
        setSoundVolume,
      }}
    >
      {children}
    </PreferencesContext.Provider>
  );
};

export const usePreferences = (): PreferencesContextValue => {
  const ctx = useContext(PreferencesContext);
  if (!ctx) {
    throw new Error('usePreferences must be used within a PreferencesProvider');
  }
  return ctx;
};
