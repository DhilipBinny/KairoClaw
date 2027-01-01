/**
 * Channel-neutral handling of a quoted message before it reaches the agent.
 *
 * Each channel extracts what the user replied to in its own way; this module
 * applies the rules they share. The quoted text may have been written by
 * someone else, so it is sanitised, length-limited and screened for prompt
 * injection like any inbound text, and a quoted image is attached only when
 * its content really is a supported image.
 */
import type { InboundReplyContext } from '@agw/types';
import { sanitizeInput, detectPromptInjection } from '@agw/security';
import { REPLY_IMAGE_MAX_BYTES, REPLY_QUOTE_MAX_CHARS } from '../constants.js';
import { sniffBase64Mime } from '../media/store.js';

/** Fetch the quoted image as base64, refusing anything over maxBytes. Null on failure. */
export type QuotedImageFetcher = (maxBytes: number) => Promise<string | null>;

/** What a channel extracted from a quoted message, before screening. */
export interface QuoteSource {
  /** Already made safe with safeSenderName(), or a fixed label. */
  senderName: string;
  fromAssistant: boolean;
  text: string;
  /** Present only when the quoted message has an image worth fetching. */
  fetchImage?: QuotedImageFetcher;
}

/**
 * Turn a quote into the context given to the agent: sanitised and
 * length-limited text, injection screening, and the quoted image when it can
 * be fetched within the size limit. A failed or skipped download keeps the text.
 */
export async function buildQuoteContext(source: QuoteSource): Promise<InboundReplyContext> {
  const context: InboundReplyContext = { senderName: source.senderName, fromAssistant: source.fromAssistant };
  const text = sanitizeInput(source.text, REPLY_QUOTE_MAX_CHARS).trim();
  if (text) {
    const injection = detectPromptInjection(text);
    if (injection.suspicious) context.injectionPatterns = injection.patterns;
    // Text that would be rejected outright if the user sent it is not passed on as a quote.
    if (injection.maxSeverity !== 'block') context.text = text;
  }
  if (source.fetchImage) {
    const data = await source.fetchImage(REPLY_IMAGE_MAX_BYTES);
    // Attach only content that really is a supported image, whatever type the channel reports.
    const sniffed = data ? sniffBase64Mime(data) : null;
    if (data && sniffed) context.images = [{ data, mimeType: sniffed.mime }];
  }
  return context;
}
