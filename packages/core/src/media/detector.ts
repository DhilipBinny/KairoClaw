/**
 * Media reference cleanup for reply text sent to messaging channels.
 *
 * Any markdown link or image whose target is not a web (http/https) or
 * mailto link is a local reference: a server path, workspace file (of any
 * type, with or without spaces) or media-store URL the recipient cannot open.
 * It is removed from the text. The text is never used to pick a file from
 * disk; attachments are delivered only from the structured media a tool
 * returned (see channels/reply-media.ts and media/reply-attachment.ts).
 */
import { MARKDOWN_LINK_OR_IMAGE_RE, REPLY_KEPT_LINK_TARGET } from '../constants.js';

function stripIfLocal(match: string, target: string): string {
  return REPLY_KEPT_LINK_TARGET.test(target.trim()) ? match : '';
}

/**
 * Remove every local link and image from the text (each occurrence), keeping
 * ordinary web links, web images and mailto links.
 */
export function stripLocalMediaRefs(text: string): string {
  return text
    .replace(MARKDOWN_LINK_OR_IMAGE_RE, (m: string, target: string) => stripIfLocal(m, target))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
