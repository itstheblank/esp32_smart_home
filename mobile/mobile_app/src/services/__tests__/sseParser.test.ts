import { describe, it, expect } from 'vitest';
import { SseFrameParser, type SseEvent } from '../sseParser';

/**
 * Server wire format (server/controllers/api_controller.py `GET /api/stream`):
 *   - every log entry  → `data: {json}\n\n`
 *   - keep-alive       → `: keepalive\n\n` (comment frame, every 15s of silence)
 * The parser must be a pure incremental text sink: chunks may split frames at
 * ANY byte boundary and may use either LF or CRLF line endings.
 */
interface Collector {
  events: SseEvent[];
  comments: string[];
  parser: SseFrameParser;
}

function makeParser(options: { maxBufferLength?: number } = {}): Collector {
  const events: SseEvent[] = [];
  const comments: string[] = [];
  const parser = new SseFrameParser({
    onEvent: (event) => events.push(event),
    onComment: (comment) => comments.push(comment),
    maxBufferLength: options.maxBufferLength,
  });
  return { events, comments, parser };
}

describe('SseFrameParser (incremental SSE text protocol parser)', () => {
  it('[Sse][LfFrame] parses a single LF-terminated data frame exactly as the server writes it', () => {
    const { events, comments, parser } = makeParser();
    const entry = { time: '10:00:00', topic: 'smarthome/logs', device: 'LIGHT', raw: '{}' };
    parser.push(`data: ${JSON.stringify(entry)}\n\n`);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.data)).toEqual(entry);
    expect(events[0]!.event).toBeUndefined();
    expect(comments).toHaveLength(0);
  });

  it('[Sse][CrlfFrame] parses CRLF-terminated frames (\r\n\r\n)', () => {
    const { events, parser } = makeParser();
    parser.push('data: hello\r\n\r\n');
    expect(events).toEqual([{ data: 'hello' }]);
  });

  it('[Sse][SplitChunks] reassembles one frame fed in arbitrary byte-boundary chunks', () => {
    const { events, parser } = makeParser();
    parser.push('data: {"devi');
    parser.push('ce":"LIGHT","act');
    parser.push('ion":"ON"}\n');
    expect(events).toHaveLength(0);
    parser.push('\n');
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.data)).toEqual({ device: 'LIGHT', action: 'ON' });
  });

  it('[Sse][MultiLine] joins multiple data: lines with \n (SSE spec multi-line payload)', () => {
    const { events, parser } = makeParser();
    parser.push('data: line1\ndata: line2\ndata:line3\n\n');
    expect(events).toEqual([{ data: 'line1\nline2\nline3' }]);
  });

  it('[Sse][Comment] surfaces `:` comment lines as heartbeats without dispatching an event', () => {
    const { events, comments, parser } = makeParser();
    parser.push(': keepalive\n\n');
    expect(events).toHaveLength(0);
    expect(comments).toEqual(['keepalive']);
  });

  it('[Sse][MixedFrame] in a frame with comments AND data, comments fire first and data still dispatches', () => {
    const { events, comments, parser } = makeParser();
    parser.push(': ping\ndata: payload\n\n');
    expect(comments).toEqual(['ping']);
    expect(events).toEqual([{ data: 'payload' }]);
  });

  it('[Sse][EventField] captures the event: field alongside the data payload', () => {
    const { events, parser } = makeParser();
    parser.push('event: log\ndata: {"a":1}\n\n');
    expect(events).toEqual([{ data: '{"a":1}', event: 'log' }]);
  });

  it('[Sse][CrlfSplit] keeps a trailing \r pending so CRLF split across chunks never corrupts data', () => {
    const { events, parser } = makeParser();
    // One CRLF frame split mid-terminator: 'data: hello\r\n\r\n'
    parser.push('data: hello\r');
    expect(events).toHaveLength(0);
    parser.push('\n\r\n');
    expect(events).toEqual([{ data: 'hello' }]);

    // A CRLF frame with two data lines split at the first \r\n
    const { events: events2, parser: parser2 } = makeParser();
    parser2.push('data: abc\r\ndata: def\r');
    expect(events2).toHaveLength(0);
    parser2.push('\n\r\n');
    expect(events2).toEqual([{ data: 'abc\ndef' }]);
  });

  it('[Sse][EmptyData] a frame with only an empty data: value is not dispatched (SSE spec)', () => {
    const { events, parser } = makeParser();
    parser.push('data:\n\n');
    expect(events).toHaveLength(0);
  });

  it('[Sse][UnknownFields] ignores unknown fields without breaking the frame', () => {
    const { events, parser } = makeParser();
    parser.push('retry: 5000\nx-custom: whatever\ndata: v\n\n');
    expect(events).toEqual([{ data: 'v' }]);
  });

  it('[Sse][BufferCap] drops the pending buffer when it exceeds maxBufferLength and keeps parsing afterwards', () => {
    const { events, parser } = makeParser({ maxBufferLength: 16 });
    // 46 chars of unterminated data → exceeds the 16-char cap → dropped
    parser.push('data: ' + 'x'.repeat(40));
    expect(parser.bufferedLength).toBe(0);
    expect(events).toHaveLength(0);
    // The parser recovers: the next well-formed frame still dispatches
    parser.push('data: recovered\n\n');
    expect(events).toEqual([{ data: 'recovered' }]);
  });

  it('[Sse][MultipleFrames] a single chunk containing several frames dispatches them in order', () => {
    const { events, comments, parser } = makeParser();
    parser.push('data: one\n\ndata: two\n\n: keepalive\n\ndata: three\n\n');
    expect(events.map((e) => e.data)).toEqual(['one', 'two', 'three']);
    expect(comments).toEqual(['keepalive']);
  });

  it('[Sse][Reset] clears the pending frame and comment collectors', () => {
    const { events, parser } = makeParser();
    parser.push('data: half-frame');
    parser.reset();
    parser.push('\ndata: complete\n\n');
    expect(events).toEqual([{ data: 'complete' }]);
  });

  it('[Sse][BufferedLength] reports how many unconsumed characters are buffered', () => {
    const { parser } = makeParser();
    expect(parser.bufferedLength).toBe(0);
    parser.push('data: pending');
    expect(parser.bufferedLength).toBe(13);
  });

  it('[Sse][MultiLineCap] drops pathological frames with unbounded newline-terminated data lines (H-3)', () => {
    const { events, parser } = makeParser({ maxBufferLength: 24 });
    parser.push('data: 1234567890\ndata: 1234567890\ndata: 1234567890\n\n');
    expect(events).toHaveLength(0);
    parser.push('data: ok\n\n');
    expect(events).toEqual([{ data: 'ok' }]);
  });
});
