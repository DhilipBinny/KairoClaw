/**
 * WhatsApp reply context: what the user was replying to.
 *
 * A WhatsApp reply carries the quoted message embedded in the current
 * message's contextInfo, together with the quoted sender's JID. Only that one
 * embedded level is read; linked replies are never followed and no history is
 * fetched. The quoted sender counts as the assistant only when the JID
 * reliably matches the connected account. Screening is shared with other
 * channels in ./reply-context.ts.
 */
import type { Transform } from 'node:stream';
import {
  downloadContentFromMessage,
  getContentType,
  jidDecode,
  jidNormalizedUser,
  type DownloadableMessage,
  type proto,
} from 'baileys';
import type { InboundReplyContext } from '@agw/types';
import { REPLY_IMAGE_DOWNLOAD_TIMEOUT_MS, WHATSAPP_JID_USER_PATTERN } from '../constants.js';
import { ASSISTANT_SENDER, UNKNOWN_SENDER, safeSenderName } from '../agent/reply-context.js';
import { buildQuoteContext } from './reply-context.js';

/** Message types whose contextInfo can carry a quoted message. */
const QUOTING_TYPES: ReadonlySet<string> = new Set([
  'extendedTextMessage', 'imageMessage', 'documentMessage', 'videoMessage', 'audioMessage', 'stickerMessage',
]);

/** Fixed stand-ins for quoted content that has no text of its own. */
const QUOTED_AUDIO_LABEL = '[voice or audio message]';
const QUOTED_STICKER_LABEL = '[sticker]';

const PHONE_SERVER = 's.whatsapp.net';
const LID_SERVER = 'lid';

/** Baileys media type used to decrypt a quoted image. */
type QuotedMediaKind = 'image' | 'document';

/** An image inside the quoted message, as far as it can be fetched. */
export interface QuotedMedia {
  kind: QuotedMediaKind;
  descriptor: DownloadableMessage;
  /** Size the sender declared, when present and readable. */
  declaredBytes?: number;
}

/** The parts of a quoted message the agent can use, before any download. */
export interface WhatsAppQuote {
  /** Quoted sender's JID, when WhatsApp supplied it. */
  participant?: string;
  text: string;
  media?: QuotedMedia;
}

/** Who the connected account and the current sender are. */
export interface WhatsAppIdentity {
  /** Connected account's phone number, digits only. */
  ownPhone: string | null;
  /** Connected account's LID user parts, digits only. */
  ownLids: ReadonlySet<string>;
  /** JID of whoever sent the current message. */
  currentSenderJid: string;
  /** Display name of whoever sent the current message. */
  currentSenderName: string;
  /** Map a LID user part to its known phone number, or null when no mapping exists. */
  resolveLid(user: string): Promise<string | null>;
}

/** Opens a decrypted media stream; Baileys' downloadContentFromMessage by default. */
export type MediaStreamOpener = (
  media: DownloadableMessage,
  kind: QuotedMediaKind,
  opts: { options: { signal: AbortSignal } },
) => Promise<Transform>;

export interface QuotedMediaOptions {
  timeoutMs?: number;
  open?: MediaStreamOpener;
}

/** Wrappers whose content may be seen only once; their content is never passed on. */
const VIEW_ONCE_WRAPPERS: ReadonlySet<string> = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']);
/**
 * Every wrapper Baileys 7.0.2's normalizeMessageContent unwraps, in its order.
 * Kept in step with it so no wrapper can hide a view-once message.
 */
const MESSAGE_WRAPPERS = [
  'ephemeralMessage', 'viewOnceMessage', 'documentWithCaptionMessage', 'viewOnceMessageV2',
  'viewOnceMessageV2Extension', 'editedMessage', 'associatedChildMessage', 'groupStatusMessage', 'groupStatusMessageV2',
] as const;
/** Deepest wrapper nesting unwrapped, as in Baileys' normalizeMessageContent. */
const MAX_WRAPPER_DEPTH = 5;

/** A message with its wrappers removed. */
export interface UnwrappedMessage {
  /** The innermost content, or undefined when there is none or nesting is too deep. */
  content?: proto.IMessage;
  /** Content type of the innermost message. */
  type?: keyof proto.IMessage;
  /** Whether view-once protection applies anywhere on the way in. */
  viewOnce: boolean;
}

