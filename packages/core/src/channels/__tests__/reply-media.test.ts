import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from 'grammy';
import type { AgentResult, GatewayConfig, MediaAttachment } from '@agw/types';
import { createTelegramChannel } from '../telegram.js';
import { createWhatsAppChannel } from '../whatsapp.js';
import { REPLY_MEDIA_UNDELIVERED_TEXT } from '../../constants.js';

/** What a transport put on the wire, in order. Media are named by their file contents. */
type Sent = { media: string; caption?: string } | { text: string };

interface Harness {
  deliver(result: AgentResult): Promise<void>;
  /** Scheduled (cron) delivery of media plus text. */
  deliverScheduled(media: MediaAttachment[], text: string): Promise<void>;
  sent: Sent[];
  /** Make the nth media send (0-based) fail. */
  failMedia(index: number): void;
}

const ALICE = 'u-alice';
const BOB = 'u-bob';
const CAROL = 'u-carol';
const GROUP = 'group_telegram_-100123';
const STORE_FILE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png';
const NOT_V4_STORE_FILE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png';
const UPPERCASE_STORE_FILE = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE.png';

let workspace: string;
let stateDir: string;
let outside: string;

function mediaPath(scope: string, name: string): string {
  return path.join(workspace, 'scopes', scope, 'media', name);
}

function attachment(name: string, opts: { scope?: string | null; filePath?: string; type?: MediaAttachment['type'] } = {}): MediaAttachment {
  const scope = opts.scope === undefined ? ALICE : opts.scope;
  return {
    type: opts.type ?? 'image',
    filePath: opts.filePath ?? mediaPath(scope ?? ALICE, name),
    fileName: name,
    mimeType: 'image/png',
    scopeKey: scope,
  };
}

function config(): GatewayConfig {
  return { channels: { telegram: {}, whatsapp: {} }, agent: { workspace }, _stateDir: stateDir } as unknown as GatewayConfig;
}

/** Records each media send by the file's contents; the nth call fails when listed. */
function mediaRecorder(sent: Sent[], failing: Set<number>) {
  let calls = 0;
  return (data: Buffer, caption: string | undefined): void => {
    const index = calls++;
    if (failing.has(index)) throw new Error('upload failed');
    const media = data.length > 64 ? `<${data.length} bytes>` : data.toString();
    sent.push(caption === undefined ? { media } : { media, caption });
  };
}

function telegramMedia(record: (data: Buffer, caption?: string) => void, targets: unknown[]) {
  return async (file: { fileData?: unknown }, opts: { caption?: string; reply_parameters?: unknown } = {}) => {
    targets.push(opts.reply_parameters);
    record(file.fileData as Buffer, opts.caption);
    return {};
  };
}

function telegram(chatType: 'private' | 'group' = 'private'): Harness & {
  replyTargets: unknown[];
  /** The channel's private most-recent-chat state. */
  channel: { lastActiveChatId: string | null };
  deliverScheduledTo(media: MediaAttachment[], text: string, chatId: string | undefined): Promise<void>;
} {
  const sent: Sent[] = [];
  const replyTargets: unknown[] = [];
  const failing = new Set<number>();
  const media = telegramMedia(mediaRecorder(sent, failing), replyTargets);
  const text = vi.fn(async (...args: unknown[]) => {
    const [message, opts] = args.length === 3 ? [args[1], args[2]] : [args[0], args[1]];
    replyTargets.push((opts as { reply_parameters?: unknown } | undefined)?.reply_parameters);
    sent.push({ text: String(message) });
    return { message_id: 1 };
  });
  const ctx = {
    message: { message_id: 42 }, reply: text,
    replyWithPhoto: media, replyWithDocument: media, replyWithAudio: media, replyWithVoice: media, replyWithVideo: media,
  } as unknown as Context;
  const chatMedia = (_chat: string, file: { fileData?: unknown }, opts: { caption?: string }) => media(file, opts);
  const ch = createTelegramChannel(config(), {} as never, 't1') as unknown as {
    bot: unknown;
    deliverReply(ctx: Context, result: AgentResult, replyParams?: { message_id: number }): Promise<void>;
    sendMediaToChat(media: MediaAttachment[], text: string, chatId?: string): Promise<void>;
  };
  ch.bot = { api: { sendMessage: text, sendPhoto: chatMedia, sendDocument: chatMedia, sendAudio: chatMedia, sendVoice: chatMedia, sendVideo: chatMedia } };
  const replyParams = chatType === 'group' ? { message_id: 42 } : undefined;
  return {
    sent, replyTargets, failMedia: (i) => failing.add(i),
    deliver: (result) => ch.deliverReply(ctx, result, replyParams),
    deliverScheduled: (m, t) => ch.sendMediaToChat(m, t, '1001'),
    deliverScheduledTo: (m, t, chatId) => ch.sendMediaToChat(m, t, chatId),
    channel: ch as unknown as { lastActiveChatId: string | null },
  };
}

