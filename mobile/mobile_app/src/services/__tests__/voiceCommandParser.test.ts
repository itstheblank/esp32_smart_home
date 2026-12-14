import { describe, it, expect } from 'vitest';
import { DEFAULT_DEVICE_IDS } from '@repo/contracts';
import {
  normalizeTranscript,
  parseVoiceCommand,
  VoiceIntentKey,
  VoiceParseResult,
} from '../voiceCommandParser';

/** Narrows a result to the matched variant or fails the test with context. */
function expectMatched(result: VoiceParseResult): Extract<VoiceParseResult, { matched: true }> {
  if (!result.matched) {
    throw new Error(`expected matched result, got: ${JSON.stringify(result)}`);
  }
  return result;
}

function expectUnmatched(
  result: VoiceParseResult
): Extract<VoiceParseResult, { matched: false }> {
  if (result.matched) {
    throw new Error(`expected unmatched result, got: ${JSON.stringify(result)}`);
  }
  return result as Extract<VoiceParseResult, { matched: false }>;
}

describe('normalizeTranscript', () => {
  it('strips Vietnamese diacritics and lowercases', () => {
    expect(normalizeTranscript('Bật Đèn')).toBe('bat den');
    expect(normalizeTranscript('Tắt đèn')).toBe('tat den');
    expect(normalizeTranscript('Mở cửa')).toBe('mo cua');
    expect(normalizeTranscript('Đóng cửa')).toBe('dong cua');
  });

  it('maps đ/Đ to plain d', () => {
    expect(normalizeTranscript('Đ')).toBe('d');
    expect(normalizeTranscript('đóng')).toBe('dong');
  });

  it('collapses punctuation and extra whitespace', () => {
    expect(normalizeTranscript('  Bật, đèn!  ')).toBe('bat den');
    expect(normalizeTranscript('light...   ON!!!')).toBe('light on');
  });

  it('returns an empty string for punctuation-only input', () => {
    expect(normalizeTranscript('!!! ???')).toBe('');
    expect(normalizeTranscript('')).toBe('');
  });
});

describe('parseVoiceCommand — accented Vietnamese', () => {
  it('parses "bật đèn" to LIGHT ON', () => {
    const result = expectMatched(parseVoiceCommand('bật đèn'));
    expect(result.intentKey).toBe('LIGHT_ON');
    expect(result.requiresConfirmation).toBe(false);
    expect(result.command).toEqual({
      device: 'LIGHT',
      id: DEFAULT_DEVICE_IDS.LIGHT,
      action: 'ON',
      data: {},
    });
    expect(result.normalizedTranscript).toBe('bat den');
  });

  it('parses "tắt đèn" to LIGHT OFF', () => {
    const result = expectMatched(parseVoiceCommand('tắt đèn'));
    expect(result.intentKey).toBe('LIGHT_OFF');
    expect(result.requiresConfirmation).toBe(false);
    expect(result.command).toEqual({
      device: 'LIGHT',
      id: DEFAULT_DEVICE_IDS.LIGHT,
      action: 'OFF',
      data: {},
    });
  });

  it('parses "mở cửa" to DOOR OPEN requiring confirmation', () => {
    const result = expectMatched(parseVoiceCommand('mở cửa'));
    expect(result.intentKey).toBe('DOOR_OPEN');
    expect(result.requiresConfirmation).toBe(true);
    expect(result.command).toEqual({
      device: 'DOOR',
      id: DEFAULT_DEVICE_IDS.DOOR,
      action: 'OPEN',
      data: {},
    });
  });

  it('parses "đóng cửa" to DOOR CLOSE', () => {
    const result = expectMatched(parseVoiceCommand('đóng cửa'));
    expect(result.intentKey).toBe('DOOR_CLOSE');
    expect(result.requiresConfirmation).toBe(false);
    expect(result.command).toEqual({
      device: 'DOOR',
      id: DEFAULT_DEVICE_IDS.DOOR,
      action: 'CLOSE',
      data: {},
    });
  });
});

describe('parseVoiceCommand — unaccented Vietnamese', () => {
  it('parses "bat den" / "tat den" / "mo cua" / "dong cua" identically', () => {
    expect(expectMatched(parseVoiceCommand('bat den')).intentKey).toBe('LIGHT_ON');
    expect(expectMatched(parseVoiceCommand('tat den')).intentKey).toBe('LIGHT_OFF');
    expect(expectMatched(parseVoiceCommand('mo cua')).intentKey).toBe('DOOR_OPEN');
    expect(expectMatched(parseVoiceCommand('dong cua')).intentKey).toBe('DOOR_CLOSE');
  });

  it('is case and punctuation insensitive', () => {
    expect(expectMatched(parseVoiceCommand('  BẬT   ĐÈN  ')).intentKey).toBe('LIGHT_ON');
    expect(expectMatched(parseVoiceCommand('Mo cua!')).intentKey).toBe('DOOR_OPEN');
  });
});

