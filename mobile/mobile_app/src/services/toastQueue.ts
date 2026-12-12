import type { AppTab, NotificationConfig } from './appStorage';

export const TOAST_PRIORITY = {
  INFO: 0,
  ACTION: 1,
  WARNING: 2,
  CRITICAL: 3,
} as const;

export type ToastPriority = (typeof TOAST_PRIORITY)[keyof typeof TOAST_PRIORITY];
export type ToastKind = 'success' | 'warning' | 'error' | 'info';

export type ToastPolicyKey =
  | 'always'
  | 'doorToggle'
  | 'lightToggle'
  | 'securityAck'
  | 'brokerStatus'
  | 'deniedAlert'
  | 'doorOpen'
  | 'motionAlert'
  | 'lwtAlert';

export interface ToastRequest {
  type: ToastKind;
  priority: ToastPriority;
  title: string;
  description: string;
  dedupeKey?: string;
  /** Optional dedupeKeys of stale alerts that this toast resolves & replaces immediately */
  supersedesKeys?: string[];
  durationMs?: number;
  actionTab?: AppTab;
}

export interface ActiveToast extends ToastRequest {
  id: string;
}

export interface ToastQueueOptions {
  maxPending?: number;
}

export function shouldEmitToastForPolicy(
  policyKey: ToastPolicyKey,
  config: NotificationConfig
): boolean {
  if (policyKey === 'always') return true;
  return Boolean(config[policyKey]);
}

/**
 * Pure priority toast queue with deduplication and bounded pending buffer.
 * Ensures critical security/hardware alerts preempt lower-priority toasts
 * and cannot be silently overwritten by routine device sync bursts.
 */
export class ToastQueueEngine {
  private readonly maxPending: number;
  private current: ActiveToast | null = null;
  private pending: ActiveToast[] = [];
  private seq = 0;

  constructor(options: ToastQueueOptions = {}) {
    this.maxPending = Math.max(1, options.maxPending ?? 3);
  }

  enqueue(req: ToastRequest): ActiveToast {
    const item: ActiveToast = {
      ...req,
      id: `toast_${++this.seq}`,
    };

    // Clear any obsolete alerts (active or queued) superseded by this resolution event
    if (req.supersedesKeys && req.supersedesKeys.length > 0) {
      const supersedeSet = new Set(req.supersedesKeys);
      this.pending = this.pending.filter((p) => !p.dedupeKey || !supersedeSet.has(p.dedupeKey));
      if (this.current?.dedupeKey && supersedeSet.has(this.current.dedupeKey)) {
        this.current = null;
      }
    }

    if (!this.current) {
      this.current = item;
      return item;
    }

    // Same dedupeKey updates the active toast in place cleanly
    if (req.dedupeKey && this.current.dedupeKey === req.dedupeKey) {
      this.current = item;
      return item;
    }

    // Strictly higher priority preempts current toast; demote current if still worth showing
    if (item.priority > this.current.priority) {
      const displaced = this.current;
      this.current = item;
      if (displaced.priority >= TOAST_PRIORITY.WARNING) {
        this.insertPending(displaced);
      }
      return item;
    }

    // Equal priority below CRITICAL replaces active toast so manual user clicks feel instant
    if (item.priority === this.current.priority && item.priority < TOAST_PRIORITY.CRITICAL) {
      this.current = item;
      return item;
    }

    // Lower priority (or another CRITICAL while one is visible): queue cleanly
    this.insertPending(item);
    return this.current;
  }

  dismissCurrent(): ActiveToast | null {
    if (this.pending.length === 0) {
      this.current = null;
      return null;
    }

    // Promote highest-priority queued toast (FIFO among equal priorities)
    let bestIndex = 0;
    for (let i = 1; i < this.pending.length; i++) {
      if (this.pending[i]!.priority > this.pending[bestIndex]!.priority) {
        bestIndex = i;
      }
    }

    const [next] = this.pending.splice(bestIndex, 1);
    this.current = next ?? null;
    return this.current;
  }

  clear(): void {
    this.current = null;
    this.pending = [];
  }

  getCurrent(): ActiveToast | null {
    return this.current;
  }

  getPendingCount(): number {
    return this.pending.length;
  }

  private insertPending(item: ActiveToast): void {
    if (item.dedupeKey) {
      const existingIdx = this.pending.findIndex((p) => p.dedupeKey === item.dedupeKey);
      if (existingIdx !== -1) {
        this.pending[existingIdx] = item;
        return;
      }
    }

    this.pending.push(item);

    while (this.pending.length > this.maxPending) {
      // Drop the oldest lowest-priority queued item first
      let dropIdx = 0;
      for (let i = 1; i < this.pending.length; i++) {
        if (this.pending[i]!.priority < this.pending[dropIdx]!.priority) {
          dropIdx = i;
        }
      }
      this.pending.splice(dropIdx, 1);
    }
  }
}
