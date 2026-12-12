export interface DoorOpenMonitorDeps {
  onAlert: (thresholdSec: number) => void;
  now?: () => number;
}

export function formatOpenDuration(elapsedMs: number): string {
  const safeSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Pure timer controller that tracks continuous door-open duration and fires
 * `onAlert(thresholdSec)` once per open cycle, supporting live threshold changes
 * (30s / 60s / 120s) without leaking timers.
 */
export class DoorOpenMonitor {
  private readonly onAlert: (thresholdSec: number) => void;
  private readonly now: () => number;

  private openedAtMs: number | null = null;
  private activeThresholdSec: number | null = null;
  private alertedForCycle = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: DoorOpenMonitorDeps) {
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? (() => Date.now());
  }

  sync(isOpen: boolean, thresholdSec: number): void {
    if (!isOpen) {
      this.reset();
      return;
    }

    const safeThresholdSec = Math.max(1, Math.floor(thresholdSec));

    if (this.openedAtMs === null) {
      this.openedAtMs = this.now();
      this.alertedForCycle = false;
    }

    if (this.alertedForCycle) {
      this.activeThresholdSec = safeThresholdSec;
      return;
    }

    if (this.activeThresholdSec === safeThresholdSec && this.timer !== null) {
      return;
    }

    this.activeThresholdSec = safeThresholdSec;
    this.clearTimer();

    const elapsedMs = Math.max(0, this.now() - this.openedAtMs);
    const remainingMs = safeThresholdSec * 1000 - elapsedMs;

    if (remainingMs <= 0) {
      this.alertedForCycle = true;
      this.onAlert(safeThresholdSec);
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.openedAtMs !== null && !this.alertedForCycle) {
        this.alertedForCycle = true;
        this.onAlert(safeThresholdSec);
      }
    }, remainingMs);
  }

  reset(): void {
    this.clearTimer();
    this.openedAtMs = null;
    this.activeThresholdSec = null;
    this.alertedForCycle = false;
  }

  dispose(): void {
    this.reset();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
