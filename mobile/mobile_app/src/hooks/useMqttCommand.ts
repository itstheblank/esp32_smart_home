import { useCallback } from 'react';
import {
  MQTT_TOPICS,
  ASYNC_CONFIG,
  DEFAULT_DEVICE_IDS,
  LightCommand,
  DoorCommand,
} from '@repo/contracts';
import { useMqtt } from '../context/MqttContext';
import { useDevice } from '../context/DeviceContext';
import { buildCommandPayload } from '../services/mqttLogAdapter';
import { triggerHapticFeedback } from '../services/notificationService';

export interface CommandExecutionResult {
  success: boolean;
  error?: string;
}

export function useMqttCommand() {
  const { publish } = useMqtt();
  const { canSendCommands, lightFsm, doorFsm, dispatchAction, armWatchdog, disarmWatchdog } =
    useDevice();

  const sendLightCommand = useCallback(
    async (targetCmd: LightCommand): Promise<CommandExecutionResult> => {
      // 1. Check Device Guard
      if (!canSendCommands) {
        return {
          success: false,
          error: 'Không thể điều khiển: Hệ thống hoặc ESP32 đang ngoại tuyến!',
        };
      }

      // 2. Race Condition Guard: Ignore clicks if already pending
      if (lightFsm === 'PENDING_ON' || lightFsm === 'PENDING_OFF') {
        return {
          success: false,
          error: 'Lệnh đang được xử lý, vui lòng chờ phản hồi từ thiết bị...',
        };
      }

      try {
        // 3. Optimistic FSM update
        dispatchAction({ type: 'LIGHT_CMD_SENT', targetState: targetCmd });
        // Haptic tick on command dispatch (never throws, no unhandled rejection)
        void triggerHapticFeedback('light');

        // 4. Arm Watchdog timer (3000ms)
        armWatchdog('light', {
          timeoutMs: ASYNC_CONFIG.WATCHDOG_LIGHT_MS,
          onTimeout: () => {
            dispatchAction({ type: 'LIGHT_ROLLBACK' });
          },
        });

        // 5. Publish JSON command to smarthome/cmd (contract v2.0.0, retain=false)
        await publish(
          MQTT_TOPICS.CMD,
          buildCommandPayload('LIGHT', targetCmd, DEFAULT_DEVICE_IDS.LIGHT),
          0,
          false
        );
        return { success: true };
      } catch (err: any) {
        disarmWatchdog('light');
        dispatchAction({ type: 'LIGHT_ROLLBACK' });
        void triggerHapticFeedback('error');
        return { success: false, error: err.message };
      }
    },
    [canSendCommands, lightFsm, dispatchAction, armWatchdog, disarmWatchdog, publish]
  );

  const sendDoorCommand = useCallback(
    async (targetCmd: DoorCommand): Promise<CommandExecutionResult> => {
      // 1. Check Device Guard
      if (!canSendCommands) {
        return {
          success: false,
          error: 'Không thể điều khiển: Hệ thống hoặc ESP32 đang ngoại tuyến!',
        };
      }

      // 2. Check Jammed state
      if (doorFsm === 'JAMMED') {
        return {
          success: false,
          error: 'Cửa đang trong trạng thái KẸT CƠ KHÍ. Hãy xử lý vật lý trước!',
        };
      }

      // 3. Race Condition Guard
      if (doorFsm === 'PENDING_OPEN' || doorFsm === 'PENDING_CLOSE') {
        return {
          success: false,
          error: 'Cửa đang chuyển động, vui lòng chờ...',
        };
      }

      try {
        // 4. Optimistic FSM update
        dispatchAction({ type: 'DOOR_CMD_SENT', targetState: targetCmd });
        // Haptic tick on command dispatch (never throws, no unhandled rejection)
        void triggerHapticFeedback('medium');

        // 5. Arm Watchdog timer (4000ms)
        armWatchdog('door', {
          timeoutMs: ASYNC_CONFIG.WATCHDOG_DOOR_MS,
          onTimeout: () => {
            dispatchAction({ type: 'DOOR_JAMMED' });
          },
        });

        // 6. Publish JSON command to smarthome/cmd (contract v2.0.0, retain=false)
        await publish(
          MQTT_TOPICS.CMD,
          buildCommandPayload('DOOR', targetCmd, DEFAULT_DEVICE_IDS.DOOR),
          0,
          false
        );
        return { success: true };
      } catch (err: any) {
        disarmWatchdog('door');
        dispatchAction({ type: 'DOOR_JAM_RESET' });
        void triggerHapticFeedback('error');
        return { success: false, error: err.message };
      }
    },
    [canSendCommands, doorFsm, dispatchAction, armWatchdog, disarmWatchdog, publish]
  );

  // Helper to manually disarm when state confirmation is received
  const confirmLightState = useCallback(() => {
    disarmWatchdog('light');
  }, [disarmWatchdog]);

  const confirmDoorState = useCallback(() => {
    disarmWatchdog('door');
  }, [disarmWatchdog]);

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
