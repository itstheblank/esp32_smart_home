import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  Switch,
} from 'react-native';
import { useMqtt } from '../context/MqttContext';
import { useTheme } from '../context/ThemeContext';
import { useI18n } from '../context/I18nContext';
import { AppIcons } from '../components/common/AppIcons';
import { radius, spacing } from '@repo/design-tokens';
import {
  ServerApiClient,
  ServerApiError,
  RuleRecord,
  RuleCreateInput,
} from '../services/serverApiClient';

const TRIGGER_DEVICES = ['MOTION_SENSOR', 'RFID_READER', 'LIGHT', 'DOOR', 'SYSTEM'] as const;
const OPERATORS = ['eq', 'neq', 'contains'] as const;
const COMMAND_CHOICES = ['LIGHT ON', 'LIGHT OFF', 'DOOR CLOSE'] as const;

/**
 * RulesScreen — lists / creates / toggles / deletes automation rules that are
 * persisted and evaluated on the Smart Home Web Server (`/api/rules`).
 * Server validation errors (e.g. the protected DOOR OPEN policy) surface
 * inline instead of crashing the screen.
 */
export const RulesScreen: React.FC = () => {
  const { brokerConfig } = useMqtt();
  const { theme, isDarkMode } = useTheme();
  const { t } = useI18n();

  const [rules, setRules] = useState<RuleRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);

  // Add-rule form state
  const [name, setName] = useState('');
  const [triggerDevice, setTriggerDevice] = useState<string>('MOTION_SENSOR');
  const [condField, setCondField] = useState('action');
  const [condOperator, setCondOperator] = useState<string>('eq');
  const [condValue, setCondValue] = useState('');
  const [actionType, setActionType] = useState<'command' | 'notify'>('command');
  const [commandChoice, setCommandChoice] = useState<string>('LIGHT ON');
  const [notifyMessage, setNotifyMessage] = useState('');
  const [cooldown, setCooldown] = useState('0');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const serverHost = brokerConfig.host;
  // Task 4: optional HTTP API bearer token (in-memory only, never logged).
  const apiToken = brokerConfig.apiToken ?? '';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clientRef = useRef<ServerApiClient | null>(null);
  const getClient = useCallback(() => {
    if (!clientRef.current) {
      clientRef.current = new ServerApiClient({
        baseUrl: `http://${(serverHost || '127.0.0.1').trim()}:5000`,
        authToken: apiToken,
      });
    }
    return clientRef.current;
  }, [serverHost, apiToken]);
  useEffect(() => {
    clientRef.current = null;
  }, [serverHost, apiToken]);

  const loadRules = useCallback(async () => {
    setLoading(true);
    setOffline(false);
    setActionError(null);
    try {
      const data = await getClient().listRules();
      if (!mountedRef.current) return;
      setRules(data);
    } catch (error) {
      if (!mountedRef.current) return;
      setRules([]);
      setOffline(error instanceof ServerApiError || error instanceof Error);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [getClient]);

  useEffect(() => {
    loadRules();
  }, [loadRules]);

  const describeMatch = (rule: RuleRecord): string => {
    const parts = [rule.match?.device ? rule.match.device : 'ANY'];
    if (rule.match?.id !== null && rule.match?.id !== undefined) parts.push(`#${rule.match.id}`);
    return parts.join(' ');
  };

  const describeConditions = (rule: RuleRecord): string => {
    if (!rule.conditions?.length) return '';
    const joiner = rule.logic === 'OR' ? ' OR ' : ' AND ';
    return rule.conditions
      .map((c) => `${c.field} ${c.operator} ${String(c.value ?? '')}`.trim())
      .join(joiner);
  };

  const describeActions = (rule: RuleRecord): string => {
    return (rule.actions ?? [])
      .map((a) => {
        if (a.type === 'command') return `${a.device} ${a.action}`.trim();
        if (a.type === 'notify') return `${t('ruleActionNotify')}: ${a.message ?? ''}`.trim();
        return a.url ?? a.type;
      })
      .join(', ');
  };

  const handleToggle = async (rule: RuleRecord) => {
    setActionError(null);
    try {
      const result = await getClient().toggleRule(rule.id);
      if (!mountedRef.current) return;
      setRules((prev) => prev.map((r) => (r.id === rule.id ? result.rule : r)));
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(error instanceof ServerApiError ? error.message : t('rulesOfflineNotice'));
    }
  };

  const handleDelete = async (rule: RuleRecord) => {
    setActionError(null);
    try {
      await getClient().deleteRule(rule.id);
      if (!mountedRef.current) return;
      setRules((prev) => prev.filter((r) => r.id !== rule.id));
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(error instanceof ServerApiError ? error.message : t('rulesOfflineNotice'));
    }
  };

  const resetForm = () => {
    setName('');
    setTriggerDevice('MOTION_SENSOR');
    setCondField('action');
    setCondOperator('eq');
    setCondValue('');
    setActionType('command');
    setCommandChoice('LIGHT ON');
    setNotifyMessage('');
    setCooldown('0');
    setFormError(null);
  };

  const handleCreate = async () => {
    setFormError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(`${t('ruleNameLabel').replace(':', '')} — required`);
      return;
    }
    if (actionType === 'command') {
      const [device, action] = commandChoice.split(' ');
      if (device !== 'LIGHT' && device !== 'DOOR') {
        setFormError('Unsupported command device');
        return;
      }
      if (!action) {
        setFormError('Command action is required');
        return;
      }
    } else if (!notifyMessage.trim()) {
      setFormError(`${t('ruleNotifyMessageLabel').replace(':', '')} — required`);
      return;
    }

    const conditions: RuleCreateInput['conditions'] = [];
    if (condField.trim()) {
      conditions.push({ field: condField.trim(), operator: condOperator, value: condValue.trim() });
    }

    const parsedCooldown = Number.parseFloat(cooldown);

    const payload: RuleCreateInput = {
      name: trimmedName,
      enabled: true,
      match: { device: triggerDevice, id: null },
      logic: 'AND',
      conditions,
      actions:
        actionType === 'command'
          ? [
              {
                type: 'command',
                device: commandChoice.split(' ')[0],
                id: 1,
                action: commandChoice.split(' ')[1],
                data: {},
                durationSec: 0,
                offAction: '',
              },
            ]
          : [{ type: 'notify', message: notifyMessage.trim() }],
      cooldownSec: Number.isFinite(parsedCooldown) && parsedCooldown > 0 ? parsedCooldown : 0,
    };

    setSubmitting(true);
    try {
      await getClient().createRule(payload);
      if (!mountedRef.current) return;
      resetForm();
      setShowAddForm(false);
      await loadRules();
    } catch (error) {
      if (!mountedRef.current) return;
      // Server validation errors (e.g. "cannot issue DOOR OPEN") surface inline.
      setFormError(error instanceof ServerApiError ? error.message : t('rulesOfflineNotice'));
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const inputStyle = [
    styles.textInput,
    {
      backgroundColor: isDarkMode ? 'rgba(0,0,0,0.3)' : '#F9FAFB',
      color: theme.textPrimary,
      borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.1)' : '#E5E7EB',
    },
  ];

  const renderChipRow = (
    options: readonly string[],
    selected: string,
    onSelect: (value: string) => void
  ) => (
    <View style={styles.chipRow}>
      {options.map((option) => {
        const isSelected = option === selected;
        return (
          <TouchableOpacity
            key={option}
            onPress={() => onSelect(option)}
            style={[
              styles.chip,
              {
                borderColor: isSelected
                  ? '#2563EB'
                  : isDarkMode
                    ? 'rgba(255, 255, 255, 0.15)'
                    : 'rgba(0, 0, 0, 0.12)',
                backgroundColor: isSelected ? 'rgba(37, 99, 235, 0.12)' : 'transparent',
              },
            ]}
            activeOpacity={0.7}
          >
            <Text
              style={[styles.chipText, { color: isSelected ? '#2563EB' : theme.textSecondary }]}
              numberOfLines={1}
            >
              {option}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.appBackground }]}>
      {/* Header Bar */}
      <View style={styles.headerBar}>
        <View style={styles.headerTitleCol}>
          <Text style={[styles.title, { color: theme.textPrimary }]}>{t('rulesTitle')}</Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            {t('rulesSubtitle')}
          </Text>
        </View>
        <TouchableOpacity
          style={[
            styles.refreshBtn,
            {
              backgroundColor: isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)',
            },
          ]}
          onPress={loadRules}
          activeOpacity={0.7}
        >
          <AppIcons.Refresh size={14} color="#2563EB" />
          <Text style={styles.refreshBtnText}>{t('btnRefresh')}</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Offline / unreachable notice (silent broker-only mode stays usable) */}
        {offline && (
          <View style={[styles.noticeCard, { borderColor: 'rgba(239, 68, 68, 0.35)' }]}>
            <AppIcons.AlertCircle size={18} color="#EF4444" />
            <Text style={[styles.noticeText, { color: theme.textPrimary }]}>
              {t('rulesOfflineNotice')}
            </Text>
          </View>
        )}
        {!offline && actionError && (
          <View style={[styles.noticeCard, { borderColor: 'rgba(239, 68, 68, 0.35)' }]}>
            <AppIcons.AlertCircle size={18} color="#EF4444" />
            <Text style={[styles.noticeText, { color: theme.textPrimary }]}>{actionError}</Text>
          </View>
        )}

        {/* Add Rule (collapsible) */}
        <View
          style={[
            styles.sectionCard,
            {
              backgroundColor: theme.surfaceCard,
              borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
            },
          ]}
        >
          <TouchableOpacity
            style={styles.addHeaderRow}
            onPress={() => setShowAddForm((prev) => !prev)}
            activeOpacity={0.7}
          >
            <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
              {showAddForm ? t('btnHideAddRule') : t('btnAddRule')}
            </Text>
            <Text style={[styles.addChevron, { color: theme.textSecondary }]}>
              {showAddForm ? '▲' : '▼'}
            </Text>
          </TouchableOpacity>

          {showAddForm && (
            <View style={styles.formBody}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleNameLabel')}
              </Text>
              <TextInput
                style={inputStyle}
                value={name}
                onChangeText={setName}
                placeholder="e.g. Motion -> Light ON"
                placeholderTextColor={theme.textMuted}
              />

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleTriggerDeviceLabel')}
              </Text>
              {renderChipRow(TRIGGER_DEVICES, triggerDevice, setTriggerDevice)}

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleConditionFieldLabel')}
              </Text>
              <TextInput
                style={inputStyle}
                value={condField}
                onChangeText={setCondField}
                placeholder="action / data.tagId"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleOperatorLabel')}
              </Text>
              {renderChipRow(OPERATORS, condOperator, setCondOperator)}

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleConditionValueLabel')}
              </Text>
              <TextInput
                style={inputStyle}
                value={condValue}
                onChangeText={setCondValue}
                placeholder="MOTION_DETECTED"
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleActionTypeLabel')}
              </Text>
              {renderChipRow(
                [t('ruleActionCommand'), t('ruleActionNotify')],
                actionType === 'command' ? t('ruleActionCommand') : t('ruleActionNotify'),
                (value) => setActionType(value === t('ruleActionCommand') ? 'command' : 'notify')
              )}

              {actionType === 'command' ? (
                renderChipRow(COMMAND_CHOICES, commandChoice, setCommandChoice)
              ) : (
                <TextInput
                  style={inputStyle}
                  value={notifyMessage}
                  onChangeText={setNotifyMessage}
                  placeholder={t('ruleNotifyMessageLabel')}
                  placeholderTextColor={theme.textMuted}
                />
              )}

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                {t('ruleCooldownLabel')}
              </Text>
              <TextInput
                style={inputStyle}
                value={cooldown}
                onChangeText={setCooldown}
                keyboardType="numeric"
                placeholder="0"
                placeholderTextColor={theme.textMuted}
              />

              {formError && (
                <View style={[styles.formErrorBox, { borderColor: 'rgba(239, 68, 68, 0.4)' }]}>
                  <AppIcons.AlertCircle size={16} color="#EF4444" />
                  <Text style={[styles.formErrorText, { color: theme.textPrimary }]}>
                    {formError}
                  </Text>
                </View>
              )}

              <View style={styles.formBtnRow}>
                <TouchableOpacity
                  style={[
                    styles.primaryBtn,
                    { backgroundColor: isDarkMode ? '#FFFFFF' : '#111216' },
                  ]}
                  onPress={handleCreate}
                  activeOpacity={0.8}
                  disabled={submitting}
                >
                  <Text
                    style={[styles.primaryBtnText, { color: isDarkMode ? '#111216' : '#FFFFFF' }]}
                  >
                    {t('btnCreateRule')}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.secondaryBtn,
                    {
                      borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)',
                    },
                  ]}
                  onPress={() => {
                    resetForm();
                    setShowAddForm(false);
                  }}
                  activeOpacity={0.8}
                >
                  <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                    {t('btnCancel')}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>

        {/* Rules List */}
        {loading ? (
          <View style={styles.emptyContainer}>
            <Text style={[styles.emptySub, { color: theme.textSecondary }]}>...</Text>
          </View>
        ) : rules.length === 0 && !offline ? (
          <View style={styles.emptyContainer}>
            <AppIcons.RulesOutline size={48} color={theme.textSecondary} />
            <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>
              {t('rulesEmptyTitle')}
            </Text>
            <Text style={[styles.emptySub, { color: theme.textSecondary }]}>
              {t('rulesEmptySub')}
            </Text>
          </View>
        ) : (
          rules.map((rule) => (
            <View
              key={rule.id}
              style={[
                styles.ruleCard,
                {
                  backgroundColor: theme.surfaceCard,
                  borderColor: isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
                },
              ]}
            >
              <View style={styles.ruleTopRow}>
                <View style={styles.ruleInfo}>
                  <Text style={[styles.ruleName, { color: theme.textPrimary }]} numberOfLines={1}>
                    {rule.name}
                  </Text>
                  <Text style={[styles.ruleMeta, { color: theme.textSecondary }]}>
                    {`When: ${describeMatch(rule)}`}
                  </Text>
                  {describeConditions(rule) !== '' && (
                    <Text
                      style={[styles.ruleMeta, { color: theme.textSecondary }]}
                      numberOfLines={2}
                    >
                      {`If: ${describeConditions(rule)}`}
                    </Text>
                  )}
                  <Text style={[styles.ruleMeta, { color: theme.textSecondary }]} numberOfLines={2}>
                    {`Then: ${describeActions(rule)}`}
                  </Text>
                  <Text style={[styles.ruleTriggerCount, { color: '#2563EB' }]}>
                    {t('ruleTriggerCount', { count: rule.triggerCount ?? 0 })}
                  </Text>
                </View>
                <Switch
                  value={rule.enabled}
                  onValueChange={() => handleToggle(rule)}
                  testID={`rule-switch-${rule.id}`}
                  thumbColor={rule.enabled ? '#2563EB' : '#9CA3AF'}
                />
              </View>
              <TouchableOpacity
                style={styles.deleteBtn}
                onPress={() => handleDelete(rule)}
                testID={`rule-delete-${rule.id}`}
                activeOpacity={0.7}
              >
                <AppIcons.Close size={13} color="#EF4444" />
                <Text style={styles.deleteBtnText}>{t('btnDeleteRule')}</Text>
              </TouchableOpacity>
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
  },
  headerTitleCol: {
    flex: 1,
    marginRight: spacing.sm,
  },
  title: {
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  subtitle: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 2,
  },
  refreshBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.md,
    gap: 4,
  },
  refreshBtnText: {
    color: '#2563EB',
    fontSize: 12,
    fontWeight: '700',
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: spacing.lg,
    paddingBottom: 110,
    gap: spacing.md,
  },
  noticeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '600',
  },
  sectionCard: {
    borderRadius: radius.xl,
    padding: spacing.md,
    borderWidth: 1,
  },
  addHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  addChevron: {
    fontSize: 11,
    fontWeight: '700',
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  formBody: {
    marginTop: spacing.md,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 4,
    marginTop: spacing.sm,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    fontFamily: 'monospace',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.full,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 11,
    fontWeight: '700',
  },
  formErrorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: spacing.md,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  formErrorText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '600',
  },
  formBtnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: spacing.md,
  },
  primaryBtn: {
    flex: 2,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: radius.md,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
  secondaryBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    paddingHorizontal: spacing.xl,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginTop: spacing.md,
  },
  emptySub: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 4,
    lineHeight: 18,
  },
  ruleCard: {
    borderRadius: radius.xl,
    padding: spacing.md,
    borderWidth: 1,
  },
  ruleTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  ruleInfo: {
    flex: 1,
  },
  ruleName: {
    fontSize: 14,
    fontWeight: '700',
  },
  ruleMeta: {
    fontSize: 11,
    fontFamily: 'monospace',
    marginTop: 3,
  },
  ruleTriggerCount: {
    fontSize: 11,
    fontWeight: '700',
    marginTop: 4,
  },
  deleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    marginTop: spacing.sm,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.sm,
    backgroundColor: 'rgba(239, 68, 68, 0.08)',
  },
  deleteBtnText: {
    color: '#EF4444',
    fontSize: 11,
    fontWeight: '700',
  },
});