type WaContent = { text?: string; image?: Buffer; video?: Buffer; document?: Buffer; audio?: Buffer; caption?: string };

function whatsapp(): Harness & { payloads: WaContent[] } {
  const sent: Sent[] = [];
  const payloads: WaContent[] = [];
  const failing = new Set<number>();
  const record = mediaRecorder(sent, failing);
  const ch = createWhatsAppChannel(config(), {} as never, 't1') as unknown as {
    sock: unknown;
    connectionStatus: string;
    deliverReply(jid: string, result: AgentResult): Promise<void>;
    sendMediaToChat(media: MediaAttachment[], text: string, jid?: string): Promise<void>;
  };
  ch.sock = {
    sendMessage: vi.fn(async (_jid: string, content: WaContent) => {
      const data = content.image ?? content.video ?? content.document ?? content.audio;
      if (data) record(data, content.caption);
      else sent.push({ text: content.text ?? '' });
      payloads.push(content);
      return {};
    }),
  };
  ch.connectionStatus = 'connected';
  return {
    sent, payloads, failMedia: (i) => failing.add(i),
    deliver: (result) => ch.deliverReply('6500000002@s.whatsapp.net', result),
    deliverScheduled: (m, t) => ch.sendMediaToChat(m, t, '6500000002@s.whatsapp.net'),
  };
}

const transports: Array<[string, () => Harness]> = [['Telegram', () => telegram()], ['WhatsApp', () => whatsapp()]];

function writeFixture(file: string, contents: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

// Each small file's contents are its own name, so a recorded send identifies it.
beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-media-ws-'));
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-media-state-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-media-out-'));
  ['a.png', 'b.png', 'doc.pdf', 'note.ogg'].map((n) => writeFixture(mediaPath(ALICE, n), n));
  writeFixture(mediaPath(ALICE, 'big.png'), Buffer.alloc(10 * 1024 * 1024 + 1));
  writeFixture(mediaPath(BOB, 'secret.png'), 'secret.png');
  writeFixture(path.join(workspace, 'shared', 'media', 'shared.png'), 'shared.png');
  writeFixture(path.join(workspace, 'scopes', GROUP, 'media', '.keep'), '');
  writeFixture(path.join(stateDir, 'media', STORE_FILE), 'store.png');
  writeFixture(path.join(stateDir, 'media', 'plain.png'), 'plain.png');
  writeFixture(path.join(stateDir, 'media', NOT_V4_STORE_FILE), 'notv4.png');
  writeFixture(path.join(stateDir, 'media', UPPERCASE_STORE_FILE), 'upper.png');
  writeFixture(path.join(stateDir, 'media', `${STORE_FILE}.exe`), 'junk.png');
  writeFixture(path.join(outside, 'x.png'), 'x.png');
  fs.mkdirSync(path.join(workspace, 'scopes', CAROL), { recursive: true });
  fs.symlinkSync(path.join(workspace, 'scopes', ALICE, 'media'), path.join(workspace, 'scopes', CAROL, 'media'));
  fs.symlinkSync(mediaPath(BOB, 'secret.png'), mediaPath(ALICE, 'link.png'));
  writeFixture(path.join(workspace, 'scopes', ALICE, 'reports', 'q1', 'r.pdf'), 'r.pdf');
  writeFixture(path.join(outside, 'ext', 'y.pdf'), 'y.pdf');
  fs.symlinkSync(path.join(outside, 'ext'), path.join(workspace, 'scopes', ALICE, 'linked'));
  fs.symlinkSync(path.join(workspace, 'scopes', ALICE, 'reports'), path.join(workspace, 'scopes', ALICE, 'alias'));
  writeFixture(mediaPath(ALICE, 'twice.png'), 'twice.png');
  fs.linkSync(mediaPath(ALICE, 'twice.png'), path.join(workspace, 'scopes', ALICE, 'twice-copy.png'));
  writeFixture(mediaPath(ALICE, 'budget.xlsx'), 'budget.xlsx');
});

afterAll(() => {
  [workspace, stateDir, outside].map((d) => fs.rmSync(d, { recursive: true, force: true }));
});

