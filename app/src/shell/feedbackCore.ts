/** Pure validation, keyboard-guard, and resumable submission helpers for the Feedback dialog. */

export const FEEDBACK_REPO = "JohnnyBoy2001/omp-desktop";
export const FEEDBACK_REPO_URL = `https://github.com/${FEEDBACK_REPO}`;
export const FEEDBACK_MAX_CHARS = 60_000;
export const FEEDBACK_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const FEEDBACK_ACCEPT_ATTR = "image/png,image/jpeg";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const ALLOWED_MIME: Record<string, true> = { "image/png": true, "image/jpeg": true };
const ALLOWED_EXT = /\.(png|jpe?g)$/i;

export function feedbackIssueUrl(issueNumber: number): string {
  return `${FEEDBACK_REPO_URL}/issues/${issueNumber}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(kib < 10 ? 1 : 0)} KiB`;
  const mib = kib / 1024;
  return `${mib.toFixed(mib < 10 ? 2 : 1)} MiB`;
}

export type TextValidation =
  | { ok: true; text: string; length: number }
  | { ok: false; error: string; length: number };

export function validateFeedbackText(raw: string): TextValidation {
  const trimmed = raw.trim();
  const length = trimmed.length;
  if (length === 0) return { ok: false, error: "Enter feedback before sending.", length };
  if (length > FEEDBACK_MAX_CHARS) {
    return {
      ok: false,
      error: `Feedback must be ${FEEDBACK_MAX_CHARS.toLocaleString("en-US")} characters or fewer.`,
      length,
    };
  }
  return { ok: true, text: trimmed, length };
}

export function detectScreenshotMime(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (bytes.byteLength >= PNG_MAGIC.length && PNG_MAGIC.every((b, i) => bytes[i] === b)) {
    return "image/png";
  }
  if (bytes.byteLength >= JPEG_MAGIC.length && JPEG_MAGIC.every((b, i) => bytes[i] === b)) {
    return "image/jpeg";
  }
  return null;
}

export function validateScreenshotMeta(file: { name: string; type: string; size: number }): string | null {
  const label = file.name.trim() || "screenshot";
  if (file.size <= 0) return `"${label}" is empty.`;
  if (file.size > FEEDBACK_MAX_IMAGE_BYTES) {
    return `"${label}" is ${formatByteSize(file.size)} (max 10 MiB per screenshot).`;
  }
  const mime = file.type.trim().toLowerCase();
  if (mime.length > 0) {
    if (!ALLOWED_MIME[mime]) return `"${label}" must be a PNG or JPEG image.`;
  } else if (!ALLOWED_EXT.test(label)) {
    return `"${label}" must be a PNG or JPEG image.`;
  }
  return null;
}

export function validateScreenshotBytes(name: string, bytes: ArrayBuffer): string | null {
  const label = name.trim() || "screenshot";
  if (bytes.byteLength <= 0) return `"${label}" is empty.`;
  if (bytes.byteLength > FEEDBACK_MAX_IMAGE_BYTES) {
    return `"${label}" is ${formatByteSize(bytes.byteLength)} (max 10 MiB per screenshot).`;
  }
  if (detectScreenshotMime(new Uint8Array(bytes)) === null) {
    return `"${label}" is not a valid PNG or JPEG image.`;
  }
  return null;
}

export type FeedbackKeyEvent = {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  keyCode?: number;
};

/** Plain Enter submits; Shift+Enter inserts a newline; IME composition and key-repeat are ignored. */
export function shouldSubmitFeedbackOnKeyDown(event: FeedbackKeyEvent, composing: boolean): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
  if (event.repeat) return false;
  if (composing || event.isComposing || event.keyCode === 229) return false;
  return true;
}

export type FeedbackAttempt = {
  requestId: string;
  issueNumber: number | null;
  uploadedCount: number;
  committedCount: number;
};

export type FeedbackProgress =
  | { phase: "creating" }
  | { phase: "uploading"; issueNumber: number; current: number; total: number };

export type FeedbackSubmissionResult = {
  requestId: string;
  issueNumber: number;
  uploadedCount: number;
};

export type FeedbackSubmissionIO<T> = {
  createRequestId?: () => string;
  createIssue(text: string, requestId: string, count: number): Promise<number>;
  prepareImage(item: T): Promise<ArrayBuffer>;
  itemName(item: T): string;
  uploadScreenshot(issueNumber: number, index: number, requestId: string, bytes: ArrayBuffer): Promise<void>;
};

/**
 * Runs or resumes a feedback submission:
 * - Reuses `attempt.requestId` across retries so an uncertain create failure never creates a duplicate issue.
 * - Skips issue creation when `attempt.issueNumber` is already known and resumes at `uploadedCount + 1`.
 * - Prepares and validates strictly one screenshot ArrayBuffer at a time.
 */
export async function runFeedbackSubmission<T>(params: {
  text: string;
  items: readonly T[];
  attempt: FeedbackAttempt | null;
  io: FeedbackSubmissionIO<T>;
  onAttemptChange(attempt: FeedbackAttempt): void;
  onProgress(progress: FeedbackProgress): void;
}): Promise<FeedbackSubmissionResult> {
  const validated = validateFeedbackText(params.text);
  if (!validated.ok) throw new Error(validated.error);

  const { items, io, onAttemptChange, onProgress } = params;
  let current = params.attempt ?? {
    requestId: io.createRequestId?.() ?? crypto.randomUUID(),
    issueNumber: null,
    uploadedCount: 0,
    committedCount: items.length,
  };
  if (items.length !== current.committedCount) throw new Error("The screenshot list changed. Retry with the original files.");
  if (!params.attempt) onAttemptChange(current);

  let issueNumber = current.issueNumber;
  if (issueNumber === null) {
    onProgress({ phase: "creating" });
    issueNumber = await io.createIssue(validated.text, current.requestId, items.length);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
      throw new Error("Invalid GitHub issue number returned.");
    }
    current = { ...current, issueNumber };
    onAttemptChange(current);
  }

  for (let i = current.uploadedCount; i < items.length; i++) {
    const index = i + 1;
    onProgress({ phase: "uploading", issueNumber, current: index, total: items.length });
    const bytes = await io.prepareImage(items[i]);
    const byteError = validateScreenshotBytes(io.itemName(items[i]), bytes);
    if (byteError) throw new Error(byteError);
    await io.uploadScreenshot(issueNumber, index, current.requestId, bytes);
    current = { ...current, uploadedCount: index };
    onAttemptChange(current);
  }

  return {
    requestId: current.requestId,
    issueNumber,
    uploadedCount: items.length,
  };
}
