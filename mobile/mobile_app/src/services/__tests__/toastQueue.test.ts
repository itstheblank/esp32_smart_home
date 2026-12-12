import { describe, it, expect } from 'vitest';
import {
  ToastQueueEngine,
  TOAST_PRIORITY,
  shouldEmitToastForPolicy,
  type ToastRequest,
} from '../toastQueue';
import { DEFAULT_NOTIFICATION_CONFIG } from '../appStorage';

function makeToast(overrides: Partial<ToastRequest> = {}): ToastRequest {
  return {
    type: 'info',
    priority: TOAST_PRIORITY.ACTION,
    title: 'Đèn Chiếu Sáng: Đã BẬT',
    description: 'Relay GPIO 4 đã đóng mạch',
    dedupeKey: 'light-state',
    ...overrides,
  };
}

describe('ToastQueueEngine & Notification Policy (Slice 1)', () => {
  it('[ToastQueue][Preempt] CRITICAL toast preempts active lower-priority toast without dropping CRITICAL alert', () => {
    const queue = new ToastQueueEngine({ maxPending: 2 });

    const lightToast = queue.enqueue(
      makeToast({
        type: 'success',
        priority: TOAST_PRIORITY.ACTION,
        title: 'Light ON',
        dedupeKey: 'light',
      })
    );
    expect(queue.getCurrent()?.title).toBe('Light ON');
    expect(lightToast?.title).toBe('Light ON');

    // RFID DENIED arrives while Light ON toast is visible -> preempts immediately
    queue.enqueue(
      makeToast({
        type: 'error',
        priority: TOAST_PRIORITY.CRITICAL,
        title: 'RFID DENIED',
        dedupeKey: 'rfid-denied',
        actionTab: 'events',
      })
    );

    expect(queue.getCurrent()?.title).toBe('RFID DENIED');
    expect(queue.getCurrent()?.actionTab).toBe('events');
  });

  it('[ToastQueue][ProtectCritical] lower-priority toast arriving during CRITICAL alert queues instead of overwriting', () => {
    const queue = new ToastQueueEngine({ maxPending: 2 });

    queue.enqueue(
      makeToast({
        type: 'error',
        priority: TOAST_PRIORITY.CRITICAL,
        title: 'Door Jammed',
        dedupeKey: 'door-jam',
      })
    );

    queue.enqueue(
      makeToast({
        type: 'info',
        priority: TOAST_PRIORITY.INFO,
        title: 'Motion Detected',
        dedupeKey: 'motion',
      })
    );

    queue.enqueue(
      makeToast({
        type: 'warning',
        priority: TOAST_PRIORITY.WARNING,
        title: 'Door Open > 60s',
        dedupeKey: 'door-open',
      })
    );

    // Active toast stays Door Jammed
    expect(queue.getCurrent()?.title).toBe('Door Jammed');

    // Dismissing CRITICAL promotes highest-priority queued toast first (WARNING before INFO)
    const next1 = queue.dismissCurrent();
    expect(next1?.title).toBe('Door Open > 60s');

    const next2 = queue.dismissCurrent();
    expect(next2?.title).toBe('Motion Detected');

    const next3 = queue.dismissCurrent();
    expect(next3).toBeNull();
  });

  it('[ToastQueue][DedupeAndBound] coalesces duplicate dedupeKey and enforces maxPending bound', () => {
    const queue = new ToastQueueEngine({ maxPending: 2 });

    queue.enqueue(
      makeToast({
        priority: TOAST_PRIORITY.CRITICAL,
        title: 'Active Critical',
        dedupeKey: 'crit',
      })
    );

    // Enqueue same dedupeKey twice -> updates existing queued entry rather than duplicating
    queue.enqueue(
      makeToast({
        priority: TOAST_PRIORITY.ACTION,
        title: 'Light ON',
        dedupeKey: 'light',
      })
    );
    queue.enqueue(
      makeToast({
        priority: TOAST_PRIORITY.ACTION,
        title: 'Light OFF',
        dedupeKey: 'light',
      })
    );
    expect(queue.getPendingCount()).toBe(1);

    // Enqueue 2 more distinct items -> cap at maxPending = 2, dropping lowest priority/oldest
    queue.enqueue(
      makeToast({
        priority: TOAST_PRIORITY.INFO,
        title: 'Ambient Info',
        dedupeKey: 'info-1',
      })
    );
    queue.enqueue(
      makeToast({
        priority: TOAST_PRIORITY.WARNING,
        title: 'Important Warning',
        dedupeKey: 'warn-1',
      })
    );
    expect(queue.getPendingCount()).toBe(2);

    expect(queue.dismissCurrent()?.title).toBe('Important Warning');
    expect(queue.dismissCurrent()?.title).toBe('Light OFF');
    expect(queue.dismissCurrent()).toBeNull();
  });

  it('[ToastQueue][SameKeyReplace] replaces active toast immediately when same dedupeKey updates', () => {
    const queue = new ToastQueueEngine();
    queue.enqueue(makeToast({ title: 'Light ON', dedupeKey: 'light' }));
    queue.enqueue(makeToast({ title: 'Light OFF', dedupeKey: 'light' }));

    expect(queue.getCurrent()?.title).toBe('Light OFF');
    expect(queue.getPendingCount()).toBe(0);
  });

  it('[ToastPolicy] respects all 8 NotificationConfig flags while ALWAYS allowing manual-blocked and hardware errors', () => {
    const allOff = {
      ...DEFAULT_NOTIFICATION_CONFIG,
      doorToggle: false,
      lightToggle: false,
      securityAck: false,
      brokerStatus: false,
      deniedAlert: false,
      doorOpen: false,
      motionAlert: false,
      lwtAlert: false,
    };

    expect(shouldEmitToastForPolicy('doorToggle', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('lightToggle', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('securityAck', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('brokerStatus', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('deniedAlert', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('doorOpen', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('motionAlert', allOff)).toBe(false);
    expect(shouldEmitToastForPolicy('lwtAlert', allOff)).toBe(false);

    // Mandatory user/hardware feedback must never be muted silently
    expect(shouldEmitToastForPolicy('always', allOff)).toBe(true);

    // All enabled by default
    expect(shouldEmitToastForPolicy('doorToggle', DEFAULT_NOTIFICATION_CONFIG)).toBe(true);
    expect(shouldEmitToastForPolicy('doorOpen', DEFAULT_NOTIFICATION_CONFIG)).toBe(true);
  });

  it('[ToastQueue][Supersede] immediately clears obsolete higher-priority alert when superseded by resolution toast', () => {
    const queue = new ToastQueueEngine();

    // Door left open WARNING is visible
    queue.enqueue(
      makeToast({
        type: 'warning',
        priority: TOAST_PRIORITY.WARNING,
        title: 'Door Open > 30s',
        dedupeKey: 'door-left-open',
      })
    );
    expect(queue.getCurrent()?.title).toBe('Door Open > 30s');

    // User closes the door -> ACTION toast supersedes 'door-left-open' immediately!
    queue.enqueue(
      makeToast({
        type: 'success',
        priority: TOAST_PRIORITY.ACTION,
        title: 'Door Closed Securely',
        dedupeKey: 'door-state',
        supersedesKeys: ['door-left-open'],
      })
    );
    expect(queue.getCurrent()?.title).toBe('Door Closed Securely');
    expect(queue.getPendingCount()).toBe(0);
  });
});
