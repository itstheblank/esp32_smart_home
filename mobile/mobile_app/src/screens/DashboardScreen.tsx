import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
} from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../context/I18nContext';
import { useFeedback } from '../context/FeedbackContext';
import { useMqtt } from '../context/MqttContext';
import { useServerApi } from '../context/ServerApiContext';
import { EnergyBanner } from '../components/cards/EnergyBanner';
import { LightControlCard } from '../components/cards/LightControlCard';
import { DoorSecurityCard } from '../components/cards/DoorSecurityCard';
import { MotionRadarCard } from '../components/cards/MotionRadarCard';
import { RfidAccessCard } from '../components/cards/RfidAccessCard';
import { spacing, radius } from '@repo/design-tokens';

type RoomFilterTab = 'all' | 'living' | 'security';

export interface DashboardScreenProps {
  onOpenSettings?: () => void;
}

export const DashboardScreen: React.FC<DashboardScreenProps> = ({ onOpenSettings }) => {
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();
  const { triggerFeedback } = useFeedback();
  const { isConnected, status: brokerStatus } = useMqtt();
  const { serverAuthRequired } = useServerApi();

  const [activeTab, setActiveTab] = useState<RoomFilterTab>('all');

  const tabs: readonly { key: RoomFilterTab; label: string }[] = [
    { key: 'all', label: t('tabAll') },
    { key: 'living', label: t('tabLiving') },
    { key: 'security', label: t('tabSecurity') },
  ];

  const handleSelectRoom = (key: RoomFilterTab) => {
    if (key !== activeTab) {
      triggerFeedback('ui_selection');
      setActiveTab(key);
    }
  };

  const showSetupBanner = serverAuthRequired || (!isConnected && brokerStatus !== 'CONNECTING');

  return (
    <View style={[styles.container, { backgroundColor: theme.appBackground }]}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Beginner-friendly Setup / Auth Action Banner when disconnected or 401 */}
        {showSetupBanner ? (
          <View
            style={[
              styles.setupBanner,
              {
                backgroundColor: serverAuthRequired
                  ? isDarkMode
                    ? 'rgba(239, 68, 68, 0.14)'
                    : 'rgba(239, 68, 68, 0.08)'
                  : isDarkMode
                    ? 'rgba(37, 99, 235, 0.14)'
                    : 'rgba(37, 99, 235, 0.08)',
                borderColor: serverAuthRequired
                  ? 'rgba(239, 68, 68, 0.35)'
                  : 'rgba(37, 99, 235, 0.3)',
              },
            ]}
            testID="dashboardSetupBanner"
          >
            <Text
              style={[
                styles.setupBannerTitle,
                { color: serverAuthRequired ? '#EF4444' : '#2563EB' },
              ]}
            >
              {serverAuthRequired ? t('cfgAuthRequiredTitle') : t('dashboardSetupTitle')}
            </Text>
            <Text style={[styles.setupBannerDesc, { color: theme.textSecondary }]}>
              {serverAuthRequired ? t('dashboardSetupAuthDesc') : t('dashboardSetupDesc')}
            </Text>
            {onOpenSettings ? (
              <TouchableOpacity
                style={[
                  styles.setupBannerBtn,
                  { backgroundColor: serverAuthRequired ? '#EF4444' : '#2563EB' },
                ]}
                onPress={() => {
                  triggerFeedback('ui_primary_action');
                  onOpenSettings();
                }}
                activeOpacity={0.85}
                testID="dashboardSetupCta"
              >
                <Text style={styles.setupBannerBtnText}>{t('dashboardSetupCta')}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : null}

        {/* Energy Telemetry Banner (live /api/stats/energy) */}
        <EnergyBanner />

        {/* Room Filter Pills */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabsContainer}
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.key;
            return (
              <TouchableOpacity
                key={tab.key}
                onPress={() => handleSelectRoom(tab.key)}
                style={[
                  styles.tabChip,
                  {
                    backgroundColor: isActive
                      ? isDarkMode ? '#FFFFFF' : '#111216'
                      : isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)',
                  },
                ]}
                activeOpacity={0.7}
              >
                <Text
                  style={[
                    styles.tabChipText,
                    {
                      color: isActive
                        ? isDarkMode ? '#111216' : '#FFFFFF'
                        : theme.textSecondary,
                      fontWeight: isActive ? '700' : '500',
                    },
                  ]}
                >
                  {tab.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>

        {/* Filtered 2-Column Device Cards Grid */}
        {activeTab === 'all' && (
          <>
            <View style={styles.gridRow}>
              <LightControlCard />
              <DoorSecurityCard />
            </View>
            <View style={styles.gridRow}>
              <MotionRadarCard />
              <RfidAccessCard />
            </View>
          </>
        )}

        {activeTab === 'living' && (
          <View style={styles.gridRow}>
            <LightControlCard />
            <MotionRadarCard />
          </View>
        )}

        {activeTab === 'security' && (
          <View style={styles.gridRow}>
            <DoorSecurityCard />
            <RfidAccessCard />
          </View>
        )}
      </ScrollView>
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
  setupBanner: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.md,
    padding: spacing.md,
    borderRadius: radius.xl,
    borderWidth: 1,
  },
  setupBannerTitle: {
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 4,
  },
  setupBannerDesc: {
    fontSize: 12,
    lineHeight: 17,
    marginBottom: spacing.sm,
  },
  setupBannerBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.md,
  },
  setupBannerBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  tabsContainer: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    gap: 8,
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
});
