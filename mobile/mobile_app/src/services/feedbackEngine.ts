import { motionTokens } from '@repo/design-tokens';
import type { SensoryConfig, SoundVolumeLevel } from './appStorage';
import type { SoundCue } from './soundSpecs';

export type { SoundCue };

export type HapticPattern =
  | 'selection'
  | 'impactLight'
  | 'impactMedium'
  | 'impactHeavy'
  | 'notificationSuccess'
  | 'notificationWarning'
  | 'notificationError';

export type FeedbackCue =
  | 'light_tap'
  | 'light_on'
  | 'light_off'
  | 'door_tap'
  | 'door_open'
  | 'door_close'
  | 'door_jam_reset'
  | 'external_sync'
  | 'motion_ping'
  | 'motion_subtle'
  | 'rfid_granted'
  | 'cmd_blocked'
  | 'cmd_busy'
  | 'light_rollback'
  | 'door_left_open'
  | 'door_jammed'
  | 'rfid_denied'
  | 'connection_lost'
  | 'connection_restored'
  | 'security_ack'
  | 'ui_selection'
  | 'ui_modal_open'
  | 'ui_primary_action'
  | 'gateway_unlock'
  | 'test_preview';

export const FEEDBACK_PRIORITY = {
  AMBIENT: 0,
  ACTION: 1,
  WARNING: 2,
  CRITICAL: 3,
} as const;

export type FeedbackPriority = (typeof FEEDBACK_PRIORITY)[keyof typeof FEEDBACK_PRIORITY];

export const SOUND_VOLUME_GAINS: Record<SoundVolumeLevel, number> = {
  subtle: motionTokens.soundVolumeGains.subtle,
  normal: motionTokens.soundVolumeGains.normal,
  loud: motionTokens.soundVolumeGains.loud,
};

export interface FeedbackCueSpec {
  haptic?: HapticPattern;
  sound?: SoundCue;
  priority: FeedbackPriority;
  cooldownMs: number;
  /** True for subtle navigation clicks gated by sensoryCfg.uiClickSounds */
  isUiClick?: boolean;
  /** True for direct user gestures that bypass boot-sync silence & unlock Web Audio */
  isUserGesture?: boolean;
  /** True for direct confirmation/error responses to user actions (never muted by boot grace) */
  bypassBootGrace?: boolean;
}

