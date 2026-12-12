import { useDevice } from '../context/DeviceContext';
import type { CommandExecutionResult } from '../services/commandOrchestrator';

export type { CommandExecutionResult };

/**
 * Thin hook exposing the shared CommandOrchestrator owned by DeviceProvider.
 * All callers (LightControlCard, DoorSecurityCard, QuickActionsModal) share
 * one WatchdogEngine instance that disarms automatically on `smarthome/logs`.
 */
export function useMqttCommand() {
  const {
    lightFsm,
    doorFsm,
    sendLightCommand,
    sendDoorCommand,
    confirmLightState,
    confirmDoorState,
  } = useDevice();

  return {
    sendLightCommand,
    sendDoorCommand,
    confirmLightState,
    confirmDoorState,
    isLightPending: lightFsm === 'PENDING_ON' || lightFsm === 'PENDING_OFF',
    isDoorPending: doorFsm === 'PENDING_OPEN' || doorFsm === 'PENDING_CLOSE',
    isDoorJammed: doorFsm === 'JAMMED',
  };
}
