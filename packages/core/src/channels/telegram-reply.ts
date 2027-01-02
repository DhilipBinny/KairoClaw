/**
 * Telegram reply context: what the user was replying to.
 *
 * When a Telegram message replies to an earlier one, the earlier message's
 * text (or the part the user quoted) and any photo are passed to the agent as
 * clearly marked reference material. Screening is shared with other channels
 * in ./reply-context.ts.
 */
import type { Message } from 'grammy/types';
import type { InboundReplyContext } from '@agw/types';
import { REPLY_IMAGE_MAX_BYTES } from '../constants.js';
import { ASSISTANT_SENDER, safeSenderName } from '../agent/reply-context.js';
import { buildQuoteContext } from './reply-context.js';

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
  if (botId !== undefined && reply.from?.id === botId) return { name: ASSISTANT_SENDER, fromAssistant: true };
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
  // Telegram usernames are case-insensitive.
  if (bot.username && text.toLowerCase().includes(`@${bot.username.toLowerCase()}`)) return true;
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
 * Turn a reply source into the context given to the agent. An image Telegram
 * reports as too large is skipped without downloading it.
 */
export async function buildReplyContext(source: ReplySource, download: ReplyImageDownloader): Promise<InboundReplyContext> {
  const image = source.image;
  const fetchable = image && (image.fileSize === undefined || image.fileSize <= REPLY_IMAGE_MAX_BYTES);
  return buildQuoteContext({
    senderName: source.senderName,
    fromAssistant: source.fromAssistant,
    text: source.text,
    ...(fetchable ? { fetchImage: (maxBytes: number) => download(image.fileId, maxBytes) } : {}),
  });
}
