import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FEEDBACK_MAX_CHARS,
  FEEDBACK_MAX_IMAGE_BYTES,
  detectScreenshotMime,
  feedbackIssueUrl,
  runFeedbackSubmission,
  shouldSubmitFeedbackOnKeyDown,
  validateFeedbackText,
  validateScreenshotBytes,
  validateScreenshotMeta,
  type FeedbackAttempt,
  type FeedbackProgress,
} from "./feedbackCore.ts";

function makePngBytes(extra = 0): ArrayBuffer {
  const buf = new Uint8Array(8 + extra);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return buf.buffer;
}

function makeJpegBytes(extra = 0): ArrayBuffer {
  const buf = new Uint8Array(3 + extra);
  buf.set([0xff, 0xd8, 0xff]);
  return buf.buffer;
}

describe("feedbackCore validation", () => {
  it("enforces non-empty text and the 60,000-character limit", () => {
    assert.equal(validateFeedbackText("   \n\t  ").ok, false);
    const exact = validateFeedbackText("a".repeat(FEEDBACK_MAX_CHARS));
    assert.equal(exact.ok, true);
    const over = validateFeedbackText("a".repeat(FEEDBACK_MAX_CHARS + 1));
    assert.equal(over.ok, false);
  });

  it("validates PNG/JPEG MIME, fallback extension, empty files, and 10 MiB cap", () => {
    assert.equal(validateScreenshotMeta({ name: "a.png", type: "image/png", size: 128 }), null);
    assert.equal(validateScreenshotMeta({ name: "b.jpg", type: "image/jpeg", size: FEEDBACK_MAX_IMAGE_BYTES }), null);
    assert.equal(validateScreenshotMeta({ name: "c.jpeg", type: "", size: 64 }), null);
    assert.notEqual(validateScreenshotMeta({ name: "empty.png", type: "image/png", size: 0 }), null);
    assert.notEqual(
      validateScreenshotMeta({ name: "huge.png", type: "image/png", size: FEEDBACK_MAX_IMAGE_BYTES + 1 }),
      null,
    );
    assert.notEqual(validateScreenshotMeta({ name: "anim.gif", type: "image/gif", size: 64 }), null);
    assert.notEqual(validateScreenshotMeta({ name: "doc.webp", type: "", size: 64 }), null);
  });

  it("detects PNG and JPEG magic bytes and rejects spoofed payloads", () => {
    assert.equal(detectScreenshotMime(new Uint8Array(makePngBytes())), "image/png");
    assert.equal(detectScreenshotMime(new Uint8Array(makeJpegBytes())), "image/jpeg");
    assert.equal(detectScreenshotMime(new Uint8Array([0x47, 0x49, 0x46, 0x38])), null);
    assert.equal(validateScreenshotBytes("ok.png", makePngBytes()), null);
    assert.notEqual(validateScreenshotBytes("fake.png", new Uint8Array([1, 2, 3, 4]).buffer), null);
    assert.notEqual(validateScreenshotBytes("empty.jpg", new ArrayBuffer(0)), null);
  });

  it("builds fixed repository issue URLs", () => {
    assert.equal(feedbackIssueUrl(42), "https://github.com/JohnnyBoy2001/omp-desktop/issues/42");
  });
});

describe("shouldSubmitFeedbackOnKeyDown", () => {
  const base = {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 13,
  };

  it("submits on plain Enter only, guarding Shift+Enter, IME, repeat, and modifiers", () => {
    assert.equal(shouldSubmitFeedbackOnKeyDown(base, false), true);
    assert.equal(shouldSubmitFeedbackOnKeyDown({ ...base, shiftKey: true }, false), false);
    assert.equal(shouldSubmitFeedbackOnKeyDown({ ...base, repeat: true }, false), false);
    assert.equal(shouldSubmitFeedbackOnKeyDown({ ...base, isComposing: true }, false), false);
    assert.equal(shouldSubmitFeedbackOnKeyDown({ ...base, keyCode: 229 }, false), false);
    assert.equal(shouldSubmitFeedbackOnKeyDown(base, true), false);
    assert.equal(shouldSubmitFeedbackOnKeyDown({ ...base, ctrlKey: true }, false), false);
    assert.equal(shouldSubmitFeedbackOnKeyDown({ ...base, key: "Escape" }, false), false);
  });
});

