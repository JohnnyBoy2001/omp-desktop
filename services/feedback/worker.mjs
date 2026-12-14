import { DurableObject } from 'cloudflare:workers';

const issues = 'https://api.github.com/repos/JohnnyBoy2001/omp-desktop/issues';
const requestId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const imagePath = /^\/images\/([0-9a-f]{64})$/;
const MiB = 1024 * 1024;
const encoder = new TextEncoder();

function fail(status) {
	return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function sha256(value) {
	const data = typeof value === 'string' ? encoder.encode(value) : value;
	return new Uint8Array(await crypto.subtle.digest('SHA-256', data)).toHex();
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === '/health' && request.method === 'GET') {
			return new Response(null, { status: env.GITHUB_ISSUES_TOKEN ? 204 : 503 });
		}
		if (request.method === 'POST') {
			if (!env.GITHUB_ISSUES_TOKEN) return fail(503);
			if (url.pathname !== '/v2/reports' && url.pathname !== '/v2/screenshots') return fail(404);
			const length = Number(request.headers.get('Content-Length'));
			if (!length || length > (url.pathname === '/v2/reports' ? 400_000 : 10 * MiB)) {
				// Let a client already sending bytes receive the 413 instead of a connection reset.
				if (length) await request.body?.pipeTo(new WritableStream());
				return fail(413);
			}
		} else if (request.method !== 'GET' || !imagePath.test(url.pathname)) return fail(404);
		// All writes and quotas share a single SQLite-backed object. No caller-supplied routing.
		return env.INBOX.getByName('desktop').fetch(request);
	},
};