export const FEEDBACK_CUE_SPECS: Record<FeedbackCue, FeedbackCueSpec> = {
  // Manual hardware controls
  light_tap: {
    haptic: 'impactLight',
    sound: 'switchTap',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 80,
    isUserGesture: true,
  },
  light_on: {
    haptic: 'notificationSuccess',
    sound: 'lightOn',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 120,
    bypassBootGrace: true,
  },
  light_off: {
    haptic: 'impactLight',
    sound: 'lightOff',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 120,
    bypassBootGrace: true,
  },
  door_tap: {
    haptic: 'impactMedium',
    sound: 'doorActuate',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 80,
    isUserGesture: true,
  },
  door_open: {
    haptic: 'notificationSuccess',
    sound: 'doorOpen',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 150,
    bypassBootGrace: true,
  },
  door_close: {
    haptic: 'impactMedium',
    sound: 'doorClose',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 150,
    bypassBootGrace: true,
  },
  door_jam_reset: {
    haptic: 'impactHeavy',
    sound: 'confirmNeutral',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 250,
    isUserGesture: true,
  },

  // Ambient / external rules / sensors
  external_sync: {
    haptic: 'selection',
    sound: 'externalSync',
    priority: FEEDBACK_PRIORITY.AMBIENT,
    cooldownMs: 400,
  },
  motion_ping: {
    haptic: 'notificationWarning',
    sound: 'motionPing',
    priority: FEEDBACK_PRIORITY.AMBIENT,
    cooldownMs: 3000,
  },
  motion_subtle: {
    haptic: 'selection',
    priority: FEEDBACK_PRIORITY.AMBIENT,
    cooldownMs: 2000,
  },
  rfid_granted: {
    haptic: 'notificationSuccess',
    sound: 'rfidGranted',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 500,
  },

  // Warnings & Critical alerts
  cmd_blocked: {
    haptic: 'notificationWarning',
    sound: 'blocked',
    priority: FEEDBACK_PRIORITY.WARNING,
    cooldownMs: 600,
    isUserGesture: true,
  },
  cmd_busy: {
    haptic: 'selection',
    priority: FEEDBACK_PRIORITY.AMBIENT,
    cooldownMs: 200,
    isUserGesture: true,
  },
  light_rollback: {
    haptic: 'notificationWarning',
    sound: 'rollback',
    priority: FEEDBACK_PRIORITY.WARNING,
    cooldownMs: 400,
    bypassBootGrace: true,
  },
  door_left_open: {
    haptic: 'notificationWarning',
    sound: 'reminderDouble',
    priority: FEEDBACK_PRIORITY.WARNING,
    cooldownMs: 5000,
    bypassBootGrace: true,
  },
  door_jammed: {
    haptic: 'notificationError',
    sound: 'criticalAlert',
    priority: FEEDBACK_PRIORITY.CRITICAL,
    cooldownMs: 1000,
  },
  rfid_denied: {
    haptic: 'notificationError',
    sound: 'securityDenied',
    priority: FEEDBACK_PRIORITY.CRITICAL,
    cooldownMs: 1000,
  },
  connection_lost: {
    haptic: 'notificationWarning',
    sound: 'disconnectDrop',
    priority: FEEDBACK_PRIORITY.WARNING,
    cooldownMs: 1500,
  },
  connection_restored: {
    haptic: 'notificationSuccess',
    sound: 'reconnectRise',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 1500,
  },
  security_ack: {
    haptic: 'notificationSuccess',
    sound: 'confirmNeutral',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 250,
    isUserGesture: true,
  },

  // UI navigation & preferences
  ui_selection: {
    haptic: 'selection',
    sound: 'uiClick',
    priority: FEEDBACK_PRIORITY.AMBIENT,
    cooldownMs: 80,
    isUiClick: true,
    isUserGesture: true,
  },
  ui_modal_open: {
    haptic: 'impactLight',
    sound: 'modalOpen',
    priority: FEEDBACK_PRIORITY.AMBIENT,
    cooldownMs: 100,
    isUiClick: true,
    isUserGesture: true,
  },
  ui_primary_action: {
    haptic: 'impactMedium',
    sound: 'confirmNeutral',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 150,
    isUserGesture: true,
  },
  gateway_unlock: {
    haptic: 'impactMedium',
    sound: 'gatewayUnlock',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 300,
    isUserGesture: true,
  },
  test_preview: {
    haptic: 'notificationSuccess',
    sound: 'gatewayUnlock',
    priority: FEEDBACK_PRIORITY.ACTION,
    cooldownMs: 200,
    isUserGesture: true,
  },
};

export interface HapticsPort {
  trigger: (pattern: HapticPattern) => void | Promise<void>;
}

export interface SoundPort {
  play: (cue: SoundCue, gain: number) => void | Promise<void>;
  unlock?: () => void;
  dispose?: () => void;
}

export interface FeedbackEngineDeps {
  getConfig: () => SensoryConfig;
  haptics: HapticsPort;
  sound: SoundPort;
  now?: () => number;
  bootGraceMs?: number;
  priorityGateMs?: number;
}

/**
 * Pure sensory UX coordinator enforcing user toggles, boot-sync silence,
 * per-cue anti-spam cooldowns, priority burst gating, and fail-safe adapter isolation.
 */
export class FeedbackEngine {
  private readonly getConfig: () => SensoryConfig;
  private readonly haptics: HapticsPort;
  private readonly sound: SoundPort;
  private readonly now: () => number;
  private readonly bootGraceMs: number;
  private readonly priorityGateMs: number;

  private graceUntilMs: number;
  private lastCueFiredAt = new Map<FeedbackCue, number>();
  private lastBurstPriority: FeedbackPriority = FEEDBACK_PRIORITY.AMBIENT;
  private lastBurstAtMs = -Infinity;

