import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from 'react';
import { StructuredLogEvent, LogCategory, ASYNC_CONFIG } from '@repo/contracts';
import type { TranslationKey } from '../constants/translations';
import { mergeBoundedRecords, pushBoundedRecord } from '../services/ringBuffer';
import { DebouncedPersister } from '../services/debouncedPersister';
import { loadCachedLogs, readCachedLogsSync, saveCachedLogs } from '../services/appStorage';

export interface LogContextValue {
  logs: StructuredLogEvent[];
  activeFilter: LogCategory | 'ALL';
  filteredLogs: StructuredLogEvent[];
  appendLog: (
    category: LogCategory,
    level: StructuredLogEvent['level'],
    translationKey: TranslationKey,
    params?: Record<string, string | number>,
    rawTopic?: string,
    rawPayload?: string
  ) => void;
  setFilter: (category: LogCategory | 'ALL') => void;
  clearLogs: () => void;
}

const LogContext = createContext<LogContextValue | null>(null);

export const LogProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [logs, setLogs] = useState<StructuredLogEvent[]>(() => readCachedLogsSync());
  const [activeFilter, setActiveFilter] = useState<LogCategory | 'ALL'>('ALL');
  const clearedByUserRef = useRef(false);

  const persisterRef = useRef<DebouncedPersister<StructuredLogEvent[]> | null>(null);
  if (!persisterRef.current) {
    persisterRef.current = new DebouncedPersister<StructuredLogEvent[]>(
      (batch) => saveCachedLogs(batch),
      400
    );
  }

  useEffect(() => {
    let active = true;
    loadCachedLogs().then((saved) => {
      if (active && !clearedByUserRef.current && saved.length > 0) {
        // Merge-safe hydration: preserve any live MQTT events that arrived before AsyncStorage settled
        setLogs((prev) =>
          mergeBoundedRecords(prev, saved, ASYNC_CONFIG.RING_BUFFER_MAX_SIZE, (item) => item.id)
        );
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const persister = persisterRef.current;
    return () => {
      persister?.flush();
    };
  }, []);

  const appendLog = useCallback(
    (
      category: LogCategory,
      level: StructuredLogEvent['level'],
      translationKey: TranslationKey,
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
        const updated = pushBoundedRecord(prev, newEntry, ASYNC_CONFIG.RING_BUFFER_MAX_SIZE);
        persisterRef.current?.schedule(updated);
        return updated;
      });
    },
    []
  );

  const clearLogs = useCallback(() => {
    clearedByUserRef.current = true;
    persisterRef.current?.cancel();
    setLogs([]);
    void saveCachedLogs([]);
  }, []);

  const filteredLogs = useMemo(() => {
    if (activeFilter === 'ALL') return logs;
    return logs.filter((log) => log.category === activeFilter);
  }, [logs, activeFilter]);

  const value: LogContextValue = {
    logs,
    activeFilter,
    filteredLogs,
    appendLog,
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
