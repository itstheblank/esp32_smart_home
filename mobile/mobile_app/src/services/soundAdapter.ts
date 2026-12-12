import type { SoundCue, SoundPort } from './feedbackEngine';
import { SOUND_CUE_SPECS } from './soundSpecs';

type BrowserAudioContextCtor = new () => AudioContext;

function getWebAudioContextCtor(): BrowserAudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: BrowserAudioContextCtor;
    webkitAudioContext?: BrowserAudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Web Audio API procedural earcon synthesizer (Web & Node/Vitest safe).
 * Metro automatically resolves `soundAdapter.native.ts` (`expo-audio` + `.wav`)
 * on Android and iOS builds.
 */
export function createSoundAdapter(): SoundPort {
  let ctx: AudioContext | null = null;

  const ensureContext = (): AudioContext | null => {
    if (ctx) return ctx;
    const Ctor = getWebAudioContextCtor();
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      return ctx;
    } catch {
      return null;
    }
  };

  return {
    unlock(): void {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      if (audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => {});
      }
    },

    play(cue: SoundCue, gain: number): void {
      const audioCtx = ensureContext();
      if (!audioCtx) return;

      if (audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => {});
      }

      const tones = SOUND_CUE_SPECS[cue];
      if (!tones || tones.length === 0) return;

      const clampedGain = Math.max(0, Math.min(1, gain));
      const baseTime = audioCtx.currentTime + 0.004;

      for (const tone of tones) {
        const osc = audioCtx.createOscillator();
        const env = audioCtx.createGain();

        const start = baseTime + tone.startSec;
        const end = start + tone.durationSec;
        const attackEnd = Math.min(start + 0.008, end - 0.004);
        const peakAmp = Math.max(0.001, tone.peak * clampedGain);

        osc.type = tone.wave;
        osc.frequency.setValueAtTime(tone.freqStart, start);
        if (tone.freqEnd !== undefined && tone.freqEnd !== tone.freqStart) {
          osc.frequency.exponentialRampToValueAtTime(Math.max(20, tone.freqEnd), end);
        }

        env.gain.setValueAtTime(0.0001, start);
        env.gain.linearRampToValueAtTime(peakAmp, attackEnd);
        env.gain.exponentialRampToValueAtTime(0.0001, end);

        osc.connect(env);
        env.connect(audioCtx.destination);

        osc.start(start);
        osc.stop(end + 0.01);
      }
    },

    dispose(): void {
      if (ctx && ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
      ctx = null;
    },
  };
}
