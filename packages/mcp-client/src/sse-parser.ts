/**
 * Incremental Server-Sent Events parser.
 *
 * Keeps its state across network chunks, so an event split between two reads
 * is not lost, and accepts LF, CRLF and CR line endings.
 */

export interface SseEvent {
  event: string;
  data: string;
}

const DEFAULT_EVENT = 'message';

export class SseParser {
  private buffer = '';
  private eventType = DEFAULT_EVENT;
  private dataLines: string[] = [];
  /** The last chunk ended in '\r': a '\n' starting the next one completes that CRLF, not a new line. */
  private skipLeadingLf = false;

  /** Feed decoded text; returns the events completed by this chunk. */
  push(chunk: string): SseEvent[] {
    if (chunk === '') return [];
    const rest = this.skipLeadingLf && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    const text = this.buffer + rest;
    // A trailing '\r' ends its line now (a CR-only stream must not wait for more data).
    this.skipLeadingLf = text.endsWith('\r');
    const lines = text.split(/\r\n|\r|\n/);
    this.buffer = lines.pop() ?? '';
    const events: SseEvent[] = [];
    for (const line of lines) {
      const event = this.line(line);
      if (event) events.push(event);
    }
    return events;
  }

  private line(line: string): SseEvent | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') this.eventType = value || DEFAULT_EVENT;
    else if (field === 'data') this.dataLines.push(value);
    return null;
  }

  private dispatch(): SseEvent | null {
    const event = this.dataLines.length > 0 ? { event: this.eventType, data: this.dataLines.join('\n') } : null;
    this.eventType = DEFAULT_EVENT;
    this.dataLines = [];
    return event;
  }
}
