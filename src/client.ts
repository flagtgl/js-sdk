/**
 * Flags JavaScript Client SDK
 *
 * Evaluates flags remotely via the server (no rules exposed to the client).
 * Receives real-time updates via Server-Sent Events (SSE).
 *
 * Usage:
 *   const client = new FlagsClient({
 *     sdkKey: 'sdk-cli-your-key',
 *     baseURL: 'http://localhost:8080',
 *     user: { key: 'user-123', attributes: { plan: 'premium' } },
 *   });
 *
 *   await client.initialize();
 *   const enabled = client.boolVariation('my-flag', false);
 *
 *   client.on('change', (key, value) => {
 *     console.log(`Flag ${key} changed to ${value}`);
 *   });
 */

export type FlagValue = boolean | string | number | Record<string, unknown>;

export interface FlagUser {
  key: string;
  attributes?: Record<string, unknown>;
}

export interface FlagsConfig {
  sdkKey: string;
  baseURL: string;
  user: FlagUser;
  streaming?: boolean; // default: true
  flushInterval?: number; // event flush interval in ms (default: 30000)
  flushSize?: number; // event buffer size before auto-flush (default: 100)
}

interface EvalResult {
  key: string;
  value: FlagValue;
  variation: number;
  reason: string;
  version: number;
}

type ChangeListener = (key: string, newValue: FlagValue, oldValue: FlagValue | undefined) => void;
type ReadyListener = () => void;

export class FlagsClient {
  private config: FlagsConfig;
  private flags: Map<string, EvalResult> = new Map();
  private changeListeners: ChangeListener[] = [];
  private readyListeners: ReadyListener[] = [];
  private eventSource: EventSource | null = null;
  private eventBuffer: Array<Record<string, unknown>> = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private ready = false;

  constructor(config: FlagsConfig) {
    this.config = {
      streaming: true,
      flushInterval: 30000,
      flushSize: 100,
      ...config,
    };
  }

  /** Initialize the client: fetch initial flag values and start streaming. */
  async initialize(): Promise<void> {
    await this.fetchFlags();
    this.ready = true;
    this.readyListeners.forEach((fn) => fn());

    if (this.config.streaming) {
      this.startStreaming();
    }

    this.startFlushTimer();
  }

  /** Close the client: stop streaming and flush remaining events. */
  close(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }

  /** Get a boolean flag value. */
  boolVariation(key: string, defaultValue: boolean): boolean {
    const result = this.flags.get(key);
    if (result === undefined || typeof result.value !== 'boolean') {
      return defaultValue;
    }
    return result.value;
  }

  /** Get a string flag value. */
  stringVariation(key: string, defaultValue: string): string {
    const result = this.flags.get(key);
    if (result === undefined || typeof result.value !== 'string') {
      return defaultValue;
    }
    return result.value;
  }

  /** Get a number flag value. */
  numberVariation(key: string, defaultValue: number): number {
    const result = this.flags.get(key);
    if (result === undefined || typeof result.value !== 'number') {
      return defaultValue;
    }
    return result.value;
  }

  /** Get a JSON flag value. */
  jsonVariation<T>(key: string, defaultValue: T): T {
    const result = this.flags.get(key);
    if (result === undefined || typeof result.value !== 'object') {
      return defaultValue;
    }
    return result.value as T;
  }

  /** Get all flag values as a map. */
  allFlags(): Record<string, FlagValue> {
    const result: Record<string, FlagValue> = {};
    this.flags.forEach((v, k) => {
      result[k] = v.value;
    });
    return result;
  }

  /** Register a change listener. Called when any flag value changes. */
  on(event: 'change', listener: ChangeListener): void;
  on(event: 'ready', listener: ReadyListener): void;
  on(event: 'change' | 'ready', listener: ChangeListener | ReadyListener): void {
    if (event === 'change') {
      this.changeListeners.push(listener as ChangeListener);
    } else if (event === 'ready') {
      if (this.ready) {
        (listener as ReadyListener)();
      } else {
        this.readyListeners.push(listener as ReadyListener);
      }
    }
  }

  /** Track a custom event for analytics. */
  track(eventName: string, data?: Record<string, unknown>): void {
    this.eventBuffer.push({
      type: 'custom',
      event: eventName,
      user_key: this.config.user.key,
      data,
      timestamp: Date.now(),
    });

    if (this.eventBuffer.length >= (this.config.flushSize ?? 100)) {
      this.flush();
    }
  }

  /** Update the user context and re-evaluate flags. */
  async identify(user: FlagUser): Promise<void> {
    this.config.user = user;
    await this.fetchFlags();
  }

  private async fetchFlags(): Promise<void> {
    const resp = await fetch(`${this.config.baseURL}/api/sdk/eval`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.sdkKey}`,
      },
      body: JSON.stringify(this.config.user),
    });

    if (!resp.ok) {
      throw new Error(`Flag evaluation failed: ${resp.status}`);
    }

    const results: EvalResult[] = await resp.json();
    const oldFlags = new Map(this.flags);

    this.flags.clear();
    for (const r of results) {
      this.flags.set(r.key, r);
    }

    // Emit change events
    if (oldFlags.size > 0) {
      this.flags.forEach((newResult, key) => {
        const oldResult = oldFlags.get(key);
        if (!oldResult || JSON.stringify(oldResult.value) !== JSON.stringify(newResult.value)) {
          this.changeListeners.forEach((fn) => fn(key, newResult.value, oldResult?.value));
        }
      });
    }
  }

  private startStreaming(): void {
    const url = `${this.config.baseURL}/api/sdk/eval/stream`;

    this.eventSource = new EventSource(url);

    // Override the default EventSource to include auth header
    // EventSource doesn't support custom headers, so we use a workaround:
    // Close the native EventSource and use fetch-based SSE
    this.eventSource.close();
    this.eventSource = null;

    this.connectSSE();
  }

  private async connectSSE(): Promise<void> {
    const url = `${this.config.baseURL}/api/sdk/eval/stream`;

    try {
      const resp = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.config.sdkKey}`,
          Accept: 'text/event-stream',
        },
      });

      if (!resp.ok || !resp.body) {
        throw new Error(`SSE connection failed: ${resp.status}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        let eventType = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) {
            eventType = line.slice(7);
          } else if (line.startsWith('data: ')) {
            this.handleSSEEvent(eventType, line.slice(6));
            eventType = '';
          }
        }
      }
    } catch {
      // Reconnect after a delay
      setTimeout(() => this.connectSSE(), 5000);
    }
  }

  private handleSSEEvent(type_: string, data: string): void {
    switch (type_) {
      case 'flag_update':
      case 'flag_delete':
      case 'segment_update':
        // Re-evaluate all flags
        this.fetchFlags().catch(() => {});
        break;
    }
  }

  private startFlushTimer(): void {
    this.flushTimer = setInterval(() => {
      this.flush();
    }, this.config.flushInterval ?? 30000);
  }

  private flush(): void {
    if (this.eventBuffer.length === 0) return;

    const events = [...this.eventBuffer];
    this.eventBuffer = [];

    fetch(`${this.config.baseURL}/api/sdk/events/bulk`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.sdkKey}`,
      },
      body: JSON.stringify(events),
    }).catch(() => {
      // Best-effort analytics
    });
  }
}
