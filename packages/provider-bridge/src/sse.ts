/**
 * Minimal server-sent events reader: yields the `data` of each event.
 * Follows the SSE rules that matter for JSON streams: an event ends at a blank
 * line, multiple `data:` lines join with newlines, one optional space after the
 * colon is dropped, and CR/LF/CRLF line endings are all accepted.
 */
const DATA_FIELD = 'data';

export async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];

  function* takeLine(line: string): Generator<string> {
    if (line === '') {
      if (data.length) yield data.join('\n');
      data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    if (field !== DATA_FIELD) return;
    const value = colon < 0 ? '' : line.slice(colon + 1);
    data.push(value.startsWith(' ') ? value.slice(1) : value);
  }

  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    // A trailing '\r' may be the first half of '\r\n'; keep it for the next chunk.
    const heldCr = buffer.endsWith('\r') ? '\r' : '';
    const lines = (heldCr ? buffer.slice(0, -1) : buffer).split(/\r\n|\r|\n/);
    buffer = (lines.pop() ?? '') + heldCr;
    for (const line of lines) yield* takeLine(line);
  }
  buffer += decoder.decode();
  for (const line of buffer.split(/\r\n|\r|\n/)) yield* takeLine(line);
  yield* takeLine('');
}
