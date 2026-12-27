import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  TouchableWithoutFeedback,
} from 'react-native';
import { useDevice } from '../../context/DeviceContext';
import { useMqttCommand } from '../../hooks/useMqttCommand';
import { useMqtt } from '../../context/MqttContext';
import { useServerApi } from '../../context/ServerApiContext';
import { resolveServerApiBaseUrl } from '../../services/serverApiClient';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../context/I18nContext';
import { useFeedback } from '../../context/FeedbackContext';
import { AppIcons } from './AppIcons';
import { radius, spacing } from '@repo/design-tokens';

interface QuickActionsModalProps {
  visible: boolean;
  onClose: () => void;
}

export const QuickActionsModal: React.FC<QuickActionsModalProps> = ({
  visible,
  onClose,
}) => {
  const {
    resolveSecurityAlert,
    canSendCommands,
    doorFsm,
    doorState,
    lightState,
    isSecurityAlert,
  } = useDevice();
  const { sendLightCommand, sendDoorCommand } = useMqttCommand();
  const { brokerConfig, isConnected } = useMqtt();
  const { config: serverApiConfig } = useServerApi();
  const resolvedEndpoint = resolveServerApiBaseUrl(serverApiConfig, brokerConfig.host);
  const isHttps = serverApiConfig.scheme === 'https';
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const { triggerFeedback } = useFeedback();

  const handleClose = () => {
    triggerFeedback('ui_selection');
    onClose();
  };

  const handleArmAll = async () => {
    const res = await sendDoorCommand('CLOSE');
    if (res.success) {
      onClose();
    }
  };

  const handleLightsOff = async () => {
    const res = await sendLightCommand('OFF');
    if (res.success) {
      onClose();
    }
  };

  const handleClearAlert = () => {
    resolveSecurityAlert();
    onClose();
  };

  const doorBadge = !canSendCommands
    ? { label: t('badgeOfflineShort'), color: '#EF4444' }
    : doorFsm === 'JAMMED'
    ? { label: t('doorJammed'), color: '#EF4444' }
    : doorState === 'CLOSED'
    ? { label: t('badgeAlreadyClosed'), color: '#10B981' }
    : { label: t('open'), color: '#2563EB' };

  const lightBadge = !canSendCommands
    ? { label: t('badgeOfflineShort'), color: '#EF4444' }
    : lightState === 'OFF'
    ? { label: t('badgeAlreadyOff'), color: '#64748B' }
    : { label: t('on'), color: '#F59E0B' };

  const alertBadge = isSecurityAlert
    ? { label: t('badgeAlertActive'), color: '#EF4444' }
    : { label: t('badgeAllSafe'), color: '#10B981' };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      <TouchableWithoutFeedback onPress={handleClose}>
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View
              style={[
                styles.modalCard,
                {
                  backgroundColor: theme.surfaceCard,
                  borderColor: isDarkMode
                    ? 'rgba(255, 255, 255, 0.1)'
                    : 'rgba(0, 0, 0, 0.05)',
                },
              ]}
            >
              <View style={styles.header}>
                <Text style={[styles.title, { color: theme.textPrimary }]}>
                  {t('quickActionsTitle')}
                </Text>
                <TouchableOpacity onPress={handleClose} style={styles.closeBtn}>
                  <AppIcons.Close size={20} color={theme.textSecondary} />
                </TouchableOpacity>
              </View>

              <View style={styles.actionsList}>
                {/* Action 1: Arm All / Lock Door */}
                <TouchableOpacity
                  style={[
                    styles.actionItem,
                    { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.03)' },
                  ]}
                  onPress={() => {
                    void handleArmAll();
                  }}
                  activeOpacity={0.7}
                >
                  <View style={[styles.iconCircle, { backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)' }]}>
                    <AppIcons.LockClosed size={20} color={theme.textPrimary} />
                  </View>
                  <View style={styles.actionTextCol}>
                    <View style={styles.actionTitleRow}>
                      <Text style={[styles.actionLabel, { color: theme.textPrimary }]} numberOfLines={1}>
                        {t('quickActionArmAll')}
                      </Text>
                      <View style={[styles.stateChip, { backgroundColor: `${doorBadge.color}20` }]}>
                        <Text style={[styles.stateChipText, { color: doorBadge.color }]}>
                          {doorBadge.label}
                        </Text>
                      </View>
                    </View>
                    <Text style={[styles.actionDesc, { color: theme.textSecondary }]}>
                      {t('quickActionArmAllDesc')}
                    </Text>
                  </View>
                </TouchableOpacity>

                {/* Action 2: Turn off all lights */}
                <TouchableOpacity
                  style={[
                    styles.actionItem,
                    { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.03)' },
                  ]}
                  onPress={() => {
                    void handleLightsOff();
                  }}
                  activeOpacity={0.7}
                >
                  <View style={[styles.iconCircle, { backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)' }]}>
                    <AppIcons.LightbulbOff size={20} color={theme.textPrimary} />
                  </View>
                  <View style={styles.actionTextCol}>
                    <View style={styles.actionTitleRow}>
                      <Text style={[styles.actionLabel, { color: theme.textPrimary }]} numberOfLines={1}>
                        {t('quickActionLightsOff')}
                      </Text>
                      <View style={[styles.stateChip, { backgroundColor: `${lightBadge.color}20` }]}>
                        <Text style={[styles.stateChipText, { color: lightBadge.color }]}>
                          {lightBadge.label}
                        </Text>
                      </View>
                    </View>
                    <Text style={[styles.actionDesc, { color: theme.textSecondary }]}>
                      {t('quickActionLightsOffDesc')}
                    </Text>
                  </View>
                </TouchableOpacity>

                {/* Action 3: Clear Security Alert */}
                <TouchableOpacity
                  style={[
                    styles.actionItem,
                    { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.03)' },
                  ]}
                  onPress={handleClearAlert}
                  activeOpacity={0.7}
                >
                  <View style={[styles.iconCircle, { backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)' }]}>
                    <AppIcons.ShieldCheck size={20} color={theme.textPrimary} />
                  </View>
                  <View style={styles.actionTextCol}>
                    <View style={styles.actionTitleRow}>
                      <Text style={[styles.actionLabel, { color: theme.textPrimary }]} numberOfLines={1}>
                        {t('quickActionClearAlert')}
                      </Text>
                      <View style={[styles.stateChip, { backgroundColor: `${alertBadge.color}20` }]}>
                        <Text style={[styles.stateChipText, { color: alertBadge.color }]}>
                          {alertBadge.label}
                        </Text>
                      </View>
                    </View>
                    <Text style={[styles.actionDesc, { color: theme.textSecondary }]}>
                      {t('quickActionClearAlertDesc')}
                    </Text>
                  </View>
                </TouchableOpacity>

                {/* Diagnostics summary (L-4: honest transport & resolved endpoint) */}
                <View
                  style={[
                    styles.diagnosticsBox,
                    {
                      backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F3F4F6',
                    },
                  ]}
                >
                  <Text style={[styles.diagTitle, { color: theme.textSecondary }]}>
                    {t('quickActionDiagnostics')}
                  </Text>
                  <Text style={[styles.diagLine, { color: theme.textPrimary }]}>
                    Server: {resolvedEndpoint} ({isConnected ? 'CONNECTED' : 'OFFLINE'})
                  </Text>
                  <Text
                    style={[
                      styles.diagLine,
                      { color: isHttps ? '#10B981' : '#F59E0B', fontWeight: '700' },
                    ]}
                  >
                    Transport: SSE + REST ·{' '}
                    {isHttps ? t('transportSecureBadge') : t('transportInsecureBadge')}
                  </Text>
                </View>
              </View>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    borderTopLeftRadius: radius.xxl,
    borderTopRightRadius: radius.xxl,
    padding: spacing.lg,
    paddingBottom: spacing.xl + 10,
    borderWidth: 1,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  title: {
    fontSize: 18,
    fontWeight: '800',
  },
  closeBtn: {
    padding: 6,
  },
  actionsList: {
    gap: spacing.sm + 2,
  },
  actionItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderRadius: radius.lg,
    gap: spacing.md,
  },
  iconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionTextCol: {
    flex: 1,
    minWidth: 0,
  },
  actionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  actionLabel: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
  },
  stateChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.sm,
  },
  stateChipText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  actionDesc: {
    fontSize: 12,
    marginTop: 2,
  },
  diagnosticsBox: {
    marginTop: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
  },
  diagTitle: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  diagLine: {
    fontSize: 12,
    fontFamily: 'monospace',
    marginTop: 2,
  },
});
