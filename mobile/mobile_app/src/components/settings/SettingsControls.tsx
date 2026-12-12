import React from 'react';
import { View, Text, Switch, TouchableOpacity, StyleSheet } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { radius } from '@repo/design-tokens';

interface SettingToggleRowProps {
  title: string;
  subtitle: string;
  value: boolean;
  onToggle: () => void;
  activeColor?: string;
  disabled?: boolean;
}

export const SettingToggleRow: React.FC<SettingToggleRowProps> = ({
  title,
  subtitle,
  value,
  onToggle,
  activeColor = '#2563EB',
  disabled = false,
}) => {
  const { theme, isDarkMode } = useTheme();
  const dividerColor = isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)';

  return (
    <View style={[styles.toggleRow, { borderBottomColor: dividerColor, opacity: disabled ? 0.5 : 1 }]}>
      <View style={styles.toggleInfo}>
        <Text style={[styles.toggleTitle, { color: theme.textPrimary }]}>{title}</Text>
        <Text style={[styles.toggleSub, { color: theme.textSecondary }]}>{subtitle}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onToggle}
        disabled={disabled}
        thumbColor={value && !disabled ? activeColor : '#9CA3AF'}
      />
    </View>
  );
};

interface SegmentedOption<T extends string | number> {
  key: T;
  label: string;
}

interface SegmentedPillGroupProps<T extends string | number> {
  title: string;
  subtitle?: string;
  options: ReadonlyArray<SegmentedOption<T>>;
  selected: T;
  onSelect: (key: T) => void;
  dimmed?: boolean;
}

export function SegmentedPillGroup<T extends string | number>({
  title,
  subtitle,
  options,
  selected,
  onSelect,
  dimmed = false,
}: SegmentedPillGroupProps<T>) {
  const { theme, isDarkMode } = useTheme();
  const dividerColor = isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.04)';

  return (
    <View style={[styles.segmentedBlock, { borderBottomColor: dividerColor, opacity: dimmed ? 0.5 : 1 }]}>
      <Text style={[subtitle ? styles.toggleTitle : styles.segmentedLabel, { color: subtitle ? theme.textPrimary : theme.textSecondary }]}>
        {title}
      </Text>
      {subtitle && (
        <Text style={[styles.toggleSub, { color: theme.textSecondary, marginBottom: 8 }]}>
          {subtitle}
        </Text>
      )}
      <View style={styles.segmentedRow}>
        {options.map((opt) => {
          const isSelected = selected === opt.key;
          return (
            <TouchableOpacity
              key={String(opt.key)}
              style={[
                styles.segmentPill,
                {
                  backgroundColor: isSelected
                    ? isDarkMode
                      ? '#FFFFFF'
                      : '#111216'
                    : isDarkMode
                    ? 'rgba(255, 255, 255, 0.06)'
                    : 'rgba(0, 0, 0, 0.04)',
                },
              ]}
              onPress={() => onSelect(opt.key)}
              activeOpacity={0.75}
            >
              <Text
                style={[
                  styles.segmentPillText,
                  {
                    color: isSelected
                      ? isDarkMode
                        ? '#111216'
                        : '#FFFFFF'
                      : theme.textSecondary,
                  },
                ]}
              >
                {opt.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  toggleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  toggleInfo: {
    flex: 1,
    marginRight: 10,
  },
  toggleTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  toggleSub: {
    fontSize: 11,
    marginTop: 2,
  },
  segmentedBlock: {
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  segmentedLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 8,
  },
  segmentedRow: {
    flexDirection: 'row',
    gap: 8,
  },
  segmentPill: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentPillText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
