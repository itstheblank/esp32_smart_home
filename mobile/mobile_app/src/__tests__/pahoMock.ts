/**
 * Shared Paho MQTT mock for context/hook unit tests.
 * Simulates the broker connection boundary so MqttContext can be driven
 * deterministically (success or failure) and messages can be injected as if
 * they arrived from ESP32 on `smarthome/logs`.
 */
export type MockBehavior = 'fail' | 'success';

export interface MockSentMessage {
  topic: string;
  payload: string;
}

export const pahoMock = {
  clients: [] as MockPahoClient[],
  sentMessages: [] as MockSentMessage[],
  behavior: 'fail' as MockBehavior,
  sendShouldThrow: false,
  reset(behavior: MockBehavior = 'fail') {
    this.clients.length = 0;
    this.sentMessages.length = 0;
    this.behavior = behavior;
    this.sendShouldThrow = false;
  },
  lastClient(): MockPahoClient {
    const client = this.clients[this.clients.length - 1];
    if (!client) throw new Error('pahoMock: no client created yet');
    return client;
  },
};

export interface MockConnectOptions {
  useSSL?: boolean;
  keepAliveInterval?: number;
  cleanSession?: boolean;
  timeout?: number;
  userName?: string;
  password?: string;
  onSuccess?: () => void;
  onFailure?: (err: { errorCode: number; errorMessage: string }) => void;
}

export interface MockIncomingMessage {
  destinationName: string;
  payloadString: string;
}

export class MockPahoClient {
  onConnectionLost: ((response: { errorCode: number; errorMessage: string }) => void) | null = null;
  onMessageArrived: ((message: MockIncomingMessage) => void) | null = null;
  subscribedTopics: string[] = [];
  private connected = false;
  private connectOptions: MockConnectOptions | null = null;

  constructor(
    public host: string,
    public port: number,
    public path: string,
    public clientId: string
  ) {
    pahoMock.clients.push(this);
  }

  isConnected(): boolean {
    return this.connected;
  }

  connect(options: MockConnectOptions): void {
    this.connectOptions = options;
    if (pahoMock.behavior === 'success') {
      this.connected = true;
      options.onSuccess?.();
    } else {
      options.onFailure?.({ errorCode: 1, errorMessage: 'amqtt: connection refused' });
    }
  }

  subscribe(topic: string): void {
    this.subscribedTopics.push(topic);
  }

  send(message: { destinationName: string; payloadString: string }): void {
    if (pahoMock.sendShouldThrow) {
      throw new Error('pahoMock: send failed (simulated I/O error)');
    }
    pahoMock.sentMessages.push({
      topic: message.destinationName,
      payload: message.payloadString,
    });
  }

  disconnect(): void {
    this.connected = false;
  }

  /** Test helper: assert the pending connect options (SSL, keep-alive...). */
  get options(): MockConnectOptions | null {
    return this.connectOptions;
  }

  /** Test helper: deliver an incoming broker message through the client. */
  receiveMessage(topic: string, payload: string): void {
    this.onMessageArrived?.({ destinationName: topic, payloadString: payload });
  }

  /** Test helper: simulate an abnormal connection loss (errorCode !== 0). */
  loseConnection(errorMessage = 'amqtt: keepalive timeout'): void {
    this.connected = false;
    this.onConnectionLost?.({ errorCode: 1, errorMessage });
  }
}

export class MockPahoMessage {
  destinationName = '';
  qos: 0 | 1 | 2 = 0;
  retained = false;
  constructor(public payloadString: string) {}
}
