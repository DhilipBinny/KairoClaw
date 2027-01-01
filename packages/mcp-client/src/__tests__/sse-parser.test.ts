import { describe, it, expect } from 'vitest';
import { SseParser } from '../sse-parser.js';

describe('SseParser', () => {
  it('parses a complete event', () => {
    const parser = new SseParser();

    expect(parser.push('event: endpoint\ndata: /messages?s=1\n\n')).toEqual([{ event: 'endpoint', data: '/messages?s=1' }]);
  });

  it('keeps an event that is split across chunks', () => {
    const parser = new SseParser();

    const first = parser.push('event: endp');
    const second = parser.push('oint\ndata: /messages\n\n');

    expect([first, second]).toEqual([[], [{ event: 'endpoint', data: '/messages' }]]);
  });

  it('accepts CRLF line endings, including a CRLF split between chunks', () => {
    const parser = new SseParser();

    const first = parser.push('event: endpoint\r\ndata: /m\r');
    const second = parser.push('\n\r\n');

    expect([...first, ...second]).toEqual([{ event: 'endpoint', data: '/m' }]);
  });

  it('defaults the event type to message and joins multi-line data', () => {
    const parser = new SseParser();

    expect(parser.push('data: {"a":\ndata: 1}\n\n')).toEqual([{ event: 'message', data: '{"a":\n1}' }]);
  });

  it('ignores comments and events without data', () => {
    const parser = new SseParser();

    expect(parser.push(': keep-alive\n\nevent: ping\n\n')).toEqual([]);
  });

  it('resets the event type after each event', () => {
    const parser = new SseParser();

    const events = parser.push('event: endpoint\ndata: /m\n\ndata: {}\n\n');

    expect(events.map(e => e.event)).toEqual(['endpoint', 'message']);
  });

  it('completes a CR-only event without waiting for more data', () => {
    const parser = new SseParser();

    expect(parser.push('event: endpoint\rdata: /m\r\r')).toEqual([{ event: 'endpoint', data: '/m' }]);
  });

  it('does not count the LF of a split CRLF as an extra blank line', () => {
    const parser = new SseParser();

    const events = [...parser.push('data: a\r'), ...parser.push('\ndata: b\n\n')];

    expect(events).toEqual([{ event: 'message', data: 'a\nb' }]);
  });
});
