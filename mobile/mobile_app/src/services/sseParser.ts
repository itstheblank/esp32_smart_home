/**
 * SseFrameParser — pure incremental parser for the server's SSE wire format.
 *
 * Server contract (server/controllers/api_controller.py `GET /api/stream`):
 *   - every log entry  → `data: {json}\n\n` (LF line endings, flush per frame)
 *   - keep-alive       → `: keepalive\n\n` (comment frame, every 15s of silence)
 *
 * Follows the WHATWG `text/event-stream` dispatch rules for the fields the
 * server actually emits (`data`, `event`, comments) and is deliberately a pure
 * text sink: no timers, no I/O. Chunks may split frames at ANY byte boundary
 * and both LF (`\n\n`) and CRLF (`\r\n\r\n`) frame terminators are accepted.
 * A max-buffer cap drops a pathological unterminated frame instead of growing
 * memory without bound.
 */

/** One dispatched SSE event (only frames containing at least one `data:` line). */
export interface SseEvent {
  /** All `data:` lines joined with `\n` (the trailing newline is stripped). */
  data: string;
  /** Value of the `event:` field when the frame carried one. */
  event?: string;
}

export interface SseParserOptions {
  /** Called once per complete data frame (in stream order). */
  onEvent?: (event: SseEvent) => void;
  /** Called for every `:` comment line (e.g. keep-alive heartbeats). */
  onComment?: (comment: string) => void;
  /**
   * Safety cap for the pending (unterminated) buffer in characters. When the
   * buffer exceeds it, the partial frame is dropped and parsing continues
   * with the next well-formed frame. Default: 1 MiB of characters.
   */
  maxBufferLength?: number;
}

const DEFAULT_MAX_BUFFER_LENGTH = 1_048_576;

export class SseFrameParser {
  private readonly onEvent?: (event: SseEvent) => void;
  private readonly onComment?: (comment: string) => void;
  private readonly maxBufferLength: number;

  private buffer = '';
  private dataLines: string[] = [];
  private dataCharCount = 0;
  private eventName: string | undefined = undefined;
  private droppingOversizedFrame = false;

  constructor(options: SseParserOptions = {}) {
    this.onEvent = options.onEvent;
    this.onComment = options.onComment;
    this.maxBufferLength =
      typeof options.maxBufferLength === 'number' && options.maxBufferLength > 0
        ? Math.floor(options.maxBufferLength)
        : DEFAULT_MAX_BUFFER_LENGTH;
  }

  /** Number of characters buffered for the currently incomplete frame. */
  get bufferedLength(): number {
    return this.buffer.length + this.dataCharCount;
  }

  /** Feeds one arbitrary chunk of stream text into the parser. */
  push(chunk: string): void {
    if (typeof chunk !== 'string' || chunk.length === 0) return;
    if (this.buffer.length + chunk.length > this.maxBufferLength && !chunk.includes('\n')) {
      this.reset();
      return;
    }
    this.buffer += chunk;
    this.consume();
  }

  /** Clears the pending frame (e.g. after an aborted connection). */
  reset(): void {
    this.buffer = '';
    this.dataLines = [];
    this.dataCharCount = 0;
    this.eventName = undefined;
    this.droppingOversizedFrame = false;
  }

  private consume(): void {
    let cursor = 0;
    const len = this.buffer.length;
    while (cursor < len) {
      const nlIndex = this.buffer.indexOf('\n', cursor);
      if (nlIndex === -1) break;
      let line = this.buffer.slice(cursor, nlIndex);
      cursor = nlIndex + 1;
      // CRLF: a single trailing \r belongs to this line's terminator.
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.handleLine(line);
    }

    if (cursor > 0) {
      this.buffer = cursor >= len ? '' : this.buffer.slice(cursor);
    }

    // Cap: an unterminated line/frame larger than maxBufferLength is dropped
    // so a garbled or malicious stream can never grow memory without bound.
    if (this.buffer.length + this.dataCharCount > this.maxBufferLength) {
      this.reset();
      this.droppingOversizedFrame = true;
    }
  }

  private handleLine(line: string): void {
    // Empty line → end of frame: dispatch when the frame carried data.
    if (line.length === 0) {
      if (this.droppingOversizedFrame) {
        this.droppingOversizedFrame = false;
        this.dataLines = [];
        this.dataCharCount = 0;
        this.eventName = undefined;
        return;
      }
      this.dispatchFrame();
      return;
    }

    if (this.droppingOversizedFrame) return;

    // Comment line (heartbeat): surface immediately, never part of the data.
    if (line.startsWith(':')) {
      const comment = line.slice(1);
      this.onComment?.(comment.startsWith(' ') ? comment.slice(1) : comment);
      return;
    }

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'data':
        // Enforce cumulative size cap across multi-line `data:` frames (H-3).
        if (this.dataCharCount + value.length + 1 > this.maxBufferLength) {
          this.dataLines = [];
          this.dataCharCount = 0;
          this.eventName = undefined;
          this.droppingOversizedFrame = true;
          return;
        }
        this.dataLines.push(value);
        this.dataCharCount += value.length + 1;
        break;
      case 'event':
        if (value.length <= 128) {
          this.eventName = value;
        }
        break;
      default:
        // `id:`, `retry:` and unknown fields are ignored (server never uses them).
        break;
    }
  }

  private dispatchFrame(): void {
    if (this.dataLines.length === 0) {
      this.eventName = undefined;
      this.dataCharCount = 0;
      return;
    }
    const data = this.dataLines.join('\n');
    this.dataLines = [];
    this.dataCharCount = 0;
    // SSE spec: a frame whose data buffer is empty is silently discarded.
    if (data.length === 0) {
      this.eventName = undefined;
      return;
    }
    const event: SseEvent = { data };
    if (this.eventName !== undefined) {
      event.event = this.eventName;
    }
    this.eventName = undefined;
    this.onEvent?.(event);
  }
}
