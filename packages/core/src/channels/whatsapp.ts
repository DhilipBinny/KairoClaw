/**
 * WhatsApp channel — Baileys (WhiskeySockets) integration.
 *
 * Implements the Channel interface for WhatsApp using QR-code pairing.
 * Handles text, image, document, voice/PTT messages. Supports allowlist
 * filtering, group mention detection, and per-session request queuing.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  PENDING_SEEN_CAP, PENDING_PENDING_CAP, WHATSAPP_JID_USER_PATTERN, WHATSAPP_VERSION_FETCH_TIMEOUT_MS,
  MESSAGING_SHUTDOWN_DRAIN_MS,
  MESSAGING_TOO_MANY_PENDING_TEXT,
} from '../constants.js';

/** WhatsApp image size limit — larger images sent as documents to avoid upload failures. */
const IMAGE_SIZE_LIMIT = 10 * 1024 * 1024;
/** Most LID → phone pairs cached before the cache is cleared. */
const LID_CACHE_MAX = 10_000;
import { readReplyAttachment } from '../media/reply-attachment.js';
import type { MediaAttachment } from '@agw/types';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  DisconnectReason,
  downloadMediaMessage,
  isJidGroup,
  isJidStatusBroadcast,
  jidDecode,
  jidNormalizedUser,
  type Contact,
  type WASocket,
  type WAMessage,
  type WAVersion,
} from 'baileys';
import type { AgentResult, GatewayConfig, InboundMessage, InboundReplyContext } from '@agw/types';
import { ALERT_TYPES } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import { PendingSenderRepository } from '../db/repositories/pending-sender.js';
import type { Channel, AgentRunner } from './types.js';
import { AgentQueue } from '../queue/index.js';
import { ActiveTurns } from './active-turns.js';
import { MessagingTurns } from './messaging-turns.js';
import { isStopCommand, NOTHING_TO_STOP_TEXT, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import { splitMessage, appendModelIndicator, shouldShowModelIndicator } from './utils.js';
import { markdownToWhatsAppFmt } from './markdown.js';
import { prepareReplyMedia, sendPreparedReply, type ReplyTransport } from './reply-media.js';
import { resolveWaWebVersion } from './whatsapp-version.js';
import { buildWhatsAppReplyContext, isAssistantJid, lidMappingOf, quotedContextOf, unwrapMessage, type WhatsAppIdentity } from './whatsapp-reply.js';
import { createModuleLogger, withTraceIdAsync } from '../observability/logger.js';
import { resolveConversationScope, type ChannelConversation } from '../agent/conversation-scope.js';
import { safeInboundExtension, saveInboundMedia, type SavedAttachment } from '../media/scoped-dir.js';
import { sanitizeInput, detectPromptInjection, prefixInjectionWarning } from '@agw/security';

const log = createModuleLogger('channel.whatsapp');
/**
 * WhatsApp turns, one at a time per conversation. Shared by every channel
 * instance so a replacement (settings reload) waits for an old turn on the
 * same conversation to finish.
 */
const whatsappQueue = new AgentQueue();

/** Shared silent logger for Baileys (suppresses all library log output). */
const silentLogger = {
  level: 'silent' as const,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
} as any;

// ─── Helpers ────────────────────────────────────────────────

/**
 * Extract the phone number part from a JID (e.g. "971501234567@s.whatsapp.net" → "971501234567").
 */
function phoneFromJid(jid: string): string {
  return jid.replace(/@.*$/, '');
}

// ─── WhatsAppChannel class ─────────────────────────────────

class WhatsAppChannel implements Channel {
  readonly name = 'whatsapp';
  private sock: WASocket | null = null;
  private runner: AgentRunner | null = null;
  private readonly turns: MessagingTurns;
  /** Incoming batches and image flushes, handled one at a time in arrival order. */
  private ingress: Promise<void> = Promise.resolve();
  /** Set by stop(): this instance reads, reconnects and admits nothing more. */
  private retired = false;
  private readonly config: GatewayConfig;
  private readonly db: DatabaseAdapter;
  private readonly tenantId: string;
  private currentQR: string | null = null;
  private connectionStatus: 'disconnected' | 'qr' | 'connected' = 'disconnected';
  private connectedPhone: string | null = null;
  private connectedName: string | null = null;
  private ownJid: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private logoutRetries = 0;
  private authDir: string;

  // Multi-image batching: WhatsApp sends album images as separate messages.
  // Buffer by sender JID + debounce to combine them into one agent turn.
  private imageBuffer = new Map<string, {
    images: Array<{ data: string; mimeType: string; filename?: string }>;
    caption: string;
    msg: WAMessage;
    /** First batch item that quotes a message, and the quoted message's id. */
    replyMsg?: WAMessage;
    quoteId?: string;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private static readonly IMAGE_BATCH_DEBOUNCE_MS = 500;

  /** LID → phone number mapping (WhatsApp's Linked Identity system). */
  private lidToPhone = new Map<string, string>();

  private readonly pendingSenders: PendingSenderRepository;
  private alertEmitter: AlertEmitFn | null = null;

  setAlertEmitter(fn: AlertEmitFn): void {
    this.alertEmitter = fn;
  }

  /**
   * Buffer an image from a sender. If more images arrive within the debounce
   * window, they're combined into one batch. When the timer fires, all images
   * are passed as a single handleMessage call. The first item that quotes a
   * message carries the quote for the batch; an image quoting a different
   * message starts a new batch so it cannot inherit another message's quote.
   */
  private bufferImage(
    senderJid: string,
    msg: WAMessage,
    image: { data: string; mimeType: string; filename?: string },
    caption: string,
  ): void {
    const quote = quotedContextOf(msg.message);
    const quoteId = quote ? (quote.stanzaId ?? '') : undefined;
    let existing = this.imageBuffer.get(senderJid);
    if (existing && quoteId !== undefined && existing.quoteId !== undefined && existing.quoteId !== quoteId) {
      // The earlier batch is taken out now, so the new one starts empty.
      const earlier = existing;
      clearTimeout(earlier.timer);
      this.imageBuffer.delete(senderJid);
      this.enterIngress(() => this.handleImageBatch(senderJid, earlier));
      existing = undefined;
    }
    const timer = setTimeout(() => this.flushImageBuffer(senderJid), WhatsAppChannel.IMAGE_BATCH_DEBOUNCE_MS);
    if (existing) {
      existing.images.push(image);
      if (caption && !existing.caption) existing.caption = caption;
      if (quote && !existing.replyMsg) Object.assign(existing, { replyMsg: msg, quoteId });
      clearTimeout(existing.timer);
      existing.timer = timer;
    } else {
      this.imageBuffer.set(senderJid, { images: [image], caption, msg, ...(quote ? { replyMsg: msg, quoteId } : {}), timer });
    }
  }

  /** The debounce ended: handle the batch in its place among incoming messages. */
  private flushImageBuffer(senderJid: string): void {
    this.enterIngress(() => this.flushImagesNow(senderJid));
  }

  /** Handle a sender's buffered images now (no-op when none are waiting). */
  private async flushImagesNow(senderJid: string): Promise<void> {
    const batch = this.imageBuffer.get(senderJid);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.imageBuffer.delete(senderJid);
    await this.handleImageBatch(senderJid, batch);
  }

  private async handleImageBatch(
    senderJid: string,
    batch: { images: Array<{ data: string; mimeType: string; filename?: string }>; caption: string; msg: WAMessage; replyMsg?: WAMessage },
  ): Promise<void> {
    const text = batch.caption || `What's in ${batch.images.length === 1 ? 'this image' : `these ${batch.images.length} images`}?`;
    await this.handleMessage(batch.msg, text, batch.images, batch.replyMsg).catch((e) => {
      log.error({ err: e instanceof Error ? e.message : String(e), senderJid }, 'Failed to handle image batch');
    });
  }

  /** Run `work` after everything that arrived before it. */
  private enterIngress(work: () => Promise<void>): void {
    this.ingress = this.ingress.then(() => (this.retired ? undefined : work())).catch((e: unknown) => {
      log.error({ err: e instanceof Error ? e.message : String(e) }, 'WhatsApp message handling failed');
    });
  }

  constructor(config: GatewayConfig, db: DatabaseAdapter, tenantId: string, activeTurns: ActiveTurns = new ActiveTurns()) {
    this.config = config;
    this.db = db;
    this.tenantId = tenantId;
    this.pendingSenders = new PendingSenderRepository(db);
    this.turns = new MessagingTurns({
      queue: whatsappQueue, activeTurns,
      onError: (err) => log.error({ err: err instanceof Error ? err.message : String(err) }, 'WhatsApp reply delivery failed'),
    });
    const stateDir = config._stateDir || path.join(process.env.HOME || '/tmp', '.agw');
    this.authDir = path.join(stateDir, 'whatsapp');
  }

  async start(runner: AgentRunner): Promise<void> {
    this.runner = runner;
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.retired) return;
    // Ensure auth directory exists
    fs.mkdirSync(this.authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

    const resolved = await resolveWaWebVersion(() =>
      fetchLatestWaWebVersion({ signal: AbortSignal.timeout(WHATSAPP_VERSION_FETCH_TIMEOUT_MS) }),
    );
    let version: WAVersion | undefined;
    if (resolved.source === 'live') {
      version = resolved.version;
      log.info({ version }, 'WhatsApp: using live WA Web protocol version');
    } else {
      log.warn({ reason: resolved.reason }, 'WhatsApp: could not confirm live protocol version, using Baileys default');
    }

    // Stopped while the connection was being prepared.
    if (this.retired) return;
    const sock = makeWASocket({
      auth: state,
      printQRInTerminal: false,
      ...(version ? { version } : {}),
      browser: ['Kairo', 'Chrome', '145.0.0'],
      logger: silentLogger,
    });
    this.sock = sock;

    // Save credentials on update
    this.sock.ev.on('creds.update', saveCreds);

    // Handle connection events
    this.sock.ev.on('connection.update', (update) => {
      // A retired instance or a replaced socket never reconnects or updates state.
      if (this.retired || this.sock !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      log.info({ connection, hasQR: !!qr, keys: Object.keys(update) }, 'WhatsApp connection.update');

      if (qr) {
        this.currentQR = qr;
        this.connectionStatus = 'qr';
        log.info('WhatsApp: QR code generated — scan to pair');
      }

      if (connection === 'close') {
        this.connectionStatus = 'disconnected';
        this.currentQR = null;
        this.connectedPhone = null;
        this.connectedName = null;
        this.ownJid = null;

        const error = lastDisconnect?.error as { output?: { statusCode?: number }; message?: string } | undefined;
        const statusCode = error?.output?.statusCode;
        const disconnectReason = error?.message || 'unknown';
        const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 405;

        log.warn({
          statusCode,
          reason: disconnectReason,
          isLoggedOut,
          reconnectAttempts: this.reconnectAttempts,
        }, `WhatsApp: connection closed (${statusCode ?? 'no status'}: ${disconnectReason})`);

        if (isLoggedOut) {
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.logoutRetries = (this.logoutRetries || 0) + 1;
          this.reconnectAttempts = 0;
          this.clearAuth();
          this.alertEmitter?.({
            type: ALERT_TYPES.CHANNEL_AUTH_LOST,
            severity: 'critical',
            source: 'whatsapp',
            labels: { source: 'whatsapp', channel: 'whatsapp' },
            title: 'WhatsApp logged out',
            message: 'WhatsApp session was logged out — requires QR re-scan',
          });
          // Reconnect with empty auth so Baileys generates a QR code.
          // Guard: only retry 3 times to prevent infinite 405 loops.
          if (this.logoutRetries <= 3) {
            log.info({ attempt: this.logoutRetries }, 'WhatsApp: reconnecting with empty auth to generate QR');
            this.reconnectTimer = setTimeout(() => this.connect().catch((e) => {
              log.error({ err: e instanceof Error ? e.message : String(e) }, 'WhatsApp: reconnect for QR failed');
            }), 5000);
          } else {
            log.error('WhatsApp: gave up reconnecting after multiple auth failures — disable and re-enable from admin UI');
          }
        } else {
          // Clear any existing timer to prevent storm
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          // Exponential backoff: 3s, 6s, 12s, 24s, ... capped at 5 minutes
          const delay = Math.min(3000 * Math.pow(2, this.reconnectAttempts), 5 * 60_000);
          this.reconnectAttempts++;
          log.warn({ statusCode, attempt: this.reconnectAttempts, delayMs: delay }, 'WhatsApp: connection closed, reconnecting...');
          this.reconnectTimer = setTimeout(() => this.connect().catch((e) => {
            log.error({ err: e instanceof Error ? e.message : String(e) }, 'WhatsApp: reconnect failed');
          }), delay);
        }
      }

      if (connection === 'open') {
        this.connectionStatus = 'connected';
        this.currentQR = null;
        this.reconnectAttempts = 0;
        this.logoutRetries = 0;
        // Extract own JID
        if (this.sock?.user) {
          this.ownJid = jidNormalizedUser(this.sock.user.id);
          this.connectedPhone = phoneFromJid(this.ownJid);
          this.connectedName = this.sock.user.name || null;
        }
        log.info({ phone: this.connectedPhone, name: this.connectedName }, 'WhatsApp: connected');
      }
    });

    // Build LID → phone mapping from contact sync events
    this.sock.ev.on('messaging-history.set', ({ contacts }) => {
      if (!contacts) return;
      this.rememberLidMappings(contacts);
      if (this.lidToPhone.size > 0) {
        log.info({ mappings: this.lidToPhone.size }, 'WhatsApp: LID→phone mappings loaded from history');
      }
    });

    this.sock.ev.on('contacts.update', (updates) => this.rememberLidMappings(updates));

    // Handle incoming messages
    this.sock.ev.on('messages.upsert', (upsert) => {
      // Batches can arrive while an earlier one is still being read; they are
      // handled in arrival order so replies are queued in that order too.
      this.enterIngress(() => this.onUpsert(upsert));
    });

    log.info('WhatsApp channel starting...');
  }

  async stop(): Promise<void> {
    // Read, admit and reconnect nothing more; queued turns that have not started never run.
    this.retired = true;
    this.turns.close();
    // Images still collecting are dropped; nothing was queued for them yet.
    for (const [key, batch] of this.imageBuffer) {
      clearTimeout(batch.timer);
      this.imageBuffer.delete(key);
    }
    this.imageBuffer.clear();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Replies under way get a short time to finish and be delivered over the
    // still-open socket; the rest are then signalled to stop.
    await this.turns.drain(MESSAGING_SHUTDOWN_DRAIN_MS);
    const sock = this.sock;
    this.sock = null;
    if (sock) {
      try {
        sock.end(undefined);
      } catch (err: unknown) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, 'WhatsApp socket did not close cleanly');
      }
    }
    this.connectionStatus = 'disconnected';
    this.currentQR = null;
  }

  // ── Message handling ─────────────────────────────────────

  /** Read one batch of incoming messages, in order. Each returns once its reply is queued. */
  private async onUpsert(upsert: { type: string; messages: WAMessage[] }): Promise<void> {
    log.debug({ type: upsert.type, count: upsert.messages.length }, 'WhatsApp: messages.upsert event');
    // Process both 'notify' (real-time) and 'append' (some group messages arrive as append)
    // For 'append', only process messages from the last 60 seconds to avoid replaying history
    if (upsert.type !== 'notify' && upsert.type !== 'append') return;
    const now = Math.floor(Date.now() / 1000);
    const isAppend = upsert.type === 'append';

    for (const msg of upsert.messages) {
      // For 'append' type, skip messages older than 60 seconds (history sync, not real-time)
      if (isAppend && msg.messageTimestamp) {
        const ts = typeof msg.messageTimestamp === 'number'
          ? msg.messageTimestamp
          : Number(msg.messageTimestamp);
        if (ts > 0 && now - ts > 60) continue;
      }
      try {
        await this.handleMessage(msg);
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : String(e);
        log.error({ err: errMsg }, 'WhatsApp message handler error');
      }
    }
  }

  private async handleMessage(
    msg: WAMessage,
    overrideText?: string,
    preloadedImages?: Array<{ data: string; mimeType: string; filename?: string }>,
    replyMessage?: WAMessage,
  ): Promise<void> {
    return withTraceIdAsync(async () => {
    if (!this.runner || !this.sock || this.retired) return;
    if (!msg.message || !msg.key.remoteJid) return;

    const jid = msg.key.remoteJid;
    // Disappearing, edited and similar wrappers removed; view-once is refused below.
    const unwrapped = unwrapMessage(msg.message);
    const content = unwrapped.content ?? {};

    // Ignore status broadcasts
    if (isJidStatusBroadcast(jid)) return;

    // Ignore messages from self
    if (msg.key.fromMe) return;

    const isGroup = isJidGroup(jid) || false;
    const cfg = this.config.channels.whatsapp;
    const senderJid = isGroup
      ? (msg.key.participant || '')
      : jid;
    const rawPhone = phoneFromJid(jidNormalizedUser(senderJid));
    // Resolve LID → phone number using cache or Baileys' auth state reverse files
    const senderPhone = await this.resolveLidToPhone(rawPhone);

    log.debug({ jid, isGroup, senderPhone }, 'WhatsApp: message received');

    // For private chats, use the resolved phone JID (not raw LID) so that
    // session chat_id is a deliverable address (e.g. "6590890177@s.whatsapp.net")
    // rather than an internal LID (e.g. "145256465039448@lid"). Saved files
    // use the same conversation as the turn.
    const resolvedChatJid = (!isGroup && senderPhone && jid.includes('@lid'))
      ? `${senderPhone}@s.whatsapp.net`
      : jid;

    const conversation: ChannelConversation = {
      channel: 'whatsapp', chatId: `whatsapp:${resolvedChatJid}`, senderId: senderPhone, isGroup,
      senderName: msg.pushName || senderPhone || 'Unknown',
    };
    // Scope of the file this message's text refers to, when one is saved.
    let attachmentScope: string | undefined;
    const saveToDisk = async (name: string): Promise<string | null> => {
      const saved = await this.downloadMediaToDisk(msg, name, conversation);
      if (saved) attachmentScope = saved.scopeKey;
      return saved?.path ?? null;
    };

    // Build allowlist Sets once for O(1) lookups
    const allowSet = cfg.allowFrom?.length > 0 ? new Set(cfg.allowFrom.map(String)) : null;
    const groupAllowSet = cfg.groupAllowFrom?.length > 0 ? new Set(cfg.groupAllowFrom.map(String)) : null;

    // Allowlist check for direct messages
    const waSenderName = msg.pushName || senderPhone || 'Unknown';
    if (!isGroup && allowSet) {
      if (!allowSet.has(senderPhone)) {
        log.warn({ senderPhone }, 'WhatsApp: sender not in allowFrom list — rejected');
        try {
          await this.pendingSenders.evictOverCap('whatsapp', 'pending', PENDING_PENDING_CAP);
          await this.pendingSenders.upsert('whatsapp', senderPhone, waSenderName, 'pending');
        } catch { /* non-critical */ }
        return;
      }
    } else if (!isGroup) {
      // No allowlist — record sender as 'seen' for onboarding (capped budget)
      try {
        await this.pendingSenders.recordSighting('whatsapp', senderPhone, waSenderName, 'seen', PENDING_SEEN_CAP);
      } catch { /* non-critical */ }
    }

    // Group handling
    if (isGroup) {
      if (!cfg.groupsEnabled) {
        log.debug({ jid }, 'WhatsApp: group message ignored — groups disabled');
        return;
      }

      // Record group for admin discovery
      try {
        const status = groupAllowSet ? 'pending' : 'seen';
        const cap = status === 'seen' ? PENDING_SEEN_CAP : PENDING_PENDING_CAP;
        await this.pendingSenders.recordWithResolutionCheck('whatsapp', jid, jid, status, cap);
      } catch { /* non-critical */ }

      // Group allowlist
      if (groupAllowSet) {
        if (!groupAllowSet.has(jid)) {
          log.debug({ jid }, 'WhatsApp: group not in groupAllowFrom — ignored');
          return;
        }
      }

      // Mention check in groups
      if (cfg.groupRequireMention) {
        const msgContent = content;
        const textContent =
          msgContent?.conversation ||
          msgContent?.extendedTextMessage?.text ||
          msgContent?.imageMessage?.caption ||
          msgContent?.documentMessage?.caption ||
          '';

        // Collect mentionedJids from ALL possible contextInfo locations
        // WhatsApp puts mention metadata in different places depending on message type
        const mentionedJids = [
          ...(msgContent?.extendedTextMessage?.contextInfo?.mentionedJid || []),
          ...(msgContent?.imageMessage?.contextInfo?.mentionedJid || []),
          ...(msgContent?.documentMessage?.contextInfo?.mentionedJid || []),
          ...(msgContent?.videoMessage?.contextInfo?.mentionedJid || []),
        ];
        const ownPhone = this.connectedPhone || (this.ownJid ? phoneFromJid(this.ownJid) : '');
        // Build list of identifiers others might use to @mention us (phone + LID)
        const ownIdentifiers = [ownPhone];
        const ownLid = await this.readOwnLid(ownPhone);
        if (ownLid) ownIdentifiers.push(ownLid);

        // A mention or reply counts only when the JID reliably identifies this account:
        // its phone JID, a known own LID, or a LID with a real mapping to its number.
        const identity = await this.quoteIdentity(senderJid, waSenderName);
        let mentionMatchesOwn = false;
        for (const j of mentionedJids) {
          if (await isAssistantJid(j, identity)) { mentionMatchesOwn = true; break; }
        }
        const isMentioned = this.ownJid
          ? mentionMatchesOwn || ownIdentifiers.some(id => textContent.includes(`@${id}`))
          : false;
        const quote = quotedContextOf(content);
        const isQuoteReply = !!quote && await isAssistantJid(quote.participant, identity);

        log.debug({ jid, isMentioned, isQuoteReply }, 'WhatsApp: group mention check');

        if (!isMentioned && !isQuoteReply) {
          log.debug({ jid }, 'WhatsApp: group message ignored — not mentioned');
          return;
        }
      }

      // Per-user check inside groups: sender must be in allowFrom
      if (cfg.groupRequireAllowFrom && allowSet) {
        if (!allowSet.has(senderPhone)) {
          log.debug({ senderPhone, jid }, 'WhatsApp: group sender not in allowFrom — ignored');
          // Record as pending for admin approval
          try {
            const resolved = await this.pendingSenders.findBySenderId('whatsapp', senderPhone, ['approved', 'rejected']);
            if (!resolved) {
              await this.pendingSenders.upsert('whatsapp', senderPhone, waSenderName, 'pending');
            }
          } catch { /* non-critical */ }
          return;
        }
      }
    }


    // Send read receipt if configured
    if (cfg.sendReadReceipts && msg.key.id) {
      try {
        await this.sock.readMessages([msg.key]);
      } catch {
        // Non-critical
      }
    }

    // Determine message content type
    // View-once content is never read or passed on.
    if (unwrapped.viewOnce) return;
    const contentType = unwrapped.type;
    // Images this sender is still collecting go first: a message right after
    // them (often about them) is queued after them.
    const bufferKey = isGroup ? `${jid}:${senderPhone}` : jid;
    if (overrideText === undefined && contentType !== 'imageMessage') await this.flushImagesNow(bufferKey);
    // Log raw message keys for debugging image+mention issues
    const msgKeys = Object.keys(msg.message);
    log.debug({ contentType, msgKeys }, 'WhatsApp: message content type');
    let msgText = '';
    let images: Array<{ data: string; mimeType: string; filename?: string }> | undefined;
    // The text is what the sender typed (not a caption, preview or transcript).
    let typedText = false;

    // When called from image batch flush, skip content-type parsing
    if (overrideText !== undefined && preloadedImages) {
      msgText = overrideText;
      images = preloadedImages;
    } else if (contentType === 'conversation') {
      msgText = content.conversation || '';
      typedText = true;
    } else if (contentType === 'extendedTextMessage') {
      // A quoted image is passed as reply context below, never as the user's own attachment.
      msgText = content.extendedTextMessage?.text || '';
      typedText = true;
    } else if (contentType === 'imageMessage') {
      const imgMsg = content.imageMessage!;
      const caption = imgMsg.caption || '';
      try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
          logger: silentLogger,
          reuploadRequest: this.sock.updateMediaMessage,
        });
        const base64 = Buffer.from(buffer).toString('base64');
        const mimeType = imgMsg.mimetype || 'image/jpeg';
        // Buffer for multi-image batching — flush after debounce.
        // Keyed by chat:sender to avoid cross-user batching in groups.
        this.bufferImage(bufferKey, msg, { data: base64, mimeType }, caption);
        return;
      } catch (_e: unknown) {
        // Fallback: save to disk
        const localPath = await saveToDisk('image.jpg');
        const workspace = this.config.agent.workspace;
        msgText = localPath
          ? `[Image saved to ${path.relative(workspace, localPath)}] ${caption}`.trim()
          : caption || '[Image received but download failed]';
      }
    } else if (contentType === 'documentMessage') {
      // A captioned document arrives here too: its wrapper was removed above.
      const docMsg = content.documentMessage;
      if (!docMsg) return;

      const fileName = docMsg.fileName || 'document';
      const caption = docMsg.caption || '';
      const mimeType = docMsg.mimetype || '';
      const isImage = mimeType.startsWith('image/');

      if (isImage) {
        try {
          const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
            logger: silentLogger,
            reuploadRequest: this.sock.updateMediaMessage,
          });
          const base64 = Buffer.from(buffer).toString('base64');
          msgText = caption || "What's in this image?";
          images = [{ data: base64, mimeType, filename: fileName }];
        } catch {
          const localPath = await saveToDisk(fileName);
          const workspace = this.config.agent.workspace;
          msgText = localPath
            ? `[Document "${fileName}" saved to ${path.relative(workspace, localPath)}] ${caption}`.trim()
            : caption || '[Document received but download failed]';
        }
      } else {
        const localPath = await saveToDisk(fileName);
        const workspace = this.config.agent.workspace;

        if (!localPath) {
          msgText = caption || '[Document received but download failed]';
        } else {
          // Generate smart file preview — small files inline, large files get metadata + sample
          try {
            const { generateFilePreview } = await import('../media/file-preview.js');
            const preview = await generateFilePreview(localPath, fileName, path.relative(this.config.agent.workspace, localPath));
            msgText = caption ? `${preview}\n\nUser message: ${caption}` : preview;
          } catch {
            msgText = `[Document "${fileName}" saved to ${path.relative(workspace, localPath)}] ${caption}`.trim();
          }
        }
      }
    } else if (contentType === 'audioMessage') {
      const ext = 'ogg';
      const localPath = await saveToDisk(`voice.${ext}`);
      if (!localPath) {
        msgText = '[Voice message received but download failed]';
      } else {
        // Try transcription first, fall back to file path
        const txConfig = this.config.tools?.transcription;
        if (txConfig?.enabled && txConfig?.baseUrl) {
          const { transcribeAudio } = await import('../media/transcribe.js');
          const transcribed = await transcribeAudio(localPath, txConfig);
          if (transcribed) {
            msgText = `[Voice message] ${transcribed}`;
          } else {
            // Transcription configured but failed
            const workspace = this.config.agent.workspace;
            msgText = `[Voice message — transcription failed, audio saved to ${path.relative(workspace, localPath)}. Tell the user you couldn't process their voice message and ask them to type instead.]`;
          }
        } else {
          const workspace = this.config.agent.workspace;
          msgText = `[Voice message saved to ${path.relative(workspace, localPath)}]`;
        }
      }
    } else if (contentType === 'videoMessage') {
      const videoMsg = content.videoMessage!;
      const localPath = await saveToDisk('video.mp4');
      const workspace = this.config.agent.workspace;
      const caption = videoMsg.caption || '';
      msgText = localPath
        ? `[Video saved to ${path.relative(workspace, localPath)}] ${caption}`.trim()
        : caption || '[Video received but download failed]';
    } else {
      // Unsupported message type — skip
      return;
    }

    if (!msgText && !images) return;

    // Input sanitization & prompt injection detection
    msgText = sanitizeInput(msgText);
    const injection = detectPromptInjection(msgText);
    if (injection.suspicious) {
      log.warn({ patterns: injection.patterns, severity: injection.maxSeverity, senderPhone }, 'Prompt injection patterns detected (whatsapp)');
      if (injection.maxSeverity === 'block') {
        // Silent drop — WhatsApp has no clean error reply mechanism for blocked messages
        return;
      }
      msgText = prefixInjectionWarning(msgText, injection.patterns);
    }

    // Who sent it: the resolved phone, else the raw sender address. A group
    // message without a participant names no one, so no /stop can claim it.
    const actorId = isGroup ? (msg.key.participant ? (senderPhone || senderJid) : null) : (senderPhone || jid);
    // A typed /stop (a mention of this account may precede it) stops this
    // sender's running reply here without queueing behind it.
    if (typedText && isStopCommand(await this.withoutOwnMention(msgText))) {
      const outcome = this.turns.stop('whatsapp', conversation.chatId, actorId);
      log.info({ outcome, chat: isGroup ? 'group' : 'private' }, 'WhatsApp stop');
      try {
        await this.sock?.sendMessage(jid, { text: outcome === 'stopping' ? STOP_REQUESTED_TEXT : NOTHING_TO_STOP_TEXT });
      } catch { /* non-critical */ }
      return;
    }

    // Get sender name from push name or phone
    const senderName = msg.pushName || senderPhone || 'Unknown';

    // Built only now, after the sender was admitted and their own text screened.
    const replyContext = await this.replyContextFor(replyMessage ?? msg, senderJid, senderName);

    const inbound: InboundMessage = {
      text: msgText,
      channel: 'whatsapp',
      chatId: conversation.chatId,
      chatType: isGroup ? 'group' : 'private',
      userId: senderPhone,
      senderName,
      ...(images && images.length > 0 ? { images } : {}),
      ...(replyContext ? { replyContext } : {}),
      ...(attachmentScope ? { attachmentScope } : {}),
    };

    log.info(
      {
        sender: inbound.senderName, chat: isGroup ? 'group' : 'private', textChars: inbound.text.length, attachment: !!inbound.attachmentScope,
        ...(replyContext ? { replyTo: replyContext.fromAssistant ? 'assistant' : 'other', replyImage: !!replyContext.images } : {}),
      },
      'WhatsApp message',
    );

    // Queued now on the resolved conversation (the same key the runner and
    // /stop use), in arrival order; produced and delivered in the background
    // so later messages in this batch (perhaps a /stop) are read meanwhile.
    // Replies go to the address the message came from.
    const showThinking = this.config.agent?.thinking?.showThinking?.whatsapp ?? false;
    const thinking = { text: '', dirty: false };
    const runner = this.runner;
    const outcome = this.turns.dispatch(
      { channel: 'whatsapp', chatId: conversation.chatId, actorId },
      (hooks) => runner(inbound, {
        onDelta: () => {},
        onThinkingDelta: showThinking ? (delta: string) => { thinking.text += delta; thinking.dirty = true; } : undefined,
        ...hooks,
      }),
      (result) => this.presentTurn(jid, showThinking, thinking, result),
    );
    if (outcome === 'full') {
      try { await this.sock?.sendMessage(jid, { text: MESSAGING_TOO_MANY_PENDING_TEXT }); } catch { /* non-critical */ }
    }
    if (outcome === 'closed') log.info('WhatsApp message dropped: the channel is shutting down');
    }); // withTraceIdAsync
  }

  /**
   * Show "composing" (and live thinking, when enabled) until the queued turn
   * settles, then deliver its reply to `jid`. Timers stop in every case.
   */
  private async presentTurn(
    jid: string,
    showThinking: boolean,
    thinking: { text: string; dirty: boolean },
    result: Promise<AgentResult>,
  ): Promise<void> {
    await this.sock?.sendPresenceUpdate('composing', jid).catch(() => {});
    let thinkingKey: { remoteJid: string; id: string; fromMe: boolean } | null = null;
    // The live thinking update in flight, if any; awaited before the final one.
    let thinkingSend: Promise<void> | null = null;
    // Send or edit the thinking message every 2s to show progress.
    const thinkingInterval = showThinking ? setInterval(() => {
      const sock = this.sock;
      if (thinkingSend || !thinking.dirty || !thinking.text || !sock) return;
      thinking.dirty = false;
      const display = `_Thinking..._\n\n${thinking.text.slice(-3000)}`;
      thinkingSend = (async () => {
        try {
          if (!thinkingKey) {
            const sent = await sock.sendMessage(jid, { text: display });
            if (sent?.key) thinkingKey = { remoteJid: jid, id: sent.key.id!, fromMe: true };
          } else {
            await sock.sendMessage(jid, { text: display, edit: thinkingKey });
          }
        } catch { /* rate limit or error — skip this update */ }
      })().finally(() => { thinkingSend = null; });
    }, 2_000) : undefined;

    try {
      const settled = await result;
      if (thinkingInterval) clearInterval(thinkingInterval);
      if (thinkingSend) await thinkingSend;
      if (showThinking && thinking.text) {
        log.info({ thinkingLen: thinking.text.length }, 'WhatsApp thinking complete');
        log.debug({ thinking: thinking.text.slice(0, 2000) }, 'WhatsApp thinking content');
      }
      if (showThinking && thinking.text && thinkingKey) {
        try {
          await this.sock?.sendMessage(jid, { text: `_Thinking:_\n\n${thinking.text.slice(-3000)}`, edit: thinkingKey });
        } catch { /* non-critical */ }
      } else if (showThinking && thinking.text && !thinkingKey) {
        // Thinking finished before first interval tick — send it now
        try {
          await this.sock?.sendMessage(jid, { text: `_Thinking:_\n\n${thinking.text.slice(0, 3000)}` });
        } catch { /* non-critical */ }
      }
      await this.deliverReply(jid, settled);
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e);
      log.error({ err: errMsg }, 'WhatsApp handler error');
      try {
        await this.sock?.sendMessage(jid, { text: 'Something went wrong. Please try again.' });
      } catch {
        /* ignore */
      }
    } finally {
      if (thinkingInterval) clearInterval(thinkingInterval);
      if (thinkingSend) await thinkingSend;
      await this.sock?.sendPresenceUpdate('paused', jid).catch(() => {});
    }
  }

  /** The text with mentions of this account (its number or own LID) removed, so "@bot /stop" reads as "/stop". */
  private async withoutOwnMention(text: string): Promise<string> {
    if (!text.includes('@')) return text;
    const ownPhone = this.connectedPhone || (this.ownJid ? phoneFromJid(this.ownJid) : '');
    const sessionLid = this.sock?.user?.lid ? jidDecode(this.sock.user.lid)?.user : undefined;
    const ids = [ownPhone, sessionLid, await this.readOwnLid(ownPhone)].filter((id): id is string => !!id);
    return ids.reduce((t, id) => t.split(`@${id}`).join(' '), text).trim();
  }

  // ── Media download ──────────────────────────────────────

  /**
   * Download a WhatsApp attachment into the conversation's scope (the group's
   * in a group chat). Returns null when the file has no safe scope or cannot be
   * fetched or saved; nothing is ever written to a shared folder.
   */
  private async downloadMediaToDisk(msg: WAMessage, filename: string, conversation: ChannelConversation): Promise<SavedAttachment | null> {
    if (!this.sock) return null;
    try {
      const scopeKey = await resolveConversationScope(this.db, this.tenantId, conversation);
      if (!scopeKey) {
        log.warn({ isGroup: conversation.isGroup }, 'WhatsApp file not saved: no usable conversation scope');
        return null;
      }

      const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
        logger: silentLogger,
        reuploadRequest: this.sock.updateMediaMessage,
      });

      const data = new Uint8Array(buffer);
      const sender = { name: conversation.senderName, channel: 'whatsapp', userId: conversation.senderId };
      const finalPath = await saveInboundMedia(this.config.agent.workspace, scopeKey, data, safeInboundExtension(filename), sender);
      if (!finalPath) return null;
      log.info({ size: data.length }, 'WhatsApp file downloaded');
      return { path: finalPath, scopeKey };
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e);
      log.error({ err: errMsg }, 'Failed to download WhatsApp media');
      return null;
    }
  }

  // ── Reply context ──────────────────────────────────────

  /** What the message replies to, or undefined when it quotes nothing. */
  private async replyContextFor(msg: WAMessage, senderJid: string, senderName: string): Promise<InboundReplyContext | undefined> {
    const info = quotedContextOf(msg.message);
    if (!info) return undefined;
    try {
      return await buildWhatsAppReplyContext(info, await this.quoteIdentity(senderJid, senderName));
    } catch (e: unknown) {
      log.warn({ err: e instanceof Error ? e.message : String(e) }, 'WhatsApp: could not read the quoted message');
      return undefined;
    }
  }

  /** The connected account's phone and LIDs, and the current sender, for quote attribution. */
  private async quoteIdentity(senderJid: string, senderName: string): Promise<WhatsAppIdentity> {
    const ownPhone = this.connectedPhone || (this.ownJid ? phoneFromJid(this.ownJid) : null);
    const ownLids = new Set<string>();
    const sessionLid = jidDecode(this.sock?.user?.lid)?.user;
    if (sessionLid) ownLids.add(sessionLid);
    const storedLid = ownPhone ? await this.readOwnLid(ownPhone) : null;
    if (storedLid) ownLids.add(phoneFromJid(storedLid));
    return {
      ownPhone,
      ownLids,
      currentSenderJid: senderJid,
      currentSenderName: senderName,
      resolveLid: (user) => this.lookupLidPhone(user),
    };
  }

  /** The connected account's LID from Baileys' auth state, or null. */
  private async readOwnLid(ownPhone: string): Promise<string | null> {
    if (!WHATSAPP_JID_USER_PATTERN.test(ownPhone)) return null;
    try {
      const lid = JSON.parse(await fs.promises.readFile(path.join(this.authDir, `lid-mapping-${ownPhone}.json`), 'utf8'));
      return typeof lid === 'string' && lid ? lid : null;
    } catch {
      return null; // non-critical — file may not exist
    }
  }

  // ── LID resolution ─────────────────────────────────────

  /** Cache LID → phone pairs from synced contacts, keeping only verified phone-format pairs. */
  private rememberLidMappings(contacts: Iterable<Partial<Contact>>): void {
    for (const contact of contacts) {
      const mapping = lidMappingOf(contact);
      if (mapping) this.lidToPhone.set(mapping.lid, mapping.phone);
    }
    if (this.lidToPhone.size > LID_CACHE_MAX) this.lidToPhone.clear();
  }

  /**
   * Resolve a LID (Linked Identity) to a real phone number.
   * Uses in-memory cache first, falls back to Baileys' auth state
   * reverse mapping files (lid-mapping-{LID}_reverse.json → "phone").
   */
  private async resolveLidToPhone(rawPhone: string): Promise<string> {
    return (await this.lookupLidPhone(rawPhone)) ?? rawPhone;
  }

  /** The phone number a LID is known to map to, or null when there is no mapping. */
  private async lookupLidPhone(rawPhone: string): Promise<string | null> {
    // Check in-memory cache first
    const cached = this.lidToPhone.get(rawPhone);
    if (cached) return cached;
    // The identifier becomes part of a file name, so only digits are looked up.
    if (!WHATSAPP_JID_USER_PATTERN.test(rawPhone)) return null;

    // Try the Baileys auth state reverse file: lid-mapping-{LID}_reverse.json
    try {
      const reversePath = path.join(this.authDir, `lid-mapping-${rawPhone}_reverse.json`);
      await fs.promises.access(reversePath);
      const phone = JSON.parse(await fs.promises.readFile(reversePath, 'utf8'));
      if (typeof phone === 'string' && phone) {
        this.lidToPhone.set(rawPhone, phone);
        log.info({ lid: rawPhone, phone }, 'WhatsApp: resolved LID→phone from auth state');
        return phone;
      }
    } catch { /* non-critical — file may not exist */ }

    return null;
  }

  // ── Public API ──────────────────────────────────────────

  /** Attachment reading and sending shared by live replies and scheduled delivery. */
  private mediaTransport(jid: string): Pick<ReplyTransport, 'format' | 'read' | 'sendMedia' | 'onMediaError'> {
    const roots = { workspace: this.config.agent.workspace, stateDir: this.config._stateDir || '' };
    return {
      format: markdownToWhatsAppFmt,
      read: (item) => readReplyAttachment(item, roots),
      sendMedia: (item, data, caption) => this.sendWhatsAppMedia(jid, item, data, caption),
      onMediaError: (item, e) => log.warn({ err: e instanceof Error ? e.message : String(e), type: item.type, file: item.fileName }, 'Reply attachment not sent'),
    };
  }

  /** Deliver the final reply to the chat it answers. */
  private async deliverReply(jid: string, result: AgentResult): Promise<void> {
    const model = shouldShowModelIndicator(this.config.agent?.showModelIndicator?.whatsapp, result.userRole) ? result.model : undefined;
    await sendPreparedReply(prepareReplyMedia(result.text, result.media), {
      ...this.mediaTransport(jid),
      sendText: async (chunk) => {
        try {
          await this.sock?.sendMessage(jid, { text: chunk });
        } catch (e: unknown) {
          log.error({ err: e instanceof Error ? e.message : String(e) }, 'WhatsApp: failed to send message');
        }
      },
      // Model indicator is display only (not stored in DB)
      decorate: model ? (markdown) => appendModelIndicator(markdown, model) : undefined,
    });
  }

  /**
   * Send an attachment's verified bytes. An image over the size limit goes as
   * a document. Resolves whether the caption was shown: audio and voice notes
   * carry none, so the caption moves on to the next attachment or the text.
   */
  private async sendWhatsAppMedia(jid: string, item: MediaAttachment, data: Buffer, caption?: string): Promise<boolean> {
    if (!this.sock) throw new Error('WhatsApp not connected');
    const effectiveType = item.type === 'image' && data.length > IMAGE_SIZE_LIMIT
      ? 'document' : item.type;

    switch (effectiveType) {
      case 'image':
        await this.sock.sendMessage(jid, { image: data, caption });
        return true;
      case 'audio':
      case 'voice':
        await this.sock.sendMessage(jid, { audio: data, mimetype: item.mimeType, ptt: item.type === 'voice' });
        return false;
      case 'video':
        await this.sock.sendMessage(jid, { video: data, caption });
        return true;
      case 'document':
      default:
        await this.sock.sendMessage(jid, { document: data, mimetype: item.mimeType, fileName: item.fileName, caption });
        return true;
    }
  }

  /** Send a message to a specific WhatsApp chat. Requires an explicit JID. */
  async sendToChat(text: string, jid?: string): Promise<void> {
    if (!this.sock || this.connectionStatus !== 'connected') throw new Error(`WhatsApp not connected (status: ${this.connectionStatus})`);
    if (!jid) throw new Error('WhatsApp delivery requires an explicit chat JID (delivery.to). No silent fallback.');

    const chunks = splitMessage(markdownToWhatsAppFmt(text), 4000);
    for (const chunk of chunks) {
      await this.sock.sendMessage(jid, { text: chunk });
    }
  }

  /** Send media attachments with optional text to a WhatsApp chat (scheduled delivery). */
  async sendMediaToChat(media: MediaAttachment[], text: string, jid?: string): Promise<void> {
    if (!this.sock || this.connectionStatus !== 'connected') throw new Error(`WhatsApp not connected (status: ${this.connectionStatus})`);
    if (!jid) throw new Error('WhatsApp delivery requires an explicit chat JID');
    const sock = this.sock;
    await sendPreparedReply(prepareReplyMedia(text, media), {
      ...this.mediaTransport(jid),
      sendText: async (chunk) => { await sock.sendMessage(jid, { text: chunk }); },
    });
  }

  /** Returns current QR code string for admin UI pairing. */
  getQRCode(): string | null {
    return this.currentQR;
  }

  /** Returns current connection state. */
  getConnectionStatus(): 'disconnected' | 'qr' | 'connected' {
    return this.connectionStatus;
  }

  /** Returns connected phone number. */
  getConnectedPhone(): string | null {
    return this.connectedPhone;
  }

  /** Returns connected account name. */
  getConnectedName(): string | null {
    return this.connectedName;
  }

  /** Disconnect and clear stored credentials. */
  async unpair(): Promise<void> {
    await this.stop();
    this.clearAuth();
    log.info('WhatsApp: unpaired and credentials cleared');
  }

  private clearAuth(): void {
    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e);
      log.error({ err: errMsg }, 'Failed to clear WhatsApp auth');
    }
  }
}

// ─── Factory ────────────────────────────────────────────────

export type AlertEmitFn = (event: { type: string; severity: 'critical' | 'warning'; source: string; labels: Record<string, string>; title: string; message: string }) => void;

export interface WhatsAppChannelInstance extends Channel {
  sendToChat(text: string, jid?: string): Promise<void>;
  sendMediaToChat(media: import('@agw/types').MediaAttachment[], text: string, jid?: string): Promise<void>;
  getQRCode(): string | null;
  getConnectionStatus(): 'disconnected' | 'qr' | 'connected';
  getConnectedPhone(): string | null;
  getConnectedName(): string | null;
  unpair(): Promise<void>;
  setAlertEmitter(fn: AlertEmitFn): void;
}

export function createWhatsAppChannel(
  config: GatewayConfig,
  db: DatabaseAdapter,
  tenantId: string,
  activeTurns?: ActiveTurns,
): WhatsAppChannelInstance {
  return new WhatsAppChannel(config, db, tenantId, activeTurns);
}