  constructor(deps: FeedbackEngineDeps) {
    this.getConfig = deps.getConfig;
    this.haptics = deps.haptics;
    this.sound = deps.sound;
    this.now = deps.now ?? (() => Date.now());
    this.bootGraceMs = deps.bootGraceMs ?? motionTokens.durationBootGrace;
    this.priorityGateMs = deps.priorityGateMs ?? motionTokens.durationPriorityGate;
    this.graceUntilMs = this.now() + this.bootGraceMs;
  }

  /** Enter a brief silent window on reconnect/hydration so initial state sync doesn't spam cues. */
  enterSyncGrace(durationMs: number = this.bootGraceMs): void {
    this.graceUntilMs = Math.max(this.graceUntilMs, this.now() + durationMs);
  }

  isInSyncGrace(): boolean {
    return this.now() < this.graceUntilMs;
  }

  unlockAudio(): void {
    try {
      this.sound.unlock?.();
    } catch {
      // Edge audio unlock failure must never crash UI interaction
    }
  }

  trigger(cue: FeedbackCue, overrideConfig?: Partial<SensoryConfig>): boolean {
    const spec = FEEDBACK_CUE_SPECS[cue];
    const nowMs = this.now();

    if (spec.isUserGesture) {
      this.unlockAudio();
    }

    // Boot / reconnect grace suppresses ambient/routine state-sync cues
    // while keeping explicit user taps, manual confirmations, and CRITICAL alerts responsive.
    const inBootGrace = this.isInSyncGrace();
    if (
      inBootGrace &&
      !spec.isUserGesture &&
      !spec.bypassBootGrace &&
      spec.priority < FEEDBACK_PRIORITY.CRITICAL
    ) {
      return false;
    }

    // Per-cue cooldown prevents rapid bursts (e.g., rule engine toggling multiple devices)
    const prevAt = this.lastCueFiredAt.get(cue);
    if (prevAt !== undefined && nowMs - prevAt < spec.cooldownMs) {
      return false;
    }

    // Priority burst gate:
    // - Unsolicited ambient cues yield to any recent higher-priority cue within 600ms.
    // - Direct manual confirmation cues only yield to CRITICAL security/jam alarms.
    if (!spec.isUserGesture && nowMs - this.lastBurstAtMs < this.priorityGateMs) {
      const blockedByBurst = spec.bypassBootGrace
        ? this.lastBurstPriority >= FEEDBACK_PRIORITY.CRITICAL &&
          spec.priority < FEEDBACK_PRIORITY.CRITICAL
        : spec.priority < this.lastBurstPriority;
      if (blockedByBurst) {
        return false;
      }
    }

    const baseCfg = this.getConfig();
    const cfg: SensoryConfig = overrideConfig ? { ...baseCfg, ...overrideConfig } : baseCfg;
    let firedAny = false;

    if (cfg.hapticsEnabled && spec.haptic) {
      firedAny = true;
      this.safeInvoke(() => this.haptics.trigger(spec.haptic!));
    }

    const allowSound =
      cfg.soundEnabled && Boolean(spec.sound) && (!spec.isUiClick || cfg.uiClickSounds);

    if (allowSound && spec.sound) {
      firedAny = true;
      const gain = SOUND_VOLUME_GAINS[cfg.soundVolume] ?? SOUND_VOLUME_GAINS.normal;
      this.safeInvoke(() => this.sound.play(spec.sound!, gain));
    }

    if (firedAny) {
      this.lastCueFiredAt.set(cue, nowMs);
      if (spec.priority >= this.lastBurstPriority || nowMs - this.lastBurstAtMs >= this.priorityGateMs) {
        this.lastBurstPriority = spec.priority;
        this.lastBurstAtMs = nowMs;
      }
    }

    return firedAny;
  }

  dispose(): void {
    this.safeInvoke(() => this.sound.dispose?.());
  }

  private safeInvoke(fn: () => void | Promise<void>): void {
    try {
      const result = fn();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(() => {
          // Swallow async hardware/audio rejections cleanly
        });
      }
    } catch {
      // Swallow synchronous hardware/audio errors cleanly
    }
  }
}