describe("runFeedbackSubmission", () => {
  it("reuses requestId when issue creation fails so retries cannot duplicate issues", async () => {
    const seenIds: string[] = [];
    let attempt: FeedbackAttempt | null = null;
    let calls = 0;

    const io = {
      createRequestId: () => "11111111-2222-4333-8444-555555555555",
      async createIssue(_text: string, requestId: string, _count: number) {
        seenIds.push(requestId);
        calls++;
        if (calls === 1) throw new Error("network timeout after create");
        return 77;
      },
      async prepareImage() {
        return makePngBytes();
      },
      itemName: () => "shot.png",
      async uploadScreenshot() {},
    };

    await assert.rejects(
      () =>
        runFeedbackSubmission({
          text: "Bug report",
          items: [],
          attempt,
          io,
          onAttemptChange: (next) => {
            attempt = next;
          },
          onProgress: () => {},
        }),
      /network timeout/,
    );

    assert.ok(attempt);
    assert.equal((attempt as FeedbackAttempt).requestId, "11111111-2222-4333-8444-555555555555");
    assert.equal((attempt as FeedbackAttempt).issueNumber, null);

    const result = await runFeedbackSubmission({
      text: "Bug report",
      items: [],
      attempt,
      io,
      onAttemptChange: (next) => {
        attempt = next;
      },
      onProgress: () => {},
    });

    assert.equal(result.issueNumber, 77);
    assert.deepEqual(seenIds, [
      "11111111-2222-4333-8444-555555555555",
      "11111111-2222-4333-8444-555555555555",
    ]);
  });

  it("uploads sequentially one image at a time and resumes partial uploads without recreating the issue", async () => {
    const events: string[] = [];
    const progress: FeedbackProgress[] = [];
    let attempt: FeedbackAttempt | null = null;
    let createCalls = 0;
    let failSecondOnce = true;

    const items = [
      { name: "one.png", bytes: makePngBytes(4) },
      { name: "two.jpg", bytes: makeJpegBytes(4) },
      { name: "three.png", bytes: makePngBytes(8) },
    ];

    const io = {
      createRequestId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      async createIssue(_text: string, _requestId: string, count: number) {
        createCalls++;
        events.push(`create:${count}`);
        return 105;
      },
      async prepareImage(item: { name: string; bytes: ArrayBuffer }) {
        events.push(`prepare:${item.name}`);
        return item.bytes;
      },
      itemName: (item: { name: string }) => item.name,
      async uploadScreenshot(issueNumber: number, index: number, requestId: string) {
        events.push(`upload:${issueNumber}:${index}:${requestId}`);
        if (index === 2 && failSecondOnce) {
          failSecondOnce = false;
          throw new Error("screenshot upload failed");
        }
      },
    };

    await assert.rejects(
      () =>
        runFeedbackSubmission({
          text: "With screenshots",
          items,
          attempt,
          io,
          onAttemptChange: (next) => {
            attempt = next;
          },
          onProgress: (p) => progress.push(p),
        }),
      /screenshot upload failed/,
    );

    assert.equal(createCalls, 1);
    assert.deepEqual(attempt, {
      requestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      issueNumber: 105,
      uploadedCount: 1,
      committedCount: 3,
    });
    // Third image was never prepared while second failed.
    assert.deepEqual(events, [
      "create:3",
      "prepare:one.png",
      "upload:105:1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "prepare:two.jpg",
      "upload:105:2:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    ]);

    const result = await runFeedbackSubmission({
      text: "With screenshots",
      items,
      attempt,
      io,
      onAttemptChange: (next) => {
        attempt = next;
      },
      onProgress: (p) => progress.push(p),
    });

    assert.equal(createCalls, 1);
    assert.deepEqual(result, {
      requestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      issueNumber: 105,
      uploadedCount: 3,
    });
    assert.deepEqual(events.slice(5), [
      "prepare:two.jpg",
      "upload:105:2:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "prepare:three.png",
      "upload:105:3:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    ]);
  });
});
