/**
 * Files attached to the chat composer, as plain state transitions.
 *
 * Each selected file gets a stable id and an attempt number when it is added,
 * so an upload finishing late (after the file was removed, retried or the
 * list changed) can never land on another chip. Same-name files stay distinct.
 */

export type AttachmentStatus = 'uploading' | 'ready' | 'failed';

export interface Attachment {
  id: string;
  /** Bumped on retry; only the latest attempt's result counts. */
  attempt: number;
  name: string;
  /** Kept while an upload may still be needed (first try or retry). */
  file?: File;
  status: AttachmentStatus;
  error?: string;
  /** Server reference once uploaded. */
  path?: string;
  /** Size and kind as picked, for early limit hints (the server checks the real bytes). */
  size?: number;
  isImage?: boolean;
}

/** One upload to run: which entry, which attempt, which bytes. */
export interface UploadJob {
  id: string;
  attempt: number;
  file: File;
}

/** Limits the server announced for one message. */
export interface ComposerLimits {
  textMaxChars: number;
  attachmentsMax: number;
  imagesMax?: number;
  imageMaxBytes?: number;
  imageBytesTotalMax?: number;
}

let counter = 0;
function nextId(): string {
  counter += 1;
  return `att-${Date.now().toString(36)}-${counter}`;
}

/** Add a selection in order, all at once, each as a new upload. */
export function addFiles(list: Attachment[], files: File[]): { list: Attachment[]; jobs: UploadJob[] } {
  const added = files.map((file) => ({
    id: nextId(), attempt: 1, name: file.name, file, status: 'uploading' as const,
    size: file.size, isImage: file.type.startsWith('image/'),
  }));
  return { list: [...list, ...added], jobs: added.map(({ id, attempt, file }) => ({ id, attempt, file })) };
}

function update(list: Attachment[], job: { id: string; attempt: number }, change: Partial<Attachment>): Attachment[] {
  return list.map((a) => (a.id === job.id && a.attempt === job.attempt && a.status === 'uploading' ? { ...a, ...change } : a));
}

/** Record an upload's result, only for the entry and attempt it was started for. */
export function completeUpload(list: Attachment[], job: { id: string; attempt: number }, path: string): Attachment[] {
  return update(list, job, { status: 'ready', path, file: undefined, error: undefined });
}

export function failUpload(list: Attachment[], job: { id: string; attempt: number }, error: string): Attachment[] {
  return update(list, job, { status: 'failed', error });
}

export function removeAttachment(list: Attachment[], id: string): Attachment[] {
  return list.filter((a) => a.id !== id);
}

/** Upload a failed file again; null when its bytes are no longer at hand. */
export function retryAttachment(list: Attachment[], id: string): { list: Attachment[]; job: UploadJob } | null {
  const entry = list.find((a) => a.id === id);
  if (!entry || entry.status !== 'failed' || !entry.file) return null;
  const attempt = entry.attempt + 1;
  const next = list.map((a) => (a.id === id ? { ...a, attempt, status: 'uploading' as const, error: undefined } : a));
  return { list: next, job: { id, attempt, file: entry.file } };
}

/** Uploaded files, in the order the user attached them. */
export function readyFiles(list: Attachment[]): Array<{ path: string; name: string }> {
  return list.filter((a) => a.status === 'ready' && a.path).map((a) => ({ path: a.path!, name: a.name }));
}

/** Chips rebuilt from a returned draft; files the server named as unusable show its reason. */
export function fromDraft(
  files: Array<{ path: string; name: string }>,
  rejected: Array<{ index: number; reason: string }> = [],
  meta: Array<{ size?: number; isImage?: boolean }> = [],
): Attachment[] {
  const reasons = new Map(rejected.map((r) => [r.index, r.reason]));
  return files.map((f, index) => {
    const reason = reasons.get(index);
    const base = { id: nextId(), attempt: 1, name: f.name, ...meta[index] };
    return reason === undefined
      ? { ...base, path: f.path, status: 'ready' as const }
      : { ...base, status: 'failed' as const, error: reason };
  });
}

/** Picked size and kind of the ready files, in the order `readyFiles` sends them. */
export function readyFileMeta(list: Attachment[]): Array<{ size?: number; isImage?: boolean }> {
  return list.filter((a) => a.status === 'ready' && a.path).map((a) => ({ size: a.size, isImage: a.isImage }));
}

/** Messages for the reasons a composer can't send yet. */
export interface ComposerMessages {
  uploading: string;
  failed: string;
  tooMany: (max: number) => string;
  tooLong: (max: number) => string;
  images: string;
}

/**
 * Why the composer's contents can't be sent, or null when they can. Empty
 * contents return '' (nothing to say, nothing to send).
 */
export function composerBlock(
  text: string,
  list: Attachment[],
  limits: ComposerLimits | null,
  messages: ComposerMessages,
): string | null {
  if (list.some((a) => a.status === 'uploading')) return messages.uploading;
  if (list.some((a) => a.status === 'failed')) return messages.failed;
  if (!text.trim() && readyFiles(list).length === 0) return '';
  if (limits && list.length > limits.attachmentsMax) return messages.tooMany(limits.attachmentsMax);
  if (limits && text.trim().length > limits.textMaxChars) return messages.tooLong(limits.textMaxChars);
  if (limits && exceedsImageLimits(list, limits)) return messages.images;
  return null;
}

/** Early hint only: the picked images are more, or larger, than one message sends. */
function exceedsImageLimits(list: Attachment[], limits: ComposerLimits): boolean {
  const images = list.filter((a) => a.isImage);
  const bytes = images.reduce((sum, a) => sum + (a.size ?? 0), 0);
  if (limits.imagesMax !== undefined && images.length > limits.imagesMax) return true;
  if (limits.imageMaxBytes !== undefined && images.some((a) => (a.size ?? 0) > limits.imageMaxBytes!)) return true;
  return limits.imageBytesTotalMax !== undefined && bytes > limits.imageBytesTotalMax;
}
