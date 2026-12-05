import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StructuredLogEvent, LogCategory, ASYNC_CONFIG } from '@repo/contracts';
import { ServerLogEntry } from '../services/serverApiClient';
import { mergeServerHistory, SERVER_COMBINED_LOG_CAP } from '../services/serverLogMapper';

const STORAGE_LOGS_KEY = 'APP_LOGS_CACHE';
/**
 * Local persistence keeps the original 50-item ring buffer semantics
 * (ASYNC_CONFIG.RING_BUFFER_MAX_SIZE stays the SSOT for that cap), while the
 * in-memory combined view may hold up to SERVER_COMBINED_LOG_CAP entries
 * hydrated from `GET /api/logs`.
 */
const LOCAL_PERSIST_LIMIT = ASYNC_CONFIG.RING_BUFFER_MAX_SIZE;

export interface LogContextValue {
  logs: StructuredLogEvent[];
  serverHistory: StructuredLogEvent[];
  activeFilter: LogCategory | 'ALL';
  filteredLogs: StructuredLogEvent[];
  appendLog: (
    category: LogCategory,
    level: StructuredLogEvent['level'],
    translationKey: string,
    params?: Record<string, string | number>,
    rawTopic?: string,
    rawPayload?: string
  ) => void;
  hydrateLogsFromServer: (records: ServerLogEntry[]) => void;
  setFilter: (category: LogCategory | 'ALL') => void;
  clearLogs: () => void;
}

const LogContext = createContext<LogContextValue | null>(null);

export const LogProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Synchronous web hydration for logs
  const [logs, setLogs] = useState<StructuredLogEvent[]>(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_LOGS_KEY);
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (_) {}
      }
    }
    return [];
  });

  // Hydrated server-side history (newest first). Kept separate from the live
  // ring buffer so the Events screen can show how many entries were synced.
  const [serverHistory, setServerHistory] = useState<StructuredLogEvent[]>([]);

  const [activeFilter, setActiveFilter] = useState<LogCategory | 'ALL'>('ALL');

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_LOGS_KEY)
      .then((saved) => {
        if (saved) {
          try {
            setLogs(JSON.parse(saved));
          } catch (_) {}
        }
      })
      .catch(() => {});
  }, []);

  const saveLogsToStorage = (updatedLogs: StructuredLogEvent[]) => {
    AsyncStorage.setItem(STORAGE_LOGS_KEY, JSON.stringify(updatedLogs)).catch(() => {});
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_LOGS_KEY, JSON.stringify(updatedLogs));
    }
  };

  const appendLog = useCallback(
    (
      category: LogCategory,
      level: StructuredLogEvent['level'],
      translationKey: string,
      params: Record<string, string | number> = {},
      rawTopic?: string,
      rawPayload?: string
    ) => {
      const now = new Date();
      const timeFormatted = now.toTimeString().split(' ')[0] ?? '00:00:00';
      const newEntry: StructuredLogEvent = {
        id: `evt_${Date.now()}_${Math.random().toString(16).substring(2, 6)}`,
        timestamp: now.toISOString(),
        timeFormatted,
        category,
        level,
        translationKey,
        params,
        rawTopic,
        rawPayload,
      };

      setLogs((prev) => {
        // In-memory combined view stays bounded; the local ring buffer cap
        // (ASYNC_CONFIG.RING_BUFFER_MAX_SIZE = 50) still governs persistence.
        const updated = [newEntry, ...prev];
        if (updated.length > SERVER_COMBINED_LOG_CAP) {
          updated.length = SERVER_COMBINED_LOG_CAP;
        }
        saveLogsToStorage(updated.slice(0, LOCAL_PERSIST_LIMIT));
        return updated;
      });
    },
    []
  );

  const hydrateLogsFromServer = useCallback((records: ServerLogEntry[]) => {
    // Dedupe + merge against live logs; also expose the mapped history so the
    // Events screen can display the synced count.
    setServerHistory(mergeServerHistory(records, []));
    setLogs((prev) => {
      const merged = mergeServerHistory(records, prev);
      saveLogsToStorage(merged.slice(0, LOCAL_PERSIST_LIMIT));
      return merged;
    });
  }, []);

  const clearLogs = useCallback(() => {
    setLogs([]);
    setServerHistory([]);
    saveLogsToStorage([]);
  }, []);

  const filteredLogs = logs.filter((log) => {
    if (activeFilter === 'ALL') return true;
    return log.category === activeFilter;
  });

  const value: LogContextValue = {
    logs,
    serverHistory,
    activeFilter,
    filteredLogs,
    appendLog,
    hydrateLogsFromServer,
    setFilter: setActiveFilter,
    clearLogs,
  };

  return <LogContext.Provider value={value}>{children}</LogContext.Provider>;
};

export const useAppLogs = (): LogContextValue => {
  const context = useContext(LogContext);
  if (!context) {
    throw new Error('useAppLogs must be used within a LogProvider');
  }
  return context;
};