export class Inbox extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.db = ctx.storage.kv;
		this.sql = ctx.storage.sql;
		this.sql.exec('CREATE TABLE IF NOT EXISTS quotas (bucket TEXT PRIMARY KEY, expires INTEGER, reports INTEGER, images INTEGER, bytes INTEGER)');
	}

	// Only a rotating digest is retained for the current hourly window. Global caps bound
	// GitHub writes and keep the free account from accepting unbounded media storage.
	async allow(request, size) {
		const hour = Math.floor(Date.now() / 3_600_000);
		const day = Math.floor(hour / 24);
		const ip = request.headers.get('CF-Connecting-IP');
		if (!ip) return false;
		const bucket = await sha256(`${hour}:${ip}`);
		this.sql.exec('DELETE FROM quotas WHERE expires <= ?', hour);
		const limits = [[bucket, hour + 1, 5, 100, 100 * MiB], [`day:${day}`, (day + 1) * 24, 60, 400, 256 * MiB]];
		for (const [key, , reports, images, bytes] of limits) {
			const [used] = this.sql.exec('SELECT * FROM quotas WHERE bucket = ?', key);
			if (used && (size ? used.images >= images || used.bytes + size > bytes : used.reports >= reports)) return false;
		}
		for (const [key, expiry] of limits) {
			this.sql.exec(`INSERT INTO quotas VALUES (?, ?, ?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET
				reports=reports+excluded.reports, images=images+excluded.images, bytes=bytes+excluded.bytes`,
				key, expiry, size ? 0 : 1, size ? 1 : 0, size);
		}
		return true;
	}

	async github(path, payload) {
		return fetch(issues + path, {
			method: payload ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000),
			headers: { Authorization: `Bearer ${this.env.GITHUB_ISSUES_TOKEN}`, 'User-Agent': 'OMP-Desktop-Feedback',
				Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
			body: payload && JSON.stringify(payload),
		});
	}

	// Record an in-flight write before network I/O. An interrupted POST is never automatically
	// replayed: look for its private-to-public digest and exact body on GitHub instead.
	async publish(key, fingerprint, path, payload, attributes) {
		const existing = this.db.get(key);
		if (existing && existing.fingerprint !== fingerprint) return fail(409);
		if (existing?.number) return Response.json({ number: existing.number });
		let result;
		if (existing) {
			if (Date.now() - existing.started < 15_000) return fail(503);
			const response = await this.github(path ? `${path}?per_page=100` : '?state=all&per_page=100');
			if (!response.ok) return fail(502);
			result = (await response.json()).find(entry => !entry.pull_request && entry.body === payload.body);
			if (!result) return fail(503);
		} else {
			this.db.put(key, { fingerprint, started: Date.now() });
			const response = await this.github(path, payload);
			if (response.status >= 400 && response.status < 500 && response.status !== 408) {
				this.db.delete(key);
				return fail(response.status === 429 ? 429 : 502);
			}
			if (response.status !== 201) return fail(502);
			result = await response.json();
		}
		const number = path ? result.id : result.number;
		if (!Number.isSafeInteger(number) || number <= 0) return fail(502);
		this.db.put(key, { ...attributes, fingerprint, number });
		return Response.json({ number });
	}

	async report(request) {
		if (request.headers.get('Content-Type') !== 'application/json') return fail(415);
		const data = await request.json().catch(() => null);
		if (!data || typeof data.requestId !== 'string' || !requestId.test(data.requestId) || typeof data.text !== 'string'
			|| !Number.isSafeInteger(data.count) || data.count < 0) return fail(400);
		const text = data.text.trim().replace(/\r\n?/g, '\n');
		if (!text || text.length > 60_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return fail(400);
		const id = await sha256(data.requestId);
		const key = `report:${id}`;
		const fingerprint = await sha256(`${data.count}:${text}`);
		if (!this.db.get(key) && !await this.allow(request, 0)) return fail(429);
		// Quote the entire message as literal Markdown, including forged mentions and closing
		// keywords. A delimiter longer than every backtick run prevents breaking out of the block.
		let width = 3;
		for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
		const fence = '`'.repeat(width);
		const body = `<!-- omp-desktop-feedback:v2 ${id} ${data.count} -->\n\n**Anonymous Desktop feedback**\n\n${fence}\n${text}\n${fence}\n\n@JohnnyBoy2001`;
		if (body.length > 65_535) return fail(413);
		const summary = Array.from(text.split('\n', 1)[0]).slice(0, 100).join('').replace(/[@#]/g, c => c === '@' ? '＠' : '＃');
		return this.publish(key, fingerprint, '', { title: `[Feedback] ${summary}`, body }, { count: data.count });
	}

	async screenshot(request) {
		const secret = request.headers.get('X-Feedback-Id');
		const index = Number(request.headers.get('X-Feedback-Index'));
		const issue = Number(request.headers.get('X-Feedback-Issue'));
		if (!requestId.test(secret) || !Number.isSafeInteger(index) || index < 1 || !Number.isSafeInteger(issue) || issue < 1) return fail(400);
		const id = await sha256(secret);
		const report = this.db.get(`report:${id}`);
		if (report?.number !== issue || index > report.count) return fail(403);
		const bytes = new Uint8Array(await request.arrayBuffer());
		if (bytes.length > 10 * MiB) return fail(413);
		const png = bytes.length >= 33 && bytes.subarray(0, 16).toHex() === '89504e470d0a1a0a0000000d49484452' && bytes.subarray(-12).toHex() === '0000000049454e44ae426082';
		const jpeg = bytes.length >= 16 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217;
		if (!png && !jpeg) return fail(415);
		const hash = await sha256(bytes);
		const key = `comment:${id}:${index}`;
		const prior = this.db.get(key);
		if (prior && prior.fingerprint !== hash) return fail(409);
		if (!prior && !await this.allow(request, bytes.length)) return fail(429);
		const image = `image:${hash}`;
		if (!this.db.get(image)) {
			if (this.sql.databaseSize + bytes.length > 4_000 * MiB) return fail(507);
			const chunks = Math.ceil(bytes.length / MiB);
			this.ctx.storage.transactionSync(() => {
				for (let i = 0; i < chunks; i++) this.db.put(`${image}:${i}`, bytes.slice(i * MiB, (i + 1) * MiB));
				this.db.put(image, { chunks, type: png ? 'image/png' : 'image/jpeg' });
			});
		}
		const link = `${new URL(request.url).origin}/images/${hash}`;
		const body = `<!-- omp-desktop-screenshot:v2 ${id} ${index} -->\n\n![Screenshot ${index}](${link})`;
		return this.publish(key, hash, `/${issue}/comments`, { body }, {});
	}

	async fetch(request) {
		const path = new URL(request.url).pathname;
		if (request.method === 'GET') {
			const key = `image:${imagePath.exec(path)[1]}`;
			const image = this.db.get(key);
			if (!image) return fail(404);
			const chunks = Array.from({ length: image.chunks }, (_, i) => this.db.get(`${key}:${i}`));
			return new Response(new Blob(chunks), { headers: { 'Content-Type': image.type,
				'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
				'Cache-Control': 'public, max-age=86400, immutable' } });
		}
		try {
			return await (path === '/v2/reports' ? this.report(request) : this.screenshot(request));
		} catch (error) {
			if (error instanceof TypeError || error.name === 'TimeoutError') return fail(502);
			throw error;
		}
	}
}
