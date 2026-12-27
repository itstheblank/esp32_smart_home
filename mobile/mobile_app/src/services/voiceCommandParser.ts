/**
 * Voice Command Parser (Phase 4 - Task 5)
 *
 * Maps Vietnamese & English spoken/typed phrases to contract-v2.0.0
 * `MqttCommandPayload`s for `smarthome/cmd`:
 *
 *   "bật đèn" / "bat den" / "turn on light"  → LIGHT ON
 *   "tắt đèn" / "tat den" / "light off"      → LIGHT OFF
 *   "mở cửa"  / "mo cua"  / "open door"      → DOOR OPEN  (requiresConfirmation!)
 *   "đóng cửa" / "dong cua" / "close door"   → DOOR CLOSE
 *
 * SECURITY RULE: `DOOR_OPEN` ALWAYS returns `requiresConfirmation: true` so
 * ambient audio or accidental speech can never unlock the door without an
 * explicit confirmation tap. Ambiguous input (conflicting actions, empty or
 * unrelated chatter like "hôm nay trời đẹp", "xin chào", "mở nhạc") never
 * produces a command.
 *
 * Pure TypeScript (no React/MQTT imports) so it is unit-testable in Vitest.
 */
import { DEFAULT_DEVICE_IDS, MqttCommandPayload } from '@repo/contracts';

export type VoiceIntentKey = 'LIGHT_ON' | 'LIGHT_OFF' | 'DOOR_OPEN' | 'DOOR_CLOSE';

/** Discriminated union returned by `parseVoiceCommand`. */
export type VoiceParseResult =
  | {
      matched: true;
      command: MqttCommandPayload;
      requiresConfirmation: boolean;
      intentKey: VoiceIntentKey;
      normalizedTranscript: string;
    }
  | {
      matched: false;
      reason: 'empty' | 'unsupported';
      normalizedTranscript: string;
    };

/**
 * Normalizes raw speech/transcript text for deterministic phrase matching:
 * lowercase, NFC→NFD with combining diacritics stripped (đ/Đ → d), and all
 * punctuation/symbols collapsed to single spaces. Works for BOTH accented
 * Vietnamese ("bật đèn" → "bat den") and already-unaccented text.
 */
export function normalizeTranscript(text: string): string {
  const lowered = (text ?? '').toString().toLowerCase().normalize('NFD');
  return lowered
    .replace(/đ/g, 'd') // đ/Đ has no NFD decomposition; map manually
    .replace(/[\u0300-\u036f]/g, '') // strip combining tone/diacritic marks
    .replace(/[^a-z0-9]+/g, ' ') // punctuation/symbols → separators
    .replace(/\s+/g, ' ')
    .trim();
}

/** Intent phrase table (matched against the normalized transcript). */
const INTENT_PHRASES: readonly (readonly [VoiceIntentKey, readonly string[]])[] = [
  [
    'LIGHT_ON',
    [
      'bat den',
      'light on',
      'lights on',
      'turn on light',
      'turn on the light',
      'turn on lights',
      'switch on light',
      'switch on the light',
    ],
  ],
  [
    'LIGHT_OFF',
    [
      'tat den',
      'light off',
      'lights off',
      'turn off light',
      'turn off the light',
      'turn off lights',
      'switch off light',
      'switch off the light',
    ],
  ],
  [
    'DOOR_OPEN',
    ['mo cua', 'mo khoa cua', 'open door', 'open the door', 'unlock door', 'unlock the door'],
  ],
  [
    'DOOR_CLOSE',
    ['dong cua', 'khoa cua', 'close door', 'close the door', 'lock door', 'lock the door'],
  ],
];

/**
 * Whole-word phrase match on the space-normalized transcript. Boundaries
 * keep e.g. "unlock door" from also matching the "lock door" phrase.
 */
function transcriptIncludes(transcript: string, phrase: string): boolean {
  return new RegExp(`(^| )${phrase}( |$)`).test(transcript);
}

/** Contract-v2.0.0 command payload per intent (`{device,id,action,data:{}}`). */
function buildIntentCommand(intentKey: VoiceIntentKey): MqttCommandPayload {
  switch (intentKey) {
    case 'LIGHT_ON':
      return { device: 'LIGHT', id: DEFAULT_DEVICE_IDS.LIGHT, action: 'ON', data: {} };
    case 'LIGHT_OFF':
      return { device: 'LIGHT', id: DEFAULT_DEVICE_IDS.LIGHT, action: 'OFF', data: {} };
    case 'DOOR_OPEN':
      return { device: 'DOOR', id: DEFAULT_DEVICE_IDS.DOOR, action: 'OPEN', data: {} };
    case 'DOOR_CLOSE':
    default:
      return { device: 'DOOR', id: DEFAULT_DEVICE_IDS.DOOR, action: 'CLOSE', data: {} };
  }
}

/** Negation tokens that must prevent accidental actuator execution (L-1). */
const NEGATION_PATTERN = /(^| )(don t|dont|do not|not|never|no|dung|khong|chua)( |$)/;

/**
 * Parses a transcript into a `VoiceParseResult`.
 *
 * - Empty (or punctuation-only) input → `{ matched: false, reason: 'empty' }`.
 * - Negated phrases (e.g. "don't open door", "đừng mở cửa") → `{ matched: false, reason: 'unsupported' }`.
 * - Unrelated ambient chatter → `{ matched: false, reason: 'unsupported' }`.
 * - Conflicting actions in one phrase (e.g. "bật đèn tắt đèn") →
 *   `{ matched: false, reason: 'unsupported' }` — never a lucky DOOR OPEN.
 * - Exactly one matched intent → the contract command, with
 *   `requiresConfirmation` true ONLY for DOOR OPEN.
 */
export function parseVoiceCommand(transcript: string): VoiceParseResult {
  const normalizedTranscript = normalizeTranscript(transcript);
  if (!normalizedTranscript) {
    return { matched: false, reason: 'empty', normalizedTranscript };
  }
  if (NEGATION_PATTERN.test(normalizedTranscript)) {
    return { matched: false, reason: 'unsupported', normalizedTranscript };
  }

  const matchedIntents = new Set<VoiceIntentKey>();
  for (const [intentKey, phrases] of INTENT_PHRASES) {
    if (phrases.some((phrase) => transcriptIncludes(normalizedTranscript, phrase))) {
      matchedIntents.add(intentKey);
    }
  }

  if (matchedIntents.size !== 1) {
    return { matched: false, reason: 'unsupported', normalizedTranscript };
  }

  const intentKey = matchedIntents.values().next().value as VoiceIntentKey;
  return {
    matched: true,
    command: buildIntentCommand(intentKey),
    // SECURITY: DOOR OPEN is never dispatched without explicit confirmation.
    requiresConfirmation: intentKey === 'DOOR_OPEN',
    intentKey,
    normalizedTranscript,
  };
}
