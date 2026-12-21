import type { TranslationKey } from '../constants/translations';

/**
 * Typed connection error codes (SSE transport era).
 *   NETWORK_OFFLINE     — the OS reports no connectivity (highest priority).
 *   INVALID_SERVER_CFG  — malformed server URL / host / scheme in Settings.
 *   SERVER_UNREACHABLE  — TCP/TLS or HTTP failure reaching the server.
 *   CONNECTION_TIMEOUT  — the connect attempt exceeded the timeout budget.
 *   STREAM_INTERRUPTED  — an established SSE stream ended or errored mid-run.
 *   AUTH_REQUIRED       — hardened 401: token missing/invalid/expired.
 *   RATE_LIMITED        — hardened 429: server-side rate limit hit.
 *   PUBLISH_FAILED      — `POST /api/cmd` failed at runtime.
 */
export type MqttErrorCode =
  | 'NETWORK_OFFLINE'
  | 'INVALID_SERVER_CFG'
  | 'SERVER_UNREACHABLE'
  | 'CONNECTION_TIMEOUT'
  | 'STREAM_INTERRUPTED'
  | 'AUTH_REQUIRED'
  | 'RATE_LIMITED'
  | 'PUBLISH_FAILED';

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
  /** Explicit override (e.g. mapped from an HTTP status) that wins over inference. */
  code?: MqttErrorCode;
}

function extractErrorMessage(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Error) return raw.message;
  if (raw && typeof raw === 'object' && 'errorMessage' in raw) {
    return String((raw as { errorMessage: unknown }).errorMessage ?? '');
  }
  return String(raw ?? 'Unknown MQTT error');
}

interface ErrorDescriptor {
  code: MqttErrorCode;
  messageKey: TranslationKey;
  hintKey: TranslationKey;
  retriable: boolean;
}

const ERROR_DESCRIPTORS: Record<MqttErrorCode, ErrorDescriptor> = {
  NETWORK_OFFLINE: {
    code: 'NETWORK_OFFLINE',
    messageKey: 'errNetworkOffline',
    hintKey: 'hintNetworkOffline',
    retriable: false,
  },
  INVALID_SERVER_CFG: {
    code: 'INVALID_SERVER_CFG',
    messageKey: 'errInvalidServerCfg',
    hintKey: 'hintInvalidServerCfg',
    retriable: false,
  },
  SERVER_UNREACHABLE: {
    code: 'SERVER_UNREACHABLE',
    messageKey: 'errServerUnreachable',
    hintKey: 'hintServerUnreachable',
    retriable: true,
  },
  CONNECTION_TIMEOUT: {
    code: 'CONNECTION_TIMEOUT',
    messageKey: 'errConnectionTimeout',
    hintKey: 'hintConnectionTimeout',
    retriable: true,
  },
  STREAM_INTERRUPTED: {
    code: 'STREAM_INTERRUPTED',
    messageKey: 'errStreamInterrupted',
    hintKey: 'hintStreamInterrupted',
    retriable: true,
  },
  AUTH_REQUIRED: {
    code: 'AUTH_REQUIRED',
    messageKey: 'errAuthRequired',
    hintKey: 'hintAuthRequired',
    retriable: false,
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    messageKey: 'errRateLimited',
    hintKey: 'hintRateLimited',
    retriable: true,
  },
  PUBLISH_FAILED: {
    code: 'PUBLISH_FAILED',
    messageKey: 'errPublishFailed',
    hintKey: 'hintPublishFailed',
    retriable: true,
  },
};

function descriptorFor(code: MqttErrorCode): ErrorDescriptor {
  return ERROR_DESCRIPTORS[code];
}

/**
 * Pure deterministic classifier turning raw transport/HTTP errors into typed
 * `MqttDiagnosticError` values with bilingual user messages & troubleshoot hints.
 */
export function classifyMqttError(
  rawError: unknown,
  options: ClassifyMqttErrorOptions = {}
): MqttDiagnosticError {
  const rawMessage = extractErrorMessage(rawError).slice(0, 240);
  const lower = rawMessage.toLowerCase();
  const occurredAtMs = options.nowMs ?? Date.now();

  const build = (code: MqttErrorCode): MqttDiagnosticError => ({
    code,
    rawMessage,
    messageKey: descriptorFor(code).messageKey,
    hintKey: descriptorFor(code).hintKey,
    retriable: descriptorFor(code).retriable,
    occurredAtMs,
  });

  if (options.isNetworkOnline === false) {
    return build('NETWORK_OFFLINE');
  }

  if (options.code) {
    return build(options.code);
  }

  if (options.phase === 'publish') {
    return build('PUBLISH_FAILED');
  }

  if (lower.includes('401') || lower.includes('unauthorized')) {
    return build('AUTH_REQUIRED');
  }

  if (lower.includes('429') || lower.includes('too many requests') || lower.includes('rate limit')) {
    return build('RATE_LIMITED');
  }

  if (
    lower.includes('invalid server') ||
    lower.includes('invalid url') ||
    lower.includes('invalid host') ||
    lower.includes('invalid port') ||
    lower.includes('cannot resolve host') ||
    lower.includes('name or service not known')
  ) {
    return build('INVALID_SERVER_CFG');
  }

  if (lower.includes('timed out') || lower.includes('timeout')) {
    return build('CONNECTION_TIMEOUT');
  }

  if (
    lower.includes('failed to fetch') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('refused') ||
    lower.includes('unreachable')
  ) {
    return build('SERVER_UNREACHABLE');
  }

  if (
    lower.includes('aborted') ||
    lower.includes('stream') ||
    options.phase === 'runtime'
  ) {
    return build('STREAM_INTERRUPTED');
  }

  return build('SERVER_UNREACHABLE');
}
