import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  FeedbackEngine,
  FEEDBACK_CUE_SPECS,
  SOUND_VOLUME_GAINS,
  type HapticPattern,
  type SoundCue,
  type HapticsPort,
  type SoundPort,
} from '../feedbackEngine';
import { SOUND_CUE_SPECS } from '../soundSpecs';
import { DEFAULT_SENSORY_CONFIG, type SensoryConfig } from '../appStorage';

function createTestRig(initialCfg: Partial<SensoryConfig> = {}) {
  let now = 0;
  let config: SensoryConfig = { ...DEFAULT_SENSORY_CONFIG, ...initialCfg };
  const hapticsCalls: HapticPattern[] = [];
  const soundCalls: Array<{ cue: SoundCue; gain: number }> = [];

  const haptics: HapticsPort = {
    trigger: vi.fn((pattern) => {
      hapticsCalls.push(pattern);
    }),
  };
  const sound: SoundPort = {
    play: vi.fn((cue, gain) => {
      soundCalls.push({ cue, gain });
    }),
    unlock: vi.fn(),
  };

  const engine = new FeedbackEngine({
    getConfig: () => config,
    haptics,
    sound,
    now: () => now,
  });

  return {
    engine,
    haptics,
    sound,
    hapticsCalls,
    soundCalls,
    advance: (ms: number) => {
      now += ms;
    },
    setConfig: (patch: Partial<SensoryConfig>) => {
      config = { ...config, ...patch };
    },
  };
}

