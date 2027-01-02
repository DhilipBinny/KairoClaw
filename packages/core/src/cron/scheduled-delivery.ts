/**
 * Delivery of a scheduled (cron) job's output to its configured target.
 *
 * Messaging targets (Telegram, WhatsApp) must name an explicit recipient.
 * The check runs before the outbound policy, and scheduled output never goes
 * to whichever chat was active last: a job without a recipient fails with a
 * configuration error that the scheduler logs on the job.
 */
import type { MediaAttachment } from '@agw/types';
import type { JobDeliverer } from './scheduler.js';
import { SCHEDULED_CHANNEL_NOT_CONNECTED } from '../constants.js';

type MessagingChannel = keyof typeof SCHEDULED_CHANNEL_NOT_CONNECTED;

export interface ScheduledMessagingTarget {
  sendToChat(text: string, to?: string): Promise<void>;
  sendMediaToChat(media: MediaAttachment[], text: string, to?: string): Promise<void>;
}

export interface ScheduledDeliveryDeps {
  checkOutbound(channel: MessagingChannel, to: string): Promise<{ allowed: boolean; reason?: string }>;
  /** The connected channel instance, looked up at delivery time. */
  messaging(channel: MessagingChannel): ScheduledMessagingTarget | undefined;
  broadcastToUser(userId: string, msg: Record<string, unknown>): void;
  broadcastToAdmins(msg: Record<string, unknown>): void;
  warn(data: Record<string, unknown>, msg: string): void;
}

export function missingRecipientError(channel: MessagingChannel): string {
  return `Scheduled delivery to ${channel} needs an explicit recipient (delivery target "to"); `
    + 'scheduled output is never sent to the last active chat. Edit the job to set one.';
}

async function deliverToMessaging(
  deps: ScheduledDeliveryDeps, channel: MessagingChannel, to: string | undefined, text: string, media?: MediaAttachment[],
): Promise<void> {
  const recipient = typeof to === 'string' ? to.trim() : '';
  if (!recipient) throw new Error(missingRecipientError(channel));
  const check = await deps.checkOutbound(channel, recipient);
  if (!check.allowed) throw new Error(`Delivery blocked by outbound policy: ${check.reason}`);
  const target = deps.messaging(channel);
  if (!target) throw new Error(SCHEDULED_CHANNEL_NOT_CONNECTED[channel]);
  if (media && media.length > 0) await target.sendMediaToChat(media, text, recipient);
  else await target.sendToChat(text, recipient);
}

function deliverToWeb(deps: ScheduledDeliveryDeps, text: string, ownerId: string | null | undefined): void {
  // Route to the cron's owner only — never fan a user's scheduled output out
  // to every connected web client (#191). System-owned jobs go to admins.
  const msg = { type: 'cron.delivery', text, ts: Date.now() };
  if (ownerId && ownerId !== 'system' && ownerId !== 'anonymous') deps.broadcastToUser(ownerId, msg);
  else deps.broadcastToAdmins(msg);
}

export function createScheduledDeliverer(deps: ScheduledDeliveryDeps): JobDeliverer {
  return async (text, channel, to, media, ownerId) => {
    if (channel === 'telegram' || channel === 'whatsapp') return deliverToMessaging(deps, channel, to, text, media);
    if (channel === 'web') return deliverToWeb(deps, text, ownerId);
    deps.warn({ channel }, 'Cron delivery skipped: unknown channel');
  };
}
