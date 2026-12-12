export type SoundCue =
  | 'uiClick'
  | 'modalOpen'
  | 'switchTap'
  | 'lightOn'
  | 'lightOff'
  | 'doorActuate'
  | 'doorOpen'
  | 'doorClose'
  | 'externalSync'
  | 'motionPing'
  | 'rfidGranted'
  | 'securityDenied'
  | 'criticalAlert'
  | 'blocked'
  | 'rollback'
  | 'reminderDouble'
  | 'disconnectDrop'
  | 'reconnectRise'
  | 'confirmNeutral'
  | 'gatewayUnlock';

export interface EarconTone {
  /** Start offset in seconds relative to cue start */
  startSec: number;
  /** Duration in seconds */
  durationSec: number;
  /** Starting frequency in Hz */
  freqStart: number;
  /** Ending frequency in Hz (linear ramp if different from freqStart) */
  freqEnd?: number;
  /** Waveform type (soft sine or triangle only) */
  wave: 'sine' | 'triangle';
  /** Peak relative amplitude (0..1 before master gain) */
  peak: number;
}

/**
 * Psychoacoustic Smart Home earcon palette (Apple Home / Philips Hue inspired).
 * Short durations (22ms–440ms), soft envelopes, clear rising/falling affordance.
 * Shared by Web Audio API synthesizer and mirrored in scripts/generate-earcons.py.
 */
export const SOUND_CUE_SPECS: Record<SoundCue, readonly EarconTone[]> = {
  uiClick: [
    { startSec: 0, durationSec: 0.024, freqStart: 780, freqEnd: 520, wave: 'sine', peak: 0.16 },
  ],
  modalOpen: [
    { startSec: 0, durationSec: 0.065, freqStart: 420, freqEnd: 620, wave: 'sine', peak: 0.18 },
  ],
  switchTap: [
    { startSec: 0, durationSec: 0.028, freqStart: 920, freqEnd: 380, wave: 'triangle', peak: 0.22 },
  ],
  lightOn: [
    { startSec: 0, durationSec: 0.065, freqStart: 523.25, wave: 'sine', peak: 0.24 },
    { startSec: 0.055, durationSec: 0.095, freqStart: 783.99, wave: 'sine', peak: 0.26 },
  ],
  lightOff: [
    { startSec: 0, durationSec: 0.055, freqStart: 783.99, wave: 'triangle', peak: 0.2 },
    { startSec: 0.045, durationSec: 0.075, freqStart: 587.33, wave: 'sine', peak: 0.2 },
  ],
  doorActuate: [
    { startSec: 0, durationSec: 0.04, freqStart: 340, freqEnd: 200, wave: 'triangle', peak: 0.24 },
  ],
  doorOpen: [
    { startSec: 0, durationSec: 0.032, freqStart: 300, freqEnd: 460, wave: 'triangle', peak: 0.2 },
    { startSec: 0.04, durationSec: 0.065, freqStart: 659.25, wave: 'sine', peak: 0.24 },
    { startSec: 0.095, durationSec: 0.09, freqStart: 880, wave: 'sine', peak: 0.26 },
  ],
  doorClose: [
    { startSec: 0, durationSec: 0.06, freqStart: 440, wave: 'triangle', peak: 0.24 },
    { startSec: 0.075, durationSec: 0.085, freqStart: 329.63, freqEnd: 261.63, wave: 'sine', peak: 0.26 },
  ],
  externalSync: [
    { startSec: 0, durationSec: 0.085, freqStart: 880, freqEnd: 932.33, wave: 'sine', peak: 0.15 },
  ],
  motionPing: [
    { startSec: 0, durationSec: 0.06, freqStart: 620, wave: 'sine', peak: 0.18 },
    { startSec: 0.065, durationSec: 0.075, freqStart: 740, wave: 'sine', peak: 0.16 },
  ],
  rfidGranted: [
    { startSec: 0, durationSec: 0.07, freqStart: 659.25, wave: 'sine', peak: 0.25 },
    { startSec: 0.065, durationSec: 0.11, freqStart: 987.77, wave: 'sine', peak: 0.28 },
  ],
  securityDenied: [
    { startSec: 0, durationSec: 0.09, freqStart: 698.46, wave: 'triangle', peak: 0.34 },
    { startSec: 0.1, durationSec: 0.09, freqStart: 493.88, wave: 'triangle', peak: 0.34 },
    { startSec: 0.22, durationSec: 0.09, freqStart: 698.46, wave: 'triangle', peak: 0.36 },
    { startSec: 0.32, durationSec: 0.11, freqStart: 493.88, wave: 'triangle', peak: 0.36 },
  ],
  criticalAlert: [
    { startSec: 0, durationSec: 0.095, freqStart: 587.33, wave: 'triangle', peak: 0.34 },
    { startSec: 0.12, durationSec: 0.095, freqStart: 466.16, wave: 'triangle', peak: 0.34 },
    { startSec: 0.25, durationSec: 0.15, freqStart: 587.33, freqEnd: 466.16, wave: 'triangle', peak: 0.36 },
  ],
  blocked: [
    { startSec: 0, durationSec: 0.05, freqStart: 170, freqEnd: 120, wave: 'sine', peak: 0.28 },
    { startSec: 0.06, durationSec: 0.055, freqStart: 140, freqEnd: 105, wave: 'sine', peak: 0.24 },
  ],
  rollback: [
    { startSec: 0, durationSec: 0.085, freqStart: 349.23, wave: 'triangle', peak: 0.24 },
    { startSec: 0.09, durationSec: 0.105, freqStart: 261.63, wave: 'sine', peak: 0.24 },
  ],
  reminderDouble: [
    { startSec: 0, durationSec: 0.095, freqStart: 440, wave: 'sine', peak: 0.24 },
    { startSec: 0.12, durationSec: 0.12, freqStart: 349.23, wave: 'sine', peak: 0.24 },
  ],
  disconnectDrop: [
    { startSec: 0, durationSec: 0.075, freqStart: 523.25, wave: 'sine', peak: 0.22 },
    { startSec: 0.08, durationSec: 0.075, freqStart: 392.0, wave: 'sine', peak: 0.22 },
    { startSec: 0.16, durationSec: 0.105, freqStart: 293.66, wave: 'sine', peak: 0.22 },
  ],
  reconnectRise: [
    { startSec: 0, durationSec: 0.065, freqStart: 293.66, wave: 'sine', peak: 0.2 },
    { startSec: 0.07, durationSec: 0.065, freqStart: 440, wave: 'sine', peak: 0.22 },
    { startSec: 0.14, durationSec: 0.1, freqStart: 587.33, wave: 'sine', peak: 0.25 },
  ],
  confirmNeutral: [
    { startSec: 0, durationSec: 0.11, freqStart: 523.25, freqEnd: 659.25, wave: 'sine', peak: 0.22 },
  ],
  gatewayUnlock: [
    { startSec: 0, durationSec: 0.055, freqStart: 523.25, wave: 'sine', peak: 0.22 },
    { startSec: 0.055, durationSec: 0.055, freqStart: 659.25, wave: 'sine', peak: 0.24 },
    { startSec: 0.11, durationSec: 0.095, freqStart: 783.99, wave: 'sine', peak: 0.26 },
  ],
};
