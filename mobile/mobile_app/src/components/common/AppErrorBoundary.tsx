import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { radius, spacing } from '@repo/design-tokens';

interface AppErrorBoundaryProps {
  children: ReactNode;
  scopeLabel?: string;
  title?: string;
  description?: string;
  retryLabel?: string;
  /** Optional test/preview hook to render the fallback deterministically */
  initialError?: string | null;
  onError?: (error: Error, info: ErrorInfo) => void;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

/**
 * Fault-isolation React ErrorBoundary (root + per-screen) so an unexpected
 * rendering crash never leaves the user with a blank white screen or blocks
 * emergency hardware controls in sibling tabs (M-06).
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: Boolean(props.initialError),
      errorMessage: props.initialError ?? null,
    };
  }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected UI error',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
    console.error(`[AppErrorBoundary:${this.props.scopeLabel ?? 'App'}]`, error.message);
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: null });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = this.props.title ?? 'Đã xảy ra sự cố hiển thị ngoài ý muốn';
    const description =
      this.props.description ??
      'Phân hệ vừa gặp lỗi giao diện cục bộ. Các thiết bị phần cứng vẫn an toàn.';
    const retryLabel = this.props.retryLabel ?? 'Khôi phục giao diện';

    return (
      <View style={styles.container}>
        <View style={styles.card}>
          {this.props.scopeLabel && (
            <Text style={styles.scopeBadge}>{this.props.scopeLabel.toUpperCase()}</Text>
          )}
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.desc}>{description}</Text>
          {this.state.errorMessage && (
            <Text style={styles.detail} numberOfLines={2}>
              {this.state.errorMessage}
            </Text>
          )}
          <TouchableOpacity
            style={styles.retryBtn}
            onPress={this.handleReset}
            activeOpacity={0.85}
          >
            <Text style={styles.retryText}>{retryLabel}</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  card: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#1E293B',
    borderRadius: radius.xl,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.35)',
  },
  scopeBadge: {
    color: '#F87171',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.8,
    marginBottom: 6,
  },
  title: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '800',
    marginBottom: 6,
  },
  desc: {
    color: '#CBD5E1',
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 10,
  },
  detail: {
    color: '#94A3B8',
    fontSize: 11,
    fontFamily: 'monospace',
    marginBottom: 14,
  },
  retryBtn: {
    backgroundColor: '#FFFFFF',
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderRadius: radius.lg,
    alignItems: 'center',
  },
  retryText: {
    color: '#111216',
    fontSize: 13,
    fontWeight: '800',
  },
});
