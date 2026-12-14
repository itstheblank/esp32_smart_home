import { useCallback } from 'react';
import { useDevice } from '../context/DeviceContext';
import { useAuth } from '../context/AuthContext';
import type { CommandExecutionResult } from '../services/commandOrchestrator';

export type { CommandExecutionResult };

/**
 * Thin hook exposing the shared CommandOrchestrator owned by DeviceProvider.
 * All callers (LightControlCard, DoorSecurityCard, QuickActionsModal, voice
 * handlers) share one WatchdogEngine instance that disarms automatically on
 * `smarthome/logs`.
 *
 * Phase 5G: `sendDoorCommand('OPEN')` is gated by AuthContext.requireUnlock()
 * (biometric prompt first, PIN modal fallback). DOOR CLOSE is intentionally
 * UNGATED — the user must always be able to close the door (safety invariant).
 * This choke point covers every current and future caller, including voice.
 *
 * Phase G (L5): for DOOR OPEN, broker/device reachability is checked BEFORE
 * the unlock prompt — an offline tap returns BROKER_DOWN/ESP32_OFFLINE without
 * needlessly interrupting the user with an auth prompt.
 */
export function useMqttCommand() {
  const {
    lightFsm,
    doorFsm,
    brokerConnected,
    canSendCommands,
    sendLightCommand,
    sendDoorCommand,
    confirmLightState,
    confirmDoorState,
  } = useDevice();
  const { requireUnlock } = useAuth();

  const gatedSendDoorCommand = useCallback(
    async (targetCmd: Parameters<typeof sendDoorCommand>[0]): Promise<CommandExecutionResult> => {
      if (targetCmd === 'OPEN') {
        // L5: fail fast while offline — no auth prompt for a command that
        // could not be delivered anyway (same reason mapping as the orchestrator).
        if (!canSendCommands) {
          const reason = !brokerConnected ? 'BROKER_DOWN' : 'ESP32_OFFLINE';
          return {
            success: false,
            reason,
            error: `DOOR OPEN blocked offline: ${reason}`,
          };
        }
        if (!(await requireUnlock())) {
          return {
            success: false,
            reason: 'AUTH_REQUIRED',
            error: 'DOOR OPEN blocked: unlock gate not satisfied',
          };
        }
      }
      return sendDoorCommand(targetCmd);
    },
    [brokerConnected, canSendCommands, requireUnlock, sendDoorCommand]
  );

  return {
    sendLightCommand,
    sendDoorCommand: gatedSendDoorCommand,
    confirmLightState,
    confirmDoorState,
    isLightPending: lightFsm === 'PENDING_ON' || lightFsm === 'PENDING_OFF',
    isDoorPending: doorFsm === 'PENDING_OPEN' || doorFsm === 'PENDING_CLOSE',
    isDoorJammed: doorFsm === 'JAMMED',
  };
}