/**
 * Remove disappearing, view-once, edit, caption and status wrappers in one
 * bounded pass, noting whether any of them (or the content itself) is
 * view-once. Callers must check viewOnce before reading the content.
 */
export function unwrapMessage(message: proto.IMessage | null | undefined): UnwrappedMessage {
  let current = message ?? undefined;
  let viewOnce = false;
  for (let depth = 0; current; depth++) {
    const level: proto.IMessage = current;
    const wrapper = MESSAGE_WRAPPERS.find(w => level[w]);
    if (!wrapper) {
      const type = getContentType(level);
      const body = type ? (level[type] as { viewOnce?: boolean | null } | null | undefined) : undefined;
      return { content: level, type, viewOnce: viewOnce || !!(body && typeof body === 'object' && body.viewOnce) };
    }
    if (depth >= MAX_WRAPPER_DEPTH) break;
    if (VIEW_ONCE_WRAPPERS.has(wrapper)) viewOnce = true;
    current = level[wrapper]?.message ?? undefined;
  }
  return { viewOnce };
}

/**
 * The contextInfo of a message that quotes another one, or null. A mention,
 * forward marker or participant alone is not a quote: the embedded quoted
 * message must be present.
 */
export function quotedContextOf(message: proto.IMessage | null | undefined): proto.IContextInfo | null {
  const { content, type } = unwrapMessage(message);
  if (!content || !type || !QUOTING_TYPES.has(type)) return null;
  const info = (content[type] as { contextInfo?: proto.IContextInfo | null } | null | undefined)?.contextInfo;
  return info?.quotedMessage ? info : null;
}