describe('FeedbackEngine (Sensory UX — Haptics, Sound, Cooldown, Boot Grace & Priority)', () => {
  it('[Sensory][Toggles] respects hapticsEnabled and soundEnabled independently and maps volume gains', () => {
    const rig = createTestRig({
      hapticsEnabled: true,
      soundEnabled: true,
      soundVolume: 'subtle',
    });
    rig.advance(2000); // past boot grace

    rig.engine.trigger('light_on');
    expect(rig.hapticsCalls).toEqual(['notificationSuccess']);
    expect(rig.soundCalls).toEqual([{ cue: 'lightOn', gain: SOUND_VOLUME_GAINS.subtle }]);

    // Mute sound only -> haptic still fires, no new sound
    rig.setConfig({ soundEnabled: false });
    rig.advance(1000);
    rig.engine.trigger('door_open');
    expect(rig.hapticsCalls).toEqual(['notificationSuccess', 'notificationSuccess']);
    expect(rig.soundCalls).toHaveLength(1);

    // Mute haptics, re-enable sound at loud -> sound fires at 1.0 gain, no new haptic
    rig.setConfig({ hapticsEnabled: false, soundEnabled: true, soundVolume: 'loud' });
    rig.advance(1000);
    rig.engine.trigger('door_close');
    expect(rig.hapticsCalls).toHaveLength(2);
    expect(rig.soundCalls[1]).toEqual({ cue: 'doorClose', gain: SOUND_VOLUME_GAINS.loud });
  });

  it('[Sensory][UiClicks] keeps UI navigation sounds silent when uiClickSounds=false while preserving selection haptics', () => {
    const rig = createTestRig({ uiClickSounds: false });
    rig.advance(2000);

    rig.engine.trigger('ui_selection');
    expect(rig.hapticsCalls).toEqual(['selection']);
    expect(rig.soundCalls).toEqual([]);

    // Enabling uiClickSounds activates subtle click audio
    rig.setConfig({ uiClickSounds: true, soundVolume: 'normal' });
    rig.advance(200);
    rig.engine.trigger('ui_selection');
    expect(rig.hapticsCalls).toEqual(['selection', 'selection']);
    expect(rig.soundCalls).toEqual([{ cue: 'uiClick', gain: SOUND_VOLUME_GAINS.normal }]);
  });

  it('[Sensory][BootGrace] suppresses ambient sync storms during initial 1500ms grace while allowing explicit taps and CRITICAL alerts', () => {
    const rig = createTestRig();
    // t = 200ms (inside default 1500ms boot grace window)
    rig.advance(200);

    rig.engine.trigger('external_sync');
    rig.engine.trigger('motion_ping');
    expect(rig.hapticsCalls).toEqual([]);
    expect(rig.soundCalls).toEqual([]);

    // Explicit user action during boot grace MUST still play
    rig.engine.trigger('gateway_unlock');
    expect(rig.sound.unlock).toHaveBeenCalledTimes(1);
    expect(rig.soundCalls.map((c) => c.cue)).toEqual(['gatewayUnlock']);

    // CRITICAL security alert during boot grace MUST never be silenced
    rig.advance(100);
    rig.engine.trigger('rfid_denied');
    expect(rig.soundCalls.map((c) => c.cue)).toEqual(['gatewayUnlock', 'securityDenied']);
    expect(rig.hapticsCalls).toEqual(['impactMedium', 'notificationError']);

    // After boot grace expires (> 1500ms), external_sync works normally
    rig.advance(2000);
    rig.engine.trigger('external_sync');
    expect(rig.soundCalls[rig.soundCalls.length - 1]?.cue).toBe('externalSync');
  });

  it('[Sensory][Cooldown] rate-limits burst external_sync (400ms), motion_ping (3000ms), and cmd_blocked (600ms)', () => {
    const rig = createTestRig();
    rig.advance(2000);

    // RFID rule opens door + turns on light within 50ms -> single externalSync cue
    rig.engine.trigger('external_sync');
    rig.advance(50);
    rig.engine.trigger('external_sync');
    expect(rig.soundCalls).toHaveLength(1);

    // After 400ms cooldown, next external_sync plays
    rig.advance(400);
    rig.engine.trigger('external_sync');
    expect(rig.soundCalls).toHaveLength(2);

    // PIR motion cooldown = 3000ms
    rig.advance(1000);
    rig.engine.trigger('motion_ping');
    rig.advance(1500);
    rig.engine.trigger('motion_ping');
    expect(rig.soundCalls.filter((c) => c.cue === 'motionPing')).toHaveLength(1);
    rig.advance(1600);
    rig.engine.trigger('motion_ping');
    expect(rig.soundCalls.filter((c) => c.cue === 'motionPing')).toHaveLength(2);
  });

  it('[Sensory][PriorityGate] prevents lower-priority cues from talking over a recent CRITICAL alert within 600ms', () => {
    const rig = createTestRig();
    rig.advance(2000);

    rig.engine.trigger('door_jammed');
    expect(rig.soundCalls.map((c) => c.cue)).toEqual(['criticalAlert']);

    // Routine sync 200ms later is suppressed by the active CRITICAL burst window
    rig.advance(200);
    rig.engine.trigger('external_sync');
    rig.engine.trigger('light_on');
    expect(rig.soundCalls.map((c) => c.cue)).toEqual(['criticalAlert']);

    // Conversely, CRITICAL immediately overrides a recent low-priority tap
    rig.advance(1000);
    rig.engine.trigger('light_tap');
    rig.advance(50);
    rig.engine.trigger('rfid_denied');
    expect(rig.soundCalls.map((c) => c.cue)).toEqual([
      'criticalAlert',
      'switchTap',
      'securityDenied',
    ]);
  });

  it('[Sensory][FailSafe] isolates adapter errors so a failing haptic never blocks sound playback or throws', () => {
    const rig = createTestRig();
    rig.advance(2000);

    vi.mocked(rig.haptics.trigger).mockImplementationOnce(() => {
      throw new Error('Haptics hardware unavailable');
    });

    expect(() => rig.engine.trigger('light_on')).not.toThrow();
    expect(rig.soundCalls.map((c) => c.cue)).toEqual(['lightOn']);
  });

  it('[Sensory][AssetsParity] every SoundCue spec has a valid non-empty native RIFF WAV asset on disk', () => {
    const soundsDir = path.resolve(__dirname, '../../../assets/sounds');
    const allSpecCues = Object.keys(SOUND_CUE_SPECS) as SoundCue[];
    expect(allSpecCues.length).toBeGreaterThanOrEqual(20);

    for (const cueSpec of Object.values(FEEDBACK_CUE_SPECS)) {
      if (cueSpec.sound) {
        expect(SOUND_CUE_SPECS[cueSpec.sound]).toBeDefined();
      }
    }

    for (const cue of allSpecCues) {
      const wavPath = path.join(soundsDir, `${cue}.wav`);
      expect(fs.existsSync(wavPath), `Missing native earcon asset: ${wavPath}`).toBe(true);
      const buf = fs.readFileSync(wavPath);
      expect(buf.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(buf.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(buf.byteLength).toBeGreaterThan(200);
    }
  });

  it('[SPAWN-RED][Sensory][OverrideConfig] supports synchronous config override when toggling sound/volume and exposes isInSyncGrace()', () => {
    const rig = createTestRig({ soundEnabled: false, soundVolume: 'subtle' });
    expect(rig.engine.isInSyncGrace()).toBe(true);

    rig.advance(2000);
    expect(rig.engine.isInSyncGrace()).toBe(false);

    // Without override, sound is muted
    rig.engine.trigger('test_preview');
    expect(rig.soundCalls).toHaveLength(0);

    // Passing explicit override (e.g. immediately when user flips Sound ON or taps Loud preset)
    // plays with the exact new settings on the same tick (no stale ref / setTimeout race)
    rig.advance(300);
    rig.engine.trigger('test_preview', { soundEnabled: true, soundVolume: 'loud' });
    expect(rig.soundCalls).toEqual([{ cue: 'gatewayUnlock', gain: SOUND_VOLUME_GAINS.loud }]);

    // Re-entering sync grace activates grace flag until expiry
    rig.engine.enterSyncGrace(1500);
    expect(rig.engine.isInSyncGrace()).toBe(true);
    rig.advance(1500);
    expect(rig.engine.isInSyncGrace()).toBe(false);
  });

  it('[ClickPath][BootGraceConfirm] manual confirmation chimes (light_on/off, door_open/close) still fire even if user taps within 1.5s of connecting', () => {
    const rig = createTestRig();
    // t = 300ms (still inside 1500ms boot grace after broker/ESP32 connect)
    rig.advance(300);
    expect(rig.engine.isInSyncGrace()).toBe(true);

    // Unsolicited external sync stays silent during grace
    expect(rig.engine.trigger('external_sync')).toBe(false);

    // Manual confirmation cues MUST play immediately because user just tapped the control
    expect(rig.engine.trigger('light_on')).toBe(true);
    rig.advance(200);
    expect(rig.engine.trigger('door_open')).toBe(true);
    expect(rig.soundCalls.map((c) => c.cue)).toEqual(['lightOn', 'doorOpen']);
  });
});
