/**
 * Prompt injection screening for one complete web chat turn.
 *
 * File previews and notices are placed before the user's text, so they are
 * model input just like the text. The whole combined payload is screened in a
 * single pass: a blocking pattern anywhere rejects the turn, and warnings wrap
 * the entire payload once.
 */
import { sanitizeInput, detectPromptInjection, prefixInjectionWarning, type InjectionResult } from '@agw/security';
import { WEBCHAT_NOTE_SEPARATOR } from '../constants.js';
import { prepareWebchatMedia, type WebchatImage, type WebchatMedia } from './webchat-uploads.js';

/** Files the message could not use, for the caller to refuse before screening matters. */
type Rejected = WebchatMedia['rejected'];

export type ScreenedWebTurn =
  | { blocked: true; injection: InjectionResult; rejected: Rejected }
  | { blocked: false; injection: InjectionResult; text: string; images: WebchatImage[]; rejected: Rejected };

/**
 * Notes and the already sanitized user text, joined in order and screened as
 * one string. Each note is sanitized with its own length as the bound, so no
 * note is cut and the user's question is never truncated away.
 */
export function screenWebText(notes: string[], userText: string): { injection: InjectionResult; text: string } {
  const cleanNotes = notes.map((note) => sanitizeInput(note, note.length));
  const combined = [...cleanNotes, userText].join(WEBCHAT_NOTE_SEPARATOR);
  const injection = detectPromptInjection(combined);
  const text = injection.suspicious ? prefixInjectionWarning(combined, injection.patterns) : combined;
  return { injection, text };
}

/**
 * Prepare a web chat turn for the runner: load the sender's media, then screen
 * the previews together with the sanitized user text. Images are returned
 * separately and are not scanned as text.
 */
export async function prepareScreenedWebTurn(
  workspace: string,
  userId: string | null,
  userText: string,
  rawImages: unknown,
  rawFiles: unknown,
): Promise<ScreenedWebTurn> {
  const media = await prepareWebchatMedia(workspace, userId, rawImages, rawFiles);
  const { injection, text } = screenWebText(media.notes, userText);
  if (injection.maxSeverity === 'block') return { blocked: true, injection, rejected: media.rejected };
  return { blocked: false, injection, text, images: media.images, rejected: media.rejected };
}
