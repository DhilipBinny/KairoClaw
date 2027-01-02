/**
 * Matching the server's answers to the chat messages this client sent.
 *
 * Each send carries a `clientMsgId`, kept on its optimistic bubble until the
 * server answers. The server echoes it on `chat.ack` (a run started) or on a
 * generic `error` frame when it refuses the send before any run. Frames
 * without a matching id belong to something else and change nothing here, so
 * one send's refusal never removes another bubble or touches an active run.
 */
import { CLIENT_MSG_ID_BYTES, SEND_FAILED_FALLBACK } from './constants';

export interface SendBubble {
  id: string;
  /** Set while the server has not yet answered this send. */
  clientMsgId?: string;
}

/** A new correlation id; uses getRandomValues, which also works over plain http. */
export function newClientMsgId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CLIENT_MSG_ID_BYTES));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The reason carried by a socket `error` frame (`error` or `message`). */
export function socketErrorText(frame: Record<string, unknown>): string {
  if (typeof frame.error === 'string' && frame.error) return frame.error;
  if (typeof frame.message === 'string' && frame.message) return frame.message;
  return SEND_FAILED_FALLBACK;
}

function frameId(frame: Record<string, unknown>): string | null {
  return typeof frame.clientMsgId === 'string' && frame.clientMsgId ? frame.clientMsgId : null;
}

/** After `chat.ack`: the acknowledged bubble stays and no longer awaits an answer. */
export function acknowledgeSend<T extends SendBubble>(messages: T[], frame: Record<string, unknown>): T[] {
  const id = frameId(frame);
  if (!id || !messages.some((m) => m.clientMsgId === id)) return messages;
  return messages.map((m) => (m.clientMsgId === id ? { ...m, clientMsgId: undefined } : m));
}

/**
 * After a generic `error` frame: the refused bubble is removed (the server
 * stored nothing) and the reason returned. Null when the frame answers no
 * pending send of this view.
 */
export function refuseSend<T extends SendBubble>(messages: T[], frame: Record<string, unknown>): { messages: T[]; error: string } | null {
  const id = frameId(frame);
  if (!id || !messages.some((m) => m.clientMsgId === id)) return null;
  return { messages: messages.filter((m) => m.clientMsgId !== id), error: socketErrorText(frame) };
}

/**
 * The error banner once a run is acknowledged. A new run clears a run error,
 * but a refusal of another send stays until the user sends again or dismisses it.
 */
export function errorAfterAck(error: string | null, fromRefusal: boolean): string | null {
  return fromRefusal ? error : null;
}
