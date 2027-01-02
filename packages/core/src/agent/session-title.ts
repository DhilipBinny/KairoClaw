/**
 * A session's display title: the title saved in its metadata, otherwise the
 * start of its first user message on one line, with "..." when cut short.
 */
export function sessionTitle(metadataJson: string | null | undefined, firstMessage: string | undefined, maxChars: number): string {
  const saved = savedTitle(metadataJson);
  if (saved) return saved;
  if (!firstMessage) return '';
  const text = firstMessage.slice(0, maxChars).replace(/\n/g, ' ');
  return firstMessage.length > maxChars ? `${text}...` : text;
}

function savedTitle(metadataJson: string | null | undefined): string {
  if (!metadataJson) return '';
  try {
    const title = (JSON.parse(metadataJson) as { title?: unknown }).title;
    return typeof title === 'string' ? title : '';
  } catch {
    return '';
  }
}
