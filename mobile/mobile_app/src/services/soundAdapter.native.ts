import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';
import type { SoundCue, SoundPort } from './feedbackEngine';

/* eslint-disable @typescript-eslint/no-require-imports */
const NATIVE_SOUND_ASSETS: Record<SoundCue, number> = {
  uiClick: require('../../assets/sounds/uiClick.wav'),
  modalOpen: require('../../assets/sounds/modalOpen.wav'),
  switchTap: require('../../assets/sounds/switchTap.wav'),
  lightOn: require('../../assets/sounds/lightOn.wav'),
  lightOff: require('../../assets/sounds/lightOff.wav'),
  doorActuate: require('../../assets/sounds/doorActuate.wav'),
  doorOpen: require('../../assets/sounds/doorOpen.wav'),
  doorClose: require('../../assets/sounds/doorClose.wav'),
  externalSync: require('../../assets/sounds/externalSync.wav'),
  motionPing: require('../../assets/sounds/motionPing.wav'),
  rfidGranted: require('../../assets/sounds/rfidGranted.wav'),
  securityDenied: require('../../assets/sounds/securityDenied.wav'),
  criticalAlert: require('../../assets/sounds/criticalAlert.wav'),
  blocked: require('../../assets/sounds/blocked.wav'),
  rollback: require('../../assets/sounds/rollback.wav'),
  reminderDouble: require('../../assets/sounds/reminderDouble.wav'),
  disconnectDrop: require('../../assets/sounds/disconnectDrop.wav'),
  reconnectRise: require('../../assets/sounds/reconnectRise.wav'),
  confirmNeutral: require('../../assets/sounds/confirmNeutral.wav'),
  gatewayUnlock: require('../../assets/sounds/gatewayUnlock.wav'),
};
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Native iOS/Android Sound edge adapter using `expo-audio` and local synthesized
 * `.wav` earcons (~70 KB total, generated deterministically via scripts/generate-earcons.py).
 * Respects iOS Silent Mode and mixes cleanly without interrupting background music.
 */
export function createSoundAdapter(): SoundPort {
  const players = new Map<SoundCue, AudioPlayer>();
  let modeConfigured = false;

  const configureMode = () => {
    if (modeConfigured) return;
    modeConfigured = true;
    void setAudioModeAsync({
      playsInSilentMode: false,
      interruptionMode: 'mixWithOthers',
    }).catch(() => {});
  };

  const getPlayer = (cue: SoundCue): AudioPlayer | null => {
    const existing = players.get(cue);
    if (existing) return existing;
    const asset = NATIVE_SOUND_ASSETS[cue];
    if (!asset) return null;
    try {
      const player = createAudioPlayer(asset);
      players.set(cue, player);
      return player;
    } catch {
      return null;
    }
  };

  return {
    unlock(): void {
      configureMode();
    },

    async play(cue: SoundCue, gain: number): Promise<void> {
      configureMode();
      const player = getPlayer(cue);
      if (!player) return;

      player.volume = Math.max(0, Math.min(1, gain));
      try {
        await player.seekTo(0);
      } catch {
        // Ignore seek errors on freshly initialized players
      }
      player.play();
    },

    dispose(): void {
      for (const player of players.values()) {
        try {
          player.remove();
        } catch {
          // Ignore native cleanup error
        }
      }
      players.clear();
    },
  };
}