describe.each(transports)('%s reply delivery', (_name, make) => {
  it('sends an image reply that has no text, without a caption', async () => {
    const h = make();

    await h.deliver({ text: null, media: [attachment('a.png')] });

    expect(h.sent).toEqual([{ media: 'a.png' }]);
  });

  it('sends every attachment of a blank-text reply and no text message', async () => {
    const h = make();

    await h.deliver({ text: '  \n ', media: [attachment('a.png'), attachment('b.png')] });

    expect(h.sent).toEqual([{ media: 'a.png' }, { media: 'b.png' }]);
  });

  it('sends a text-only reply as text', async () => {
    const h = make();

    await h.deliver({ text: 'All done' });

    expect(h.sent).toEqual([{ text: 'All done' }]);
  });

  it('sends a file from a sub-folder of the conversation\'s own folder', async () => {
    const h = make();

    await h.deliver({ text: null, media: [attachment('r.pdf', { type: 'document', filePath: path.join(workspace, 'scopes', ALICE, 'reports', 'q1', 'r.pdf') })] });

    expect(h.sent).toEqual([{ media: 'r.pdf' }]);
  });

  it('sends an attachment from the server media store', async () => {
    const h = make();

    await h.deliver({ text: null, media: [attachment(STORE_FILE, { filePath: path.join(stateDir, 'media', STORE_FILE) })] });

    expect(h.sent).toEqual([{ media: 'store.png' }]);
  });

  it('sends structured media once and strips every duplicate markdown reference from the caption', async () => {
    const h = make();

    await h.deliver({ text: '![a](a.png) Done ![again](a.png)', media: [attachment('a.png')] });

    expect(h.sent).toEqual([{ media: 'a.png', caption: 'Done' }]);
  });

  it('never reads a file named only in the text, and sends the remaining prose', async () => {
    const h = make();

    await h.deliver({ text: 'Here it is ![chart](a.png)' });

    expect(h.sent).toEqual([{ text: 'Here it is' }]);
  });

  it('keeps ordinary web links in the text', async () => {
    const h = make();

    await h.deliver({ text: 'Read [the guide](https://example.com/guide.pdf)' });

    expect(h.sent).toEqual([{ text: expect.stringContaining('https://example.com/guide.pdf') }]);
  });

  it('puts the caption on the first attachment that is delivered', async () => {
    const h = make();
    h.failMedia(0);

    await h.deliver({ text: 'Two charts', media: [attachment('a.png'), attachment('b.png')] });

    expect(h.sent).toEqual([{ media: 'b.png', caption: 'Two charts' }]);
  });

  it('sends a short notice when every attachment of a media-only reply fails', async () => {
    const h = make();
    h.failMedia(0);

    await h.deliver({ text: null, media: [attachment('a.png')] });

    expect(h.sent).toEqual([{ text: REPLY_MEDIA_UNDELIVERED_TEXT }]);
  });

  it('falls back to the cleaned prose, without references, when every attachment fails', async () => {
    const h = make();
    h.failMedia(0);

    await h.deliver({ text: 'See the chart\n\n![a](a.png)', media: [attachment('a.png')] });

    expect(h.sent).toEqual([{ text: 'See the chart' }]);
  });

  it('sends the cleaned prose when an Office document fails to send', async () => {
    const h = make();
    h.failMedia(0);

    await h.deliver({ text: 'Budget attached: [budget](scopes/u-alice/media/budget.xlsx)', media: [attachment('budget.xlsx', { type: 'document' })] });

    expect(h.sent).toEqual([{ text: 'Budget attached:' }]);
  });

  it('sends the prose, not the path, when a captioned attachment is refused', async () => {
    const h = make();

    await h.deliver({ text: 'Here you go', media: [attachment('secret.png', { filePath: mediaPath(BOB, 'secret.png') })] });

    expect(h.sent).toEqual([{ text: 'Here you go' }]);
  });

  it('sends the caption text past the caption limit as a follow-up message', async () => {
    const h = make();

    await h.deliver({ text: 'word '.repeat(300).trim(), media: [attachment('a.png')] });

    expect(h.sent.map((s) => ('caption' in s ? s.caption?.length : 'text' in s))).toEqual([1024, true]);
  });

  it('sends nothing for a reply with neither text nor attachments', async () => {
    const h = make();

    await h.deliver({ text: null, media: [] });

    expect(h.sent).toEqual([]);
  });

  it.each<[string, () => MediaAttachment]>([
    ['another user\'s scope', () => attachment('secret.png', { filePath: mediaPath(BOB, 'secret.png') })],
    ['a member\'s private file in a group conversation', () => attachment('a.png', { scope: GROUP, filePath: mediaPath(ALICE, 'a.png') })],
    ['a shared workspace file', () => attachment('shared.png', { filePath: path.join(workspace, 'shared', 'media', 'shared.png') })],
    ['an attachment without a scope', () => attachment('a.png', { scope: null, filePath: mediaPath(ALICE, 'a.png') })],
    ['a scope whose media folder is a symlink', () => attachment('a.png', { scope: CAROL })],
    ['a symlink to another scope\'s file', () => attachment('link.png')],
    ['a media-store file without a server-issued name', () => attachment('plain.png', { filePath: path.join(stateDir, 'media', 'plain.png') })],
    ['a file outside the workspace', () => attachment('x.png', { filePath: path.join(outside, 'x.png') })],
    ['a media-store name that is not a UUIDv4', () => attachment(NOT_V4_STORE_FILE, { scope: null, filePath: path.join(stateDir, 'media', NOT_V4_STORE_FILE) })],
    ['an uppercase media-store name', () => attachment(UPPERCASE_STORE_FILE, { scope: null, filePath: path.join(stateDir, 'media', UPPERCASE_STORE_FILE) })],
    ['a media-store name with extra characters', () => attachment('x', { scope: null, filePath: path.join(stateDir, 'media', `${STORE_FILE}.exe`) })],
    ['a hard-linked file', () => attachment('twice.png')],
    ['a file reached through a sub-folder symlink that points back inside the scope', () => attachment('r.pdf', { type: 'document', filePath: path.join(workspace, 'scopes', ALICE, 'alias', 'q1', 'r.pdf') })],
    ['a file reached through a symlinked sub-folder of the scope', () => attachment('y.pdf', { type: 'document', filePath: path.join(workspace, 'scopes', ALICE, 'linked', 'y.pdf') })],
  ])('refuses %s and sends no file bytes', async (_case, make_) => {
    const h = make();

    await h.deliver({ text: null, media: [make_()] });

    expect(h.sent).toEqual([{ text: REPLY_MEDIA_UNDELIVERED_TEXT }]);
  });

  it('delivers an authorized attachment on scheduled delivery', async () => {
    const h = make();

    await h.deliverScheduled([attachment('a.png')], 'Daily chart');

    expect(h.sent).toEqual([{ media: 'a.png', caption: 'Daily chart' }]);
  });

  it('refuses a foreign file on scheduled delivery and never resolves text references', async () => {
    const h = make();

    await h.deliverScheduled([attachment('secret.png', { filePath: mediaPath(BOB, 'secret.png') })], 'Report ![r](a.png)');

    expect(h.sent).toEqual([{ text: 'Report' }]);
  });
});

