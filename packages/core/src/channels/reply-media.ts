/**
 * Delivery of an agent reply on a messaging channel (Telegram, WhatsApp),
 * shared by live replies and scheduled (cron) delivery.
 *
 * Attachments come only from the structured media a tool returned, and each
 * file is read through readReplyAttachment, which refuses anything outside the
 * conversation's scope media folder or the server's media store. Markdown
 * references in the text never select a file; local ones are removed from the
 * text so no server path reaches the chat.
 */

import type { MediaAttachment } from '@agw/types';
import { stripLocalMediaRefs } from '../media/detector.js';
import { REPLY_CAPTION_MAX_CHARS, REPLY_MEDIA_UNDELIVERED_TEXT, REPLY_TEXT_CHUNK_MAX_CHARS } from '../constants.js';
import { splitMessage } from './utils.js';

export interface PreparedReply {
  /** The reply text, empty when the agent produced none. */
  text: string;
  /** The reply text with local media references removed (what is shown). */
  cleanText: string;
  /** Attachments to send, in order. */
  items: MediaAttachment[];
}

/** What a channel supplies to deliver a reply. */
export interface ReplyTransport {
  /** Convert markdown to the channel's text format. */
  format(markdown: string): string;
  /** The attachment's bytes when it may be delivered, else null. */
  read(item: MediaAttachment): Promise<Buffer | null>;
  /** Send one attachment; resolve true when the caption was shown with it. */
  sendMedia(item: MediaAttachment, data: Buffer, caption: string | undefined): Promise<boolean>;
  /** Send one text chunk; `followUp` marks text continuing a delivered attachment. */
  sendText(chunk: string, followUp: boolean): Promise<void>;
  /** Display-only decoration of the text reply (e.g. the model indicator), in markdown. */
  decorate?(markdown: string): string;
  /** Report an attachment that was refused or failed to send. */
  onMediaError(item: MediaAttachment, err: unknown): void;
}

export function prepareReplyMedia(text: string | null | undefined, media: MediaAttachment[] | undefined): PreparedReply {
  const body = text ?? '';
  return { text: body, cleanText: stripLocalMediaRefs(body), items: media ?? [] };
}

/** A reply is worth delivering when it has attachments or nonblank text. */
export function hasReplyContent(reply: PreparedReply): boolean {
  return reply.items.length > 0 || reply.text.trim().length > 0;
}

/** Split text into channel-sized chunks, dropping any that are blank. */
export function replyChunks(text: string, maxLen: number): string[] {
  return splitMessage(text, maxLen).filter((chunk) => chunk.trim().length > 0);
}

/**
 * Send the attachments in order. The caption goes with each attempt until an
 * attachment actually shows it. Once anything is delivered, the text the
 * caption did not carry follows as messages. Returns whether anything was
 * delivered.
 */
async function deliverAttachments(reply: PreparedReply, t: ReplyTransport): Promise<boolean> {
  const formatted = t.format(reply.cleanText);
  const caption = formatted.slice(0, REPLY_CAPTION_MAX_CHARS) || undefined;
  let delivered = false;
  let captionShown = false;
  for (const item of reply.items) {
    const data = await t.read(item);
    if (!data) {
      t.onMediaError(item, new Error('Attachment is not in this conversation\'s media'));
      continue;
    }
    try {
      const shown = await t.sendMedia(item, data, captionShown ? undefined : caption);
      delivered = true;
      captionShown = captionShown || (shown && caption !== undefined);
    } catch (e: unknown) {
      t.onMediaError(item, e);
    }
  }
  if (!delivered) return false;
  const rest = captionShown ? formatted.slice(REPLY_CAPTION_MAX_CHARS) : formatted;
  for (const chunk of replyChunks(rest, REPLY_TEXT_CHUNK_MAX_CHARS)) await t.sendText(chunk, true);
  return true;
}

/**
 * Deliver a reply: attachments first, otherwise the cleaned text. When
 * nothing deliverable remains (attachments refused or failed and no prose
 * left), a short notice is sent instead of a bare reference.
 */
export async function sendPreparedReply(reply: PreparedReply, t: ReplyTransport): Promise<void> {
  if (!hasReplyContent(reply)) return;
  if (reply.items.length > 0 && await deliverAttachments(reply, t)) return;
  if (!reply.cleanText.trim()) {
    await t.sendText(REPLY_MEDIA_UNDELIVERED_TEXT, false);
    return;
  }
  const text = t.format(t.decorate ? t.decorate(reply.cleanText) : reply.cleanText);
  for (const chunk of replyChunks(text, REPLY_TEXT_CHUNK_MAX_CHARS)) await t.sendText(chunk, false);
}
