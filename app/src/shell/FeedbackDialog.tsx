/** Public GitHub feedback dialog: free-text report + unlimited PNG/JPEG screenshots with resumable uploads. */
import { CheckCircle2, ExternalLink, ImagePlus, Info, LoaderCircle, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { feedbackCreate, feedbackScreenshot, inTauri } from "../host/platform";
import { openExternal } from "../session/links";
import { closeModal, describeError } from "../state";
import {
  FEEDBACK_ACCEPT_ATTR, FEEDBACK_MAX_CHARS, FEEDBACK_REPO, detectScreenshotMime, feedbackIssueUrl,
  formatByteSize, runFeedbackSubmission, shouldSubmitFeedbackOnKeyDown, validateScreenshotMeta,
  type FeedbackAttempt, type FeedbackProgress, type FeedbackSubmissionResult,
} from "./feedbackCore";
import { Modal } from "./Modal";

function Preview({ file, remove }: { file: File; remove?: () => void }) {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <div className="fb-preview" title={file.name}>
      <img ref={image} alt={file.name} loading="lazy" />
      {remove && (
        <button type="button" className="fb-preview-remove" aria-label={`Remove ${file.name}`} onClick={remove}>
          <X size={13} />
        </button>
      )}
      <div className="fb-preview-meta">
        <span className="fb-preview-name">{file.name}</span>
        <span className="fb-preview-size">{formatByteSize(file.size)}</span>
      </div>
    </div>
  );
}

