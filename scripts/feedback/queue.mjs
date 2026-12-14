import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const repo = 'JohnnyBoy2001/omp-desktop';
export const base = `https://github.com/${repo}`;
const marker = /^<!-- omp-desktop-feedback:v1 ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (0|[1-9]\d*) -->\r?\n/;

// Never log command output on failure: it may contain report contents.
export function gh(args, input) {
	return execFileSync('gh', args, {
		encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024,
		stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, input,
		env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
	}).trim();
}

export function api(endpoint, ...args) {
	return JSON.parse(gh(['api', '--hostname', 'github.com', `repos/${repo}/${endpoint}`, ...args]));
}

export function openReports() {
	const pages = api('issues?state=open&sort=created&direction=asc&per_page=100', '--paginate', '--slurp');
	return pages.flatMap(page => page.filter(issue => !issue.pull_request && marker.test(issue.body)).map(issue => issue.number));
}

export function canWrite(login) {
	if (!/^[a-zA-Z0-9-]+$/.test(login)) return false;
	const { permission } = api(`collaborators/${login}/permission`);
	return ['admin', 'maintain', 'write'].includes(permission);
}

// Freeze exactly what goes to OMP. Unrelated comments, labels and approval messages are never input.
export function snapshot(issue, comments) {
	const match = marker.exec(issue.body);
	if (!match || issue.state !== 'open' || issue.pull_request || issue.user?.type !== 'User') return null;
	const [, id, count] = match;
	const images = new Map();
	const imageMarker = new RegExp(`^<!-- omp-desktop-screenshot:v1 ${id} ([1-9]\\d*) -->\\r?\\n`);
	for (const comment of comments) {
		if (comment.user?.id !== issue.user.id) continue;
		const image = imageMarker.exec(comment.body);
		if (!image) continue;
		const index = Number(image[1]);
		if (index > Number(count) || images.has(index)) return null;
		images.set(index, { id: comment.id, body: comment.body, updated: comment.updated_at });
	}
	if (images.size !== Number(count)) return null;
	const report = {
		number: issue.number, author: issue.user.login, authorId: issue.user.id,
		title: issue.title, body: issue.body, screenshots: Array.from({ length: images.size }, (_, i) => images.get(i + 1)),
	};
	const digest = createHash('sha256').update(JSON.stringify(report)).digest('hex');
	return { report, digest };
}

export function approved({ report, digest }, comments, writer) {
	if (writer(report.author)) return true;
	return comments.some(c => c.user?.type === 'User' && c.body?.trim() === `/approve-feedback ${digest}`
		&& c.created_at === c.updated_at && writer(c.user.login));
}

export function inspect(number) {
	if (!Number.isSafeInteger(number) || number < 1) throw new Error('Expected a positive issue number.');
	const issue = api(`issues/${number}`);
	if (!marker.test(issue.body) || issue.state !== 'open' || issue.pull_request) return null;
	const comments = issue.comments ? api(`issues/${number}/comments?per_page=100`, '--paginate', '--slurp').flat() : [];
	const item = snapshot(issue, comments);
	if (!item) return null;
	return { ...item, approved: approved(item, comments, canWrite) };
}

if (import.meta.main) {
	const numbers = process.argv[2] ? [Number(process.argv[2])] : openReports();
	console.log(`${numbers.length} feedback issue(s)`);
	for (const n of numbers) {
		const item = inspect(n);
		console.log(`#${n}: ${!item ? 'incomplete or not open feedback' : item.approved ? 'approved' : 'awaiting maintainer'}`);
		if (item && !item.approved) {
			console.log(JSON.stringify(item.report, null, 2));
			console.log(`After reviewing this exact report, comment on ${base}/issues/${n}: /approve-feedback ${item.digest}`);
		}
	}
}