describe('parseVoiceCommand — English', () => {
  const cases: [string, VoiceIntentKey][] = [
    ['turn on light', 'LIGHT_ON'],
    ['light on', 'LIGHT_ON'],
    ['turn off the light', 'LIGHT_OFF'],
    ['light off', 'LIGHT_OFF'],
    ['open door', 'DOOR_OPEN'],
    ['open the door', 'DOOR_OPEN'],
    ['unlock door', 'DOOR_OPEN'],
    ['close door', 'DOOR_CLOSE'],
    ['lock door', 'DOOR_CLOSE'],
  ];

  it.each(cases)('parses "%s" to %s', (transcript, intentKey) => {
    const result = expectMatched(parseVoiceCommand(transcript));
    expect(result.intentKey).toBe(intentKey);
    expect(result.normalizedTranscript).toBe(transcript);
  });

  it('never treats "unlock door" as a lock intent', () => {
    const result = expectMatched(parseVoiceCommand('unlock door'));
    expect(result.intentKey).toBe('DOOR_OPEN');
  });
});

describe('parseVoiceCommand — confirmation policy', () => {
  it('requires confirmation strictly for DOOR OPEN', () => {
    expect(expectMatched(parseVoiceCommand('mo cua')).requiresConfirmation).toBe(true);
    expect(expectMatched(parseVoiceCommand('open the door')).requiresConfirmation).toBe(true);
    expect(expectMatched(parseVoiceCommand('bat den')).requiresConfirmation).toBe(false);
    expect(expectMatched(parseVoiceCommand('tat den')).requiresConfirmation).toBe(false);
    expect(expectMatched(parseVoiceCommand('dong cua')).requiresConfirmation).toBe(false);
    expect(expectMatched(parseVoiceCommand('close door')).requiresConfirmation).toBe(false);
  });

  it('keeps confirmation true with filler words around the phrase', () => {
    const result = expectMatched(parseVoiceCommand('please open the door now'));
    expect(result.intentKey).toBe('DOOR_OPEN');
    expect(result.requiresConfirmation).toBe(true);
  });
});

describe('parseVoiceCommand — MQTT contract shape', () => {
  it('emits contract v2.0.0 payloads {device,id,action,data:{}} with id 1', () => {
    const light = expectMatched(parseVoiceCommand('bat den'));
    expect(Object.keys(light.command).sort()).toEqual(['action', 'data', 'device', 'id']);
    expect(light.command.device).toBe('LIGHT');
    expect(light.command.id).toBe(DEFAULT_DEVICE_IDS.LIGHT);
    expect(light.command.id).toBe(1);
    expect(light.command.data).toEqual({});

    const door = expectMatched(parseVoiceCommand('mo cua'));
    expect(door.command.device).toBe('DOOR');
    expect(door.command.id).toBe(DEFAULT_DEVICE_IDS.DOOR);
    expect(door.command.id).toBe(1);
    expect(door.command.data).toEqual({});
  });
});

describe('parseVoiceCommand — rejection', () => {
  it('rejects empty and punctuation-only transcripts with reason "empty"', () => {
    expect(parseVoiceCommand('')).toEqual({
      matched: false,
      reason: 'empty',
      normalizedTranscript: '',
    });
    expect(expectUnmatched(parseVoiceCommand('   ')).reason).toBe('empty');
    expect(expectUnmatched(parseVoiceCommand('!!! ???')).reason).toBe('empty');
  });

  it('rejects ambient chatter with reason "unsupported"', () => {
    for (const chatter of ['hôm nay trời đẹp', 'xin chào', 'mở nhạc', 'what a nice day']) {
      const result = expectUnmatched(parseVoiceCommand(chatter));
      expect(result.reason).toBe('unsupported');
      expect(result.normalizedTranscript.length).toBeGreaterThan(0);
    }
  });

  it('rejects conflicting actions in one phrase (never a lucky DOOR OPEN)', () => {
    for (const transcript of [
      'bật đèn tắt đèn',
      'bat den tat den',
      'mo cua dong cua',
      'turn on light and turn off light',
      'light on light off',
    ]) {
      const result = expectUnmatched(parseVoiceCommand(transcript));
      expect(result.reason).toBe('unsupported');
    }
  });

  it('never accidentally returns DOOR OPEN for ambient speech', () => {
    for (const chatter of ['xin chào', 'mở nhạc', 'hôm nay trời đẹp', 'đèn đẹp quá']) {
      const result = parseVoiceCommand(chatter);
      if (result.matched) {
        expect(result.intentKey).not.toBe('DOOR_OPEN');
      }
    }
  });
});
