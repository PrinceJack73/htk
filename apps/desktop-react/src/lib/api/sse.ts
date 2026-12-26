/**
 * Incremental Server-Sent Events parser (WHATWG EventSource framing).
 *
 * Kept dependency-free and incremental so it can be fed arbitrary chunks from
 * the Electron main-process streaming transport.
 */

export interface SseEvent {
  /** Event type; defaults to `message`. */
  event: string;
  /** Joined data lines. */
  data: string;
  /** Last event id seen on the stream (empty when absent). */
  id: string;
  retry?: number;
}

export class SseParser {
  private buffer = '';
  private started = false;
  private eventName = '';
  private dataLines: string[] = [];
  private lastEventId = '';
  private retry: number | undefined;

  private dispatch(): SseEvent | null {
    if (this.dataLines.length === 0) {
      this.eventName = '';
      return null;
    }
    const event: SseEvent = {
      event: this.eventName || 'message',
      data: this.dataLines.join('\n'),
      id: this.lastEventId,
      ...(this.retry !== undefined ? { retry: this.retry } : {}),
    };
    this.eventName = '';
    this.dataLines = [];
    this.retry = undefined;
    return event;
  }

  private processLine(line: string, out: SseEvent[]): void {
    if (line === '') {
      const event = this.dispatch();
      if (event) out.push(event);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        this.eventName = value;
        break;
      case 'data':
        this.dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) this.lastEventId = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.retry = Number(value);
        break;
      default:
        break;
    }
  }

  /** Feed decoded text; returns every event completed by this chunk. */
  push(chunk: string): SseEvent[] {
    if (!chunk) return [];
    if (!this.started) {
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    this.buffer += chunk;
    const out: SseEvent[] = [];
    for (;;) {
      let end = -1;
      let skip = 1;
      for (let index = 0; index < this.buffer.length; index += 1) {
        const code = this.buffer.charCodeAt(index);
        if (code === 10) {
          end = index;
          skip = 1;
          break;
        }
        if (code === 13) {
          if (index === this.buffer.length - 1) {
            // Wait for a possible following LF in the next chunk.
            return out;
          }
          end = index;
          skip = this.buffer.charCodeAt(index + 1) === 10 ? 2 : 1;
          break;
        }
      }
      if (end < 0) break;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + skip);
      this.processLine(line, out);
    }
    return out;
  }

  /** Flush trailing buffered line/event at end of stream. */
  finish(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this.processLine(line, out);
    }
    const event = this.dispatch();
    if (event) out.push(event);
    return out;
  }
}

export function parseSseStream(text: string): SseEvent[] {
  const parser = new SseParser();
  return [...parser.push(text), ...parser.finish()];
}
