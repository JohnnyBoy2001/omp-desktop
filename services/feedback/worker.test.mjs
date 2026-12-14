import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { approved, snapshot } from '../../scripts/feedback/queue.mjs';

const origin = 'https://intake.example';
const api = 'https://api.github.com/repos/JohnnyBoy2001/omp-desktop/issues';
const png = readFileSync(new URL('../../app/src-tauri/icons/32x32.png', import.meta.url));
const data = { text: 'Resize breaks the layout\n```\n@someone closes #4', requestId: randomUUID(), count: 2 };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Run the real Worker and SQLite object. Capture only outbound GitHub calls, never use a live account.
function intake(t, { configured = true, status = 201 } = {}) {
	const posts = [];
	const worker = new Miniflare(convertV4MiniflareOptions({
		cf: false,
		modules: true, compatibilityDate: '2026-11-01', scriptPath: fileURLToPath(new URL('./worker.mjs', import.meta.url)),
		durableObjects: { INBOX: { className: 'Inbox', useSQLite: true } },
		bindings: configured ? { GITHUB_ISSUES_TOKEN: 'test-only' } : {},
		outboundService: async request => {
			assert.equal(request.headers.get('authorization'), 'Bearer test-only');
			assert.equal(request.method, 'POST');
			const payload = await request.json();
			posts.push({ url: request.url, payload });
			return Response.json({ number: 42, id: posts.length }, { status });
		},
	}));
	t.after(() => worker.dispose());
	const create = (changes = {}) => worker.dispatchFetch(`${origin}/v2/reports`, {
		method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1' }, body: JSON.stringify({ ...data, ...changes }),
	});
	const image = (index, bytes = png, id = data.requestId, issue = 42) => worker.dispatchFetch(`${origin}/v2/screenshots`, {
		method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.1', 'x-feedback-id': id, 'x-feedback-index': `${index}`, 'x-feedback-issue': `${issue}` }, body: bytes,
	});
	return { posts, worker, create, image };
}

test('public issue and screenshots stay anonymous, immutable and approval-gated across retries', async t => {
	const { create, image, posts, worker } = intake(t);
	const result = await create({ login: 'private', email: 'person@example.com', repo: 'other' });
	assert.equal(result.status, 200);
	assert.deepEqual(await result.json(), { number: 42 });
	assert.equal((await create()).status, 200);
	assert.equal((await create({ text: 'changed' })).status, 409);
	assert.equal(posts.length, 1);
	assert.equal(posts[0].url, api);
	const user = { id: 9, type: 'User', login: 'maintainer' };
	const issue = { ...posts[0].payload, number: 42, state: 'open', user };
	assert.ok(!issue.body.includes(data.requestId));
	assert.ok(!issue.body.includes('person@example.com'));
	assert.ok(issue.body.includes(`\n\n\u0060\u0060\u0060\u0060\n${data.text}\n\u0060\u0060\u0060\u0060\n`));
	assert.equal(snapshot(issue, []), null);
	assert.equal((await image(1)).status, 200);
	assert.equal((await image(1)).status, 200);
	assert.equal((await image(2)).status, 200);
	assert.equal(posts.length, 3);
	const comments = posts.slice(1).map(({ url, payload }, i) => {
		assert.equal(url, `${api}/42/comments`);
		assert.ok(payload.body.includes(`${origin}/images/${digest(png)}`));
		return { ...payload, id: i + 1, user };
	});
	const item = snapshot(issue, comments);
	assert.equal(approved(item, comments, () => true), false);
	const response = await worker.dispatchFetch(`${origin}/images/${digest(png)}`);
	assert.equal(response.headers.get('content-type'), 'image/png');
	assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
});

test('unknown, changed, out-of-range and foreign uploads never add comments', async t => {
	const { create, image, posts } = intake(t);
	assert.equal((await image(1)).status, 403);
	assert.equal((await create()).status, 200);
	assert.equal((await image(3)).status, 403);
	assert.equal((await image(1, png, randomUUID())).status, 403);
	assert.equal((await image(1, png, data.requestId, 43)).status, 403);
	assert.equal((await image(1, Buffer.from('<svg/>'))).status, 415);
	assert.equal((await image(1, Buffer.alloc(10 * 1024 * 1024 + 1))).status, 413);
	assert.equal((await image(1)).status, 200);
	const changed = Buffer.from(png);
	changed[22] ^= 1;
	assert.equal((await image(1, changed)).status, 409);
	assert.equal(posts.length, 2);
});

test('blank, malformed and oversized text are rejected and the sixth report is throttled', async t => {
	const { create, posts } = intake(t);
	for (const changes of [{ text: ' ' }, { count: -1 }, { requestId: '' }, { text: 'x'.repeat(60_001) }]) {
		assert.equal((await create(changes)).status, 400);
	}
	for (let i = 0; i < 5; i++) assert.equal((await create({ count: 0, requestId: randomUUID() })).status, 200);
	assert.equal((await create()).status, 429);
	assert.equal(posts.length, 5);
});

test('missing service configuration cannot accept uploads or post issues', async t => {
	const { create, image, posts } = intake(t, { configured: false });
	assert.equal((await create()).status, 503);
	assert.equal((await image(1)).status, 503);
	assert.equal(posts.length, 0);
});

test('a lost GitHub acknowledgement cannot trigger a second write', async t => {
	const { create, posts } = intake(t, { status: 502 });
	assert.equal((await create()).status, 502);
	assert.equal((await create()).status, 503);
	assert.equal(posts.length, 1);
});
