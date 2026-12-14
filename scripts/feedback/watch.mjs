import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { finish, prepare } from './fix.mjs';
import { gh, inspect, openReports } from './queue.mjs';

const root = resolve(import.meta.dirname, '..');
const jobs = join(root, 'issues');
const log = message => appendFileSync(join(root, 'watch.log'), `${new Date().toISOString()} ${message}\n`);

function save(job) {
	const path = join(jobs, `${job.number}.json`);
	writeFileSync(`${path}.tmp`, JSON.stringify(job, null, 2));
	renameSync(`${path}.tmp`, path);
}

export function nextAction(job, item) {
	if (!item?.approved) return 'skip';
	if (!job) return 'start';
	if (job.state === 'published' && job.digest === item.digest) return 'check';
	// A crash or uncertain write must not start another worker, PR or merge.
	return 'skip';
}

function tick() {
	const config = JSON.parse(readFileSync(join(root, 'config.json')));
	if (gh(['api', '--hostname', 'github.com', 'user', '--jq', '.login']) !== 'JohnnyBoy2001') throw new Error('Unexpected GitHub account');
	mkdirSync(jobs, { recursive: true });
	const reports = openReports();
	log(`Found ${reports.length} open feedback issue(s)`);
	let candidate;
	for (const number of reports) {
		try {
			const path = join(jobs, `${number}.json`);
			const job = existsSync(path) ? JSON.parse(readFileSync(path)) : null;
			const item = inspect(number);
			const action = nextAction(job, item);
			if (action === 'start' && !candidate) candidate = item;
			if (action === 'check') {
				finish(job);
				save(job);
				log(`#${number} PR #${job.pr}: ${job.state}`);
			}
		} catch {
			log(`#${number} GitHub check failed; no new run`);
			process.exitCode = 1;
		}
	}
	if (!candidate) return;
	const number = candidate.report.number;
	const job = { number, digest: candidate.digest, state: 'running' };
	// Claim before creating a worktree or spending model calls, even across restarts.
	writeFileSync(join(jobs, `${number}.json`), JSON.stringify(job), { flag: 'wx' });
	log(`#${number} starting`);
	try {
		prepare(config, candidate, job);
	} catch (error) {
		job.state = 'blocked';
		job.reason = error.status === undefined && !error.code ? error.message.slice(0, 160) : 'Command failed; inspect the worktree and private journal.';
		process.exitCode = 1;
	}
	save(job);
	log(`#${number} ${job.state}${job.pr ? ` PR #${job.pr}` : ''}`);
}

if (import.meta.main) {
	try {
		tick();
	} catch {
		log('Poll failed. Check the installed configuration, GitHub login and network.');
		process.exitCode = 1;
	}
}
