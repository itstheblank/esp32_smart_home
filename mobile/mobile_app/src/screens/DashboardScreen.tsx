import React, { useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity } from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../context/I18nContext';
import { triggerHapticFeedback } from '../services/notificationService';
import { EnergyBanner } from '../components/cards/EnergyBanner';
import { LightControlCard } from '../components/cards/LightControlCard';
import { DoorSecurityCard } from '../components/cards/DoorSecurityCard';
import { MotionRadarCard } from '../components/cards/MotionRadarCard';
import { RfidAccessCard } from '../components/cards/RfidAccessCard';
import { AppIcons } from '../components/common/AppIcons';
import { VoiceCommandModal } from '../components/common/VoiceCommandModal';
import { spacing, radius } from '@repo/design-tokens';
import { TranslationKey } from '../constants/translations';

export type DeviceKind = 'light' | 'door' | 'motion' | 'rfid';

export type RoomTabKey = 'all' | 'living' | 'security' | 'bedroom' | 'kitchen';

/**
 * Room → device-kind metadata. Each tab renders a distinct filtered subset of
 * the four device cards instead of repeating the same grid on every room.
 */
export const ROOM_DEVICES: Record<RoomTabKey, readonly DeviceKind[]> = {
  all: ['light', 'door', 'motion', 'rfid'],
  living: ['light', 'motion'],
  security: ['door', 'motion', 'rfid'],
  bedroom: ['light'],
  kitchen: [],
};

/** Presentation metadata per device kind shown in the room grid. */
export const DEVICE_ROOM_META: Record<DeviceKind, { titleKey: TranslationKey }> = {
  light: { titleKey: 'devLightTitle' },
  door: { titleKey: 'devDoorTitle' },
  motion: { titleKey: 'devMotionTitle' },
  rfid: { titleKey: 'devRfidTitle' },
};

const ROOM_TABS: readonly RoomTabKey[] = ['all', 'living', 'security', 'bedroom', 'kitchen'];

const ROOM_TAB_LABEL_KEYS: Record<RoomTabKey, TranslationKey> = {
  all: 'tabAll',
  living: 'tabLiving',
  security: 'tabSecurity',
  bedroom: 'tabBedroom',
  kitchen: 'tabKitchen',
};

export const DashboardScreen: React.FC = () => {
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();

  const [activeTab, setActiveTab] = useState<RoomTabKey>('all');
  const [voiceModalVisible, setVoiceModalVisible] = useState(false);

  const handleSelectTab = (tab: RoomTabKey) => {
    if (tab === activeTab) return;
    setActiveTab(tab);
    void triggerHapticFeedback('light');
  };

  const handleOpenVoiceModal = () => {
    setVoiceModalVisible(true);
    void triggerHapticFeedback('light');
  };

  const renderDeviceCard = (kind: DeviceKind) => {
    switch (kind) {
      case 'light':
        return <LightControlCard key={kind} />;
      case 'door':
        return <DoorSecurityCard key={kind} />;
      case 'motion':
        return <MotionRadarCard key={kind} />;
      case 'rfid':
        return <RfidAccessCard key={kind} />;
      default:
        return null;
    }
  };

  const visibleDevices = ROOM_DEVICES[activeTab];

  // Render the filtered cards cleanly in 2-column grid rows.
  const deviceRows: DeviceKind[][] = [];
  for (let i = 0; i < visibleDevices.length; i += 2) {
    deviceRows.push(visibleDevices.slice(i, i + 2));
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.appBackground }]}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Energy Saving Banner */}
        <EnergyBanner />

        {/* Room Filter Pills + Voice Command Mic Trigger */}
        <View style={styles.filterRow}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.tabsContainer}
          >
            {ROOM_TABS.map((tab) => {
              const isActive = activeTab === tab;
              return (
                <TouchableOpacity
                  key={tab}
                  testID={`room-tab-${tab}`}
                  onPress={() => handleSelectTab(tab)}
                  style={[
                    styles.tabChip,
                    {
                      backgroundColor: isActive
                        ? isDarkMode
                          ? '#FFFFFF'
                          : '#111216'
                        : isDarkMode
                          ? 'rgba(255, 255, 255, 0.06)'
                          : 'rgba(0, 0, 0, 0.04)',
                    },
                  ]}
                  activeOpacity={0.7}
                >
                  <Text
                    style={[
                      styles.tabChipText,
                      {
                        color: isActive
                          ? isDarkMode
                            ? '#111216'
                            : '#FFFFFF'
                          : theme.textSecondary,
                        fontWeight: isActive ? '700' : '500',
                      },
                    ]}
                  >
                    {t(ROOM_TAB_LABEL_KEYS[tab])}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          {/* Phase 4 - Task 5: voice command trigger */}
          <TouchableOpacity
            testID="btn-voice-mic"
            onPress={handleOpenVoiceModal}
            style={[
              styles.micBtn,
              {
                backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)',
              },
            ]}
            activeOpacity={0.7}
          >
            <AppIcons.Mic size={18} color={theme.textPrimary} />
          </TouchableOpacity>
        </View>

        {/* 2-Column Device Cards Grid, filtered by the active room tab */}
        {deviceRows.length === 0 ? (
          <View
            testID="room-empty-state"
            style={[
              styles.emptyRoomCard,
              {
                backgroundColor: theme.surfaceCard,
                borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
              },
            ]}
          >
            <Text style={[styles.emptyRoomTitle, { color: theme.textPrimary }]}>
              {t('roomEmptyTitle')}
            </Text>
            <Text style={[styles.emptyRoomSub, { color: theme.textSecondary }]}>
              {t('roomEmptySub')}
            </Text>
          </View>
        ) : (
          deviceRows.map((row) => (
            <View key={`${activeTab}-${row[0]}`} style={styles.gridRow}>
              {row.map((kind) => renderDeviceCard(kind))}
            </View>
          ))
        )}
      </ScrollView>

      {/* Phase 4 - Task 5: voice command modal (mic trigger above) */}
      <VoiceCommandModal visible={voiceModalVisible} onClose={() => setVoiceModalVisible(false)} />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 110, // Avoid overlapping floating dock
  },
  tabsContainer: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    gap: 8,
  },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  micBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    marginRight: spacing.lg,
    marginLeft: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabChip: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: radius.full,
  },
  tabChipText: {
    fontSize: 13,
  },
  gridRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.md,
    gap: 12,
  },
  emptyRoomCard: {
    marginHorizontal: spacing.lg,
    padding: spacing.lg,
    paddingVertical: spacing.xl,
    borderRadius: radius.xl,
    borderWidth: 1,
    alignItems: 'center',
    gap: spacing.xs,
  },
  emptyRoomTitle: {
    fontSize: 15,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptyRoomSub: {
    fontSize: 12,
    textAlign: 'center',
  },
});