/** A Long, number or nothing as a non-negative byte count, or undefined. */
function byteCount(value: number | { toNumber(): number } | null | undefined): number | undefined {
  const n = typeof value === 'number' ? value : value?.toNumber?.();
  return n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function mediaOf(body: proto.Message.IImageMessage | proto.Message.IDocumentMessage | null | undefined, kind: QuotedMediaKind): QuotedMedia | undefined {
  if (!body?.mediaKey?.length || !(body.directPath || body.url)) return undefined;
  const declaredBytes = byteCount(body.fileLength);
  return {
    kind,
    descriptor: { mediaKey: body.mediaKey, directPath: body.directPath, url: body.url },
    ...(declaredBytes !== undefined ? { declaredBytes } : {}),
  };
}

function contentOf(content: proto.IMessage, type: keyof proto.IMessage): Pick<WhatsAppQuote, 'text' | 'media'> {
  switch (type) {
    case 'conversation': return { text: content.conversation || '' };
    case 'extendedTextMessage': return { text: content.extendedTextMessage?.text || '' };
    case 'imageMessage': return { text: content.imageMessage?.caption || '', media: mediaOf(content.imageMessage, 'image') };
    case 'documentMessage': {
      const doc = content.documentMessage;
      return { text: doc?.caption || '', media: doc?.mimetype?.startsWith('image/') ? mediaOf(doc, 'document') : undefined };
    }
    case 'videoMessage': return { text: content.videoMessage?.caption || '' };
    case 'audioMessage': return { text: QUOTED_AUDIO_LABEL };
    case 'stickerMessage': return { text: QUOTED_STICKER_LABEL };
    default: return { text: '' };
  }
}

/**
 * Read the quoted message's text and image. View-once media is left out
 * entirely, caption included. Other content without text of its own gives a
 * fixed label or nothing, never filenames, contacts, locations or URLs.
 */
export function extractWhatsAppQuote(info: proto.IContextInfo): WhatsAppQuote {
  const participant = info.participant || undefined;
  const { content, type, viewOnce } = unwrapMessage(info.quotedMessage);
  if (viewOnce || !content || !type) return { participant, text: '' };
  const { text, media } = contentOf(content, type);
  return { participant, text, ...(media ? { media } : {}) };
}

/** Server and digits-only user part of a JID, or null for anything else. */
function decodeUser(jid: string | undefined): { user: string; server: string } | null {
  const decoded = jidDecode(jidNormalizedUser(jid));
  if (!decoded?.user || !WHATSAPP_JID_USER_PATTERN.test(decoded.user)) return null;
  return { user: decoded.user, server: decoded.server };
}

async function isOwnAccount(user: string, server: string, identity: WhatsAppIdentity): Promise<boolean> {
  if (server === PHONE_SERVER) return !!identity.ownPhone && user === identity.ownPhone;
  if (server !== LID_SERVER) return false;
  if (identity.ownLids.has(user)) return true;
  if (!identity.ownPhone) return false;
  // Only a real mapping counts: an unknown LID's digits may coincide with the phone number.
  const phone = await identity.resolveLid(user);
  return phone !== null && phone === identity.ownPhone;
}

/**
 * The LID → phone pair a synced contact establishes, or null. The phone side
 * must be a phone-format JID (the explicit phone number, else the id); a LID
 * is never mapped to itself or to another LID.
 */
export function lidMappingOf(contact: { id?: string | null; lid?: string | null; phoneNumber?: string | null }): { lid: string; phone: string } | null {
  const lid = decodeUser(contact.lid ?? undefined);
  const phoneJid = [contact.phoneNumber, contact.id].find(j => decodeUser(j ?? undefined)?.server === PHONE_SERVER);
  const phone = decodeUser(phoneJid ?? undefined);
  if (lid?.server !== LID_SERVER || !phone) return null;
  return { lid: lid.user, phone: phone.user };
}

/** Whether a JID reliably identifies the connected account. A missing or malformed JID never does. */
export async function isAssistantJid(jid: string | null | undefined, identity: WhatsAppIdentity): Promise<boolean> {
  const decoded = decodeUser(jid ?? undefined);
  return !!decoded && isOwnAccount(decoded.user, decoded.server, identity);
}

/**
 * Who sent the quoted message. The assistant only on a reliable JID match;
 * the current sender's own name when they quote themselves; otherwise the
 * neutral unknown-sender label. A missing JID never counts as the assistant.
 */
export async function quotedSender(participant: string | undefined, identity: WhatsAppIdentity): Promise<{ senderName: string; fromAssistant: boolean }> {
  const quoted = decodeUser(participant);
  if (!quoted) return { senderName: UNKNOWN_SENDER, fromAssistant: false };
  if (await isOwnAccount(quoted.user, quoted.server, identity)) return { senderName: ASSISTANT_SENDER, fromAssistant: true };
  const current = decodeUser(identity.currentSenderJid);
  const isCurrentSender = current?.user === quoted.user && current.server === quoted.server;
  return { senderName: isCurrentSender ? safeSenderName(identity.currentSenderName) : UNKNOWN_SENDER, fromAssistant: false };
}

/** Read a stream to the end as base64, or null once it passes maxBytes. */
async function readBounded(stream: Transform, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('base64');
}

/**
 * Download a quoted image within maxBytes and a time limit, as base64. Reads
 * incrementally so an oversized file is dropped as soon as it passes the
 * limit. Baileys checks the media host and, at the end of the stream, the
 * media MAC; any failure gives null.
 */
export async function downloadQuotedMedia(media: QuotedMedia, maxBytes: number, options: QuotedMediaOptions = {}): Promise<string | null> {
  if (media.declaredBytes !== undefined && media.declaredBytes > maxBytes) return null;
  const open = options.open ?? downloadContentFromMessage;
  const controller = new AbortController();
  let stream: Transform | undefined;
  const timer = setTimeout(() => {
    controller.abort();
    stream?.destroy();
  }, options.timeoutMs ?? REPLY_IMAGE_DOWNLOAD_TIMEOUT_MS);
  try {
    stream = await open(media.descriptor, media.kind, { options: { signal: controller.signal } });
    if (controller.signal.aborted) {
      stream.destroy();
      return null;
    }
    return await readBounded(stream, maxBytes);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The reply context for a quoting message's contextInfo. */
export async function buildWhatsAppReplyContext(
  info: proto.IContextInfo,
  identity: WhatsAppIdentity,
  options: QuotedMediaOptions = {},
): Promise<InboundReplyContext> {
  const quote = extractWhatsAppQuote(info);
  const sender = await quotedSender(quote.participant, identity);
  const media = quote.media;
  return buildQuoteContext({
    ...sender,
    text: quote.text,
    ...(media ? { fetchImage: (maxBytes: number) => downloadQuotedMedia(media, maxBytes, options) } : {}),
  });
}