export function FeedbackDialog({ onPreviewClose }: { onPreviewClose?: () => void }) {
  const preview = !!onPreviewClose;
  const onClose = onPreviewClose ?? closeModal;
  const [text, setText] = useState(preview ? "When I resize the window, the last line of my message disappears." : "");
  const [screenshots, setScreenshots] = useState<{ file: File; id: number }[]>([]);
  const [checking, setChecking] = useState(0);
  const [attempt, setAttempt] = useState<FeedbackAttempt | null>(null);
  const [progress, setProgress] = useState<FeedbackProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FeedbackSubmissionResult | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const nextId = useRef(0);
  const sending = useRef(false);
  // A timeout need not mean GitHub rejected the report. A retry must send the very same draft.
  const locked = preview || attempt !== null;
  const canSubmit = !preview && inTauri && !progress && !checking && !!text.trim();

  async function addFiles(files: File[]) {
    if (locked || !files.length) return;
    setChecking(n => n + 1);
    const accepted: typeof screenshots = [];
    let warning = null;
    for (const file of files) {
      const problem = validateScreenshotMeta(file);
      if (problem) {
        warning = problem;
        continue;
      }
      try {
        const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        if (detectScreenshotMime(header)) accepted.push({ file, id: ++nextId.current });
        else warning = `${file.name} is not a PNG or JPEG.`;
      } catch {
        warning = `Could not read ${file.name}.`;
      }
    }
    if (accepted.length) setScreenshots(current => [...current, ...accepted]);
    setError(warning);
    setChecking(n => n - 1);
  }

  async function submit() {
    if (sending.current || !canSubmit) return;
    sending.current = true;
    setError(null);
    try {
      setResult(await runFeedbackSubmission({
        text, items: screenshots, attempt,
        io: {
          createIssue: feedbackCreate,
          prepareImage: ({ file }) => file.arrayBuffer(),
          itemName: ({ file }) => file.name,
          uploadScreenshot: feedbackScreenshot,
        },
        onAttemptChange: setAttempt,
        onProgress: setProgress,
      }));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setProgress(null);
      sending.current = false;
    }
  }

  if (result) {
    return (
      <Modal title="Feedback sent" onClose={closeModal} footer={
        <button type="button" className="btn btn-primary" onClick={closeModal}>Done</button>
      }>
        <div className="fb-form" role="status">
          <div className="fb-row">
            <CheckCircle2 size={20} className="fb-success" />
            Published to {FEEDBACK_REPO}{result.uploadedCount > 0 && ` with ${result.uploadedCount} screenshot${result.uploadedCount === 1 ? "" : "s"}`}.
          </div>
          <button type="button" className="btn fb-issue-link" onClick={() => openExternal(feedbackIssueUrl(result.issueNumber))}>
            Open issue #{result.issueNumber} <ExternalLink size={14} />
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={preview ? "Send feedback — preview only" : "Send feedback"} width={560} onClose={onClose} closeDisabled={!!progress} footer={
      <>
        <button type="button" className="btn" disabled={!!progress} onClick={onClose}>{locked ? "Close" : "Cancel"}</button>
        <button type="button" className="btn btn-primary" disabled={!canSubmit} onClick={submit}>
          {progress ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
          {progress ? "Sending…" : attempt?.issueNumber ? "Retry upload" : attempt ? "Retry" : "Send feedback"}
        </button>
      </>
    }>
      <div className="fb-form">
        <div className="fb-disclosure">
          <Info size={16} className="fb-disclosure-icon" />
          <div>
            <strong>Public GitHub issue</strong> in {FEEDBACK_REPO}.<br />
            Remove secrets and private information before sending. Sign in with <code>gh</code>.
          </div>
        </div>
        <div className="fb-field-head">
          <label htmlFor="feedback-text">What happened or what would you like to see?</label>
          <span className="fb-hint">{text.length.toLocaleString()} / {FEEDBACK_MAX_CHARS.toLocaleString()}</span>
        </div>
        <textarea
          id="feedback-text" className="field fb-textarea" rows={6} maxLength={FEEDBACK_MAX_CHARS}
          value={text} disabled={locked} onChange={e => setText(e.target.value)}
          placeholder="Tell us about a bug, idea, or improvement…"
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={e => {
            if (shouldSubmitFeedbackOnKeyDown(e.nativeEvent, composing.current)) {
              e.preventDefault();
              void submit();
            }
          }}
          onPaste={e => {
            const files = [...e.clipboardData.files].filter(file => file.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              void addFiles(files);
            }
          }}
        />
        <div className="fb-hint">Enter to send · Shift+Enter for a new line</div>
        <div className="fb-row">
          <input ref={picker} type="file" hidden multiple accept={FEEDBACK_ACCEPT_ATTR} disabled={locked}
            onChange={e => {
              void addFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <button type="button" className="btn" disabled={locked} onClick={() => picker.current?.click()}>
            <ImagePlus size={14} /> Add screenshots
          </button>
          <span className="fb-hint">Paste or select PNGs or JPEGs · 10 MiB each</span>
        </div>
        {screenshots.length > 0 && (
          <>
            <div className="fb-previews">
              {screenshots.map(({ id, file }) => (
                <Preview key={id} file={file} remove={locked ? undefined : () => setScreenshots(list => list.filter(s => s.id !== id))} />
              ))}
            </div>
            <div className="fb-hint">{screenshots.length} attached. Without repository write access, Git and gh share your screenshots through publicly linked Gists on your account.</div>
          </>
        )}
        {checking > 0 && <div role="status">Checking screenshots…</div>}
        {progress && <div role="status">{progress.phase === "creating" ? "Creating issue…" : `Uploading screenshot ${progress.current} of ${progress.total}…`}</div>}
        {!progress && attempt?.issueNumber && (
          <div role="status">
            Issue <button type="button" className="fb-inline-link" onClick={() => openExternal(feedbackIssueUrl(attempt.issueNumber!))}>#{attempt.issueNumber}</button> exists.
            {` ${attempt.uploadedCount} of ${screenshots.length} uploaded. Retry here before closing.`}
          </div>
        )}
        {!preview && (error || !inTauri) && <div className="fb-error" role="alert">{error ?? "Sending feedback requires OMP Desktop."}</div>}
      </div>
    </Modal>
  );
}
