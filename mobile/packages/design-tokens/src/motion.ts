/**
 * Motion, Watchdog Timings, Sensory Cooldowns & Haptic Patterns
 */

export const motionTokens = {
  // Animation Durations (ms)
  durationFast: 150,
  durationNormal: 300,
  durationSyncPulse: 1100,
  durationBootGrace: 1500,
  durationPriorityGate: 600,
  durationWatchdogLight: 3000,
  durationWatchdogDoor: 4000,
  durationRfidDebounce: 1500,
  durationPirCooldown: 5000,
  durationDoorLeftOpenDefault: 60000,

  // Shake Keyframe Animation (Khi lỗi, từ chối lệnh hoặc mất kết nối Broker/ESP32)
  shakeAnimation: {
    offset: 8,
    cycles: 3,
    durationTotal: 400,
  },

  // Haptic feedback semantic keys (mapping to expo-haptics)
  hapticFeedback: {
    selection: "selection",
    togglePress: "impactLight",
    doorPress: "impactMedium",
    destructivePress: "impactHeavy",
    accessGranted: "notificationSuccess",
    accessDenied: "notificationError",
    brokerDisconnect: "notificationWarning",
  },

  // Sound master gain presets (conservative non-fatiguing range)
  soundVolumeGains: {
    subtle: 0.35,
    normal: 0.65,
    loud: 1.0,
  },
} as const;
