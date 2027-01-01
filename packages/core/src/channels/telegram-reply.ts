/**
 * Telegram reply context: what the user was replying to.
 *
 * When a Telegram message replies to an earlier one, the earlier message's
 * text (or the part the user quoted) and any photo are passed to the agent as
 * clearly marked reference material. The quoted text may have been written by
 * someone else, so it is sanitised, length-limited and screened for prompt
 * injection like any inbound text.
 */
import type { Message } from 'grammy/types';
import type { InboundReplyContext } from '@agw/types';
import { sanitizeInput, detectPromptInjection } from '@agw/security';
import { REPLY_IMAGE_MAX_BYTES, REPLY_QUOTE_MAX_CHARS } from '../constants.js';
import { safeSenderName } from '../agent/reply-context.js';
import { sniffBase64Mime } from '../media/store.js';

/** Where the quoted message's image can be fetched from. */
export interface ReplyImageSource {
  fileId: string;
  mimeType: string;
  /** Size Telegram reports, when known. */
  fileSize?: number;
}

/** The parts of a Telegram reply the agent can use, before any download. */
export interface ReplySource {
  senderName: string;
  fromAssistant: boolean;
  text: string;
  image?: ReplyImageSource;
}

/** Fetch an image as base64, refusing anything over maxBytes. Null on failure. */
export type ReplyImageDownloader = (fileId: string, maxBytes: number) => Promise<string | null>;

const PHOTO_MIME = 'image/jpeg';

function senderNameOf(reply: NonNullable<Message['reply_to_message']>, botId: number | undefined): { name: string; fromAssistant: boolean } {
  if (botId !== undefined && reply.from?.id === botId) return { name: 'the assistant', fromAssistant: true };
  const person = [reply.from?.first_name, reply.from?.last_name].filter(Boolean).join(' ');
  return { name: safeSenderName(person || reply.sender_chat?.title || ''), fromAssistant: false };
}

function imageOf(reply: NonNullable<Message['reply_to_message']>): ReplyImageSource | undefined {
  const photo = reply.photo?.at(-1);
  if (photo) return { fileId: photo.file_id, mimeType: PHOTO_MIME, fileSize: photo.file_size };
  const doc = reply.document;
  if (doc?.mime_type?.startsWith('image/')) return { fileId: doc.file_id, mimeType: doc.mime_type, fileSize: doc.file_size };
  return undefined;
}

/**
 * Whether a group message is addressed to the bot: it mentions the bot by
 * username, or it (or, for an album, any of its items) replies to the bot.
 */
export function isAddressedToBot(message: Message, replyMessage: Message | undefined, bot: { id: number; username?: string }): boolean {
  const text = message.text || message.caption || '';
  if (bot.username && text.includes(`@${bot.username}`)) return true;
  return (replyMessage ?? message).reply_to_message?.from?.id === bot.id;
}

/**
 * What a message replies to, or null when it is not a reply. A partial quote
 * the user selected takes precedence over the whole quoted message.
 */
export function extractReplySource(message: Message, botId: number | undefined): ReplySource | null {
  const reply = message.reply_to_message;
  if (!reply) return null;
  const { name, fromAssistant } = senderNameOf(reply, botId);
  const text = message.quote?.text || reply.text || reply.caption || '';
  return { senderName: name, fromAssistant, text, image: imageOf(reply) };
}

/**
 * Turn a reply source into the context given to the agent: sanitised and
 * length-limited text, injection screening, and the quoted image when it can
 * be fetched within the size limit. A failed or skipped download keeps the text.
 */
export async function buildReplyContext(source: ReplySource, download: ReplyImageDownloader): Promise<InboundReplyContext> {
  const context: InboundReplyContext = { senderName: source.senderName, fromAssistant: source.fromAssistant };
  const text = sanitizeInput(source.text, REPLY_QUOTE_MAX_CHARS).trim();
  if (text) {
    const injection = detectPromptInjection(text);
    if (injection.suspicious) context.injectionPatterns = injection.patterns;
    // Text that would be rejected outright if the user sent it is not passed on as a quote.
    if (injection.maxSeverity !== 'block') context.text = text;
  }
  const image = source.image;
  if (image && (image.fileSize === undefined || image.fileSize <= REPLY_IMAGE_MAX_BYTES)) {
    const data = await download(image.fileId, REPLY_IMAGE_MAX_BYTES);
    // Attach only content that really is a supported image, whatever type Telegram reports.
    const sniffed = data ? sniffBase64Mime(data) : null;
    if (data && sniffed) context.images = [{ data, mimeType: sniffed.mime }];
  }
  return context;
}
