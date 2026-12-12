import React, { createContext, useContext, useState, useRef, useCallback, useEffect } from 'react';
import { usePreferences } from './PreferencesContext';
import type { SensoryConfig } from '../services/appStorage';
import {
  ToastQueueEngine,
  TOAST_PRIORITY,
  shouldEmitToastForPolicy,
  type ActiveToast,
  type ToastPolicyKey,
  type ToastRequest,
} from '../services/toastQueue';
import { FeedbackEngine, type FeedbackCue } from '../services/feedbackEngine';
import { createHapticsAdapter } from '../services/hapticsAdapter';
import { createSoundAdapter } from '../services/soundAdapter';

export interface FeedbackContextValue {
  activeToast: ActiveToast | null;
  showToast: (request: ToastRequest, policyKey?: ToastPolicyKey) => boolean;
  dismissToast: () => void;
  triggerFeedback: (cue: FeedbackCue, overrideConfig?: Partial<SensoryConfig>) => boolean;
  unlockAudio: () => void;
  enterSyncGrace: (durationMs?: number) => void;
}

const FeedbackContext = createContext<FeedbackContextValue | null>(null);

export const FeedbackProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { notifCfg, sensoryCfg } = usePreferences();

  const notifCfgRef = useRef(notifCfg);
  notifCfgRef.current = notifCfg;

  const sensoryCfgRef = useRef(sensoryCfg);
  sensoryCfgRef.current = sensoryCfg;

  const toastQueueRef = useRef<ToastQueueEngine | null>(null);
  if (!toastQueueRef.current) {
    toastQueueRef.current = new ToastQueueEngine({ maxPending: 3 });
  }

  const engineRef = useRef<FeedbackEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new FeedbackEngine({
      getConfig: () => sensoryCfgRef.current,
      haptics: createHapticsAdapter(),
      sound: createSoundAdapter(),
    });
  }

  const [activeToast, setActiveToast] = useState<ActiveToast | null>(null);

  useEffect(() => {
    return () => {
      engineRef.current?.dispose();
    };
  }, []);

  const showToast = useCallback((request: ToastRequest, policyKey: ToastPolicyKey = 'always'): boolean => {
    if (!shouldEmitToastForPolicy(policyKey, notifCfgRef.current)) {
      return false;
    }
    // Suppress ambient INFO sync toasts during boot/reconnect grace window
    if (
      policyKey !== 'always' &&
      request.priority <= TOAST_PRIORITY.INFO &&
      engineRef.current?.isInSyncGrace()
    ) {
      return false;
    }
    const current = toastQueueRef.current!.enqueue(request);
    setActiveToast({ ...current });
    return true;
  }, []);

  const dismissToast = useCallback(() => {
    const next = toastQueueRef.current!.dismissCurrent();
    setActiveToast(next ? { ...next } : null);
  }, []);

  const triggerFeedback = useCallback(
    (cue: FeedbackCue, overrideConfig?: Partial<SensoryConfig>): boolean => {
      return engineRef.current!.trigger(cue, overrideConfig);
    },
    []
  );

  const unlockAudio = useCallback(() => {
    engineRef.current?.unlockAudio();
  }, []);

  const enterSyncGrace = useCallback((durationMs?: number) => {
    engineRef.current?.enterSyncGrace(durationMs);
  }, []);

  return (
    <FeedbackContext.Provider
      value={{
        activeToast,
        showToast,
        dismissToast,
        triggerFeedback,
        unlockAudio,
        enterSyncGrace,
      }}
    >
      {children}
    </FeedbackContext.Provider>
  );
};

export const useFeedback = (): FeedbackContextValue => {
  const ctx = useContext(FeedbackContext);
  if (!ctx) {
    throw new Error('useFeedback must be used within a FeedbackProvider');
  }
  return ctx;
};