describe('Telegram group replies', () => {
  it('threads a media-only reply to the triggering message', async () => {
    const h = telegram('group');

    await h.deliver({ text: null, media: [attachment('a.png')] });

    expect(h.replyTargets).toEqual([{ message_id: 42 }]);
  });

  it('threads the failed attempt and the failure notice to the triggering message', async () => {
    const h = telegram('group');
    h.failMedia(0);

    await h.deliver({ text: null, media: [attachment('a.png')] });

    expect(h.replyTargets).toEqual([{ message_id: 42 }, { message_id: 42 }]);
  });
});

describe('Telegram scheduled delivery', () => {
  it('refuses media without an explicit chat even after another chat was active, sending nothing', async () => {
    const h = telegram();
    h.channel.lastActiveChatId = '999';

    await expect(h.deliverScheduledTo([attachment('a.png')], 'Daily chart', undefined)).rejects.toThrow(/explicit chat/);

    expect(h.sent).toEqual([]);
  });
});

describe('WhatsApp captions', () => {
  it('shows the caption on a document', async () => {
    const h = whatsapp();

    await h.deliver({ text: 'Report', media: [attachment('doc.pdf', { type: 'document' })] });

    expect(h.sent).toEqual([{ media: 'doc.pdf', caption: 'Report' }]);
  });

  it('sends an oversized image as a captioned document', async () => {
    const h = whatsapp();

    await h.deliver({ text: 'Large', media: [attachment('big.png')] });

    expect([Object.keys(h.payloads[0]!).includes('document'), h.payloads[0]!.caption]).toEqual([true, 'Large']);
  });

  it('sends the text after a voice note, which cannot carry a caption', async () => {
    const h = whatsapp();

    await h.deliver({ text: 'Listen to this', media: [attachment('note.ogg', { type: 'voice' })] });

    expect(h.sent).toEqual([{ media: 'note.ogg' }, { text: 'Listen to this' }]);
  });

  it('moves the caption from a voice note to the next image', async () => {
    const h = whatsapp();

    await h.deliver({ text: 'Both', media: [attachment('note.ogg', { type: 'voice' }), attachment('a.png')] });

    expect(h.sent).toEqual([{ media: 'note.ogg' }, { media: 'a.png', caption: 'Both' }]);
  });
});
