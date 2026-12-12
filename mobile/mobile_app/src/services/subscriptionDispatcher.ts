/**
 * Dynamic Subscription Dispatcher (Observer Pattern with Wildcard Support)
 */

export type TopicHandler = (topic: string, payload: string) => void;

export class SubscriptionDispatcher {
  private handlers = new Map<string, Set<TopicHandler>>();

  subscribe(topicPattern: string, handler: TopicHandler): () => void {
    if (!this.handlers.has(topicPattern)) {
      this.handlers.set(topicPattern, new Set());
    }
    this.handlers.get(topicPattern)!.add(handler);

    return () => {
      const set = this.handlers.get(topicPattern);
      if (set) {
        set.delete(handler);
        if (set.size === 0) {
          this.handlers.delete(topicPattern);
        }
      }
    };
  }

  dispatch(incomingTopic: string, payload: string): number {
    let notifiedCount = 0;

    // 1. Exact match dispatch (snapshot Set to prevent re-entrant subscribe/unsubscribe anomalies)
    const exactHandlers = this.handlers.get(incomingTopic);
    if (exactHandlers) {
      for (const handler of Array.from(exactHandlers)) {
        try {
          handler(incomingTopic, payload);
          notifiedCount++;
        } catch (err) {
          console.error(`[Dispatcher Error] Topic ${incomingTopic}:`, err);
        }
      }
    }

    // 2. Wildcard '+' match dispatch (single level, e.g. smarthome/+)
    for (const [pattern, handlers] of Array.from(this.handlers.entries())) {
      if (pattern.endsWith('/+')) {
        const prefix = pattern.slice(0, -1); // e.g. "smarthome/"
        if (incomingTopic.startsWith(prefix) && !incomingTopic.slice(prefix.length).includes('/')) {
          for (const handler of Array.from(handlers)) {
            try {
              handler(incomingTopic, payload);
              notifiedCount++;
            } catch (err) {
              console.error(`[Dispatcher Wildcard Error] Pattern ${pattern}:`, err);
            }
          }
        }
      }
    }

    return notifiedCount;
  }

  getSubscriberCount(topicPattern?: string): number {
    if (topicPattern) return this.handlers.get(topicPattern)?.size ?? 0;
    let total = 0;
    this.handlers.forEach((set) => {
      total += set.size;
    });
    return total;
  }

  clear(): void {
    this.handlers.clear();
  }
}
