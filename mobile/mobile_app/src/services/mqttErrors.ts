import type { TranslationKey } from '../constants/translations';

export type MqttErrorCode =
  | 'NETWORK_OFFLINE'
  | 'INVALID_BROKER_CFG'
  | 'WS_UNREACHABLE'
  | 'CONNECTION_TIMEOUT'
  | 'KEEPALIVE_LOST'
  | 'PUBLISH_FAILED'
  | 'ESP32_SILENT'
  | 'PROTOCOL_PARSE_ERR';

export interface MqttDiagnosticError {
  code: MqttErrorCode;
  rawMessage: string;
  messageKey: TranslationKey;
  hintKey: TranslationKey;
  retriable: boolean;
  occurredAtMs: number;
}

export interface ClassifyMqttErrorOptions {
  isNetworkOnline?: boolean;
  phase?: 'connect' | 'runtime' | 'publish';
  nowMs?: number;
}

function extractErrorMessage(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Error) return raw.message;
  if (raw && typeof raw === 'object' && 'errorMessage' in raw) {
    return String((raw as { errorMessage: unknown }).errorMessage ?? '');
  }
  return String(raw ?? 'Unknown MQTT error');
}

/**
 * Pure deterministic classifier turning raw Paho/WebSocket/network errors into
 * typed `MqttDiagnosticError` values with bilingual user messages & troubleshoot hints.
 */
export function classifyMqttError(
  rawError: unknown,
  options: ClassifyMqttErrorOptions = {}
): MqttDiagnosticError {
  const rawMessage = extractErrorMessage(rawError).slice(0, 240);
  const lower = rawMessage.toLowerCase();
  const occurredAtMs = options.nowMs ?? Date.now();

  if (options.isNetworkOnline === false) {
    return {
      code: 'NETWORK_OFFLINE',
      rawMessage,
      messageKey: 'errNetworkOffline',
      hintKey: 'hintNetworkOffline',
      retriable: false,
      occurredAtMs,
    };
  }

  if (options.phase === 'publish') {
    return {
      code: 'PUBLISH_FAILED',
      rawMessage,
      messageKey: 'errPublishFailed',
      hintKey: 'hintPublishFailed',
      retriable: true,
      occurredAtMs,
    };
  }

  if (
    lower.includes('amqjs0013e') ||
    lower.includes('invalid argument') ||
    lower.includes('invalid host') ||
    lower.includes('invalid port') ||
    lower.includes('invalid uri') ||
    lower.includes('reserved client')
  ) {
    return {
      code: 'INVALID_BROKER_CFG',
      rawMessage,
      messageKey: 'errInvalidBrokerCfg',
      hintKey: 'hintInvalidBrokerCfg',
      retriable: false,
      occurredAtMs,
    };
  }

  if (
    lower.includes('amqjs0012e') ||
    lower.includes('timed out') ||
    lower.includes('timeout')
  ) {
    return {
      code: 'CONNECTION_TIMEOUT',
      rawMessage,
      messageKey: 'errConnectionTimeout',
      hintKey: 'hintConnectionTimeout',
      retriable: true,
      occurredAtMs,
    };
  }

  if (
    lower.includes('amqjs0008i') ||
    lower.includes('socket closed') ||
    lower.includes('keepalive') ||
    lower.includes('ping timeout') ||
    options.phase === 'runtime'
  ) {
    return {
      code: 'KEEPALIVE_LOST',
      rawMessage,
      messageKey: 'errKeepaliveLost',
      hintKey: 'hintKeepaliveLost',
      retriable: true,
      occurredAtMs,
    };
  }

  return {
    code: 'WS_UNREACHABLE',
    rawMessage,
    messageKey: 'errWsUnreachable',
    hintKey: 'hintWsUnreachable',
    retriable: true,
    occurredAtMs,
  };
}
