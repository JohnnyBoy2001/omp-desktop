import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eligible, mergeReady } from './fix.mjs';
import { nextAction } from './watch.mjs';

const body = 'Fixes #7\n\nTested commit: `abc`\n\n![Verified fix 1](https://github.com/user-attachments/assets/cc4e0b2c-ea77-4814-ade9-50095cb24b78)';
const job = { state: 'published', number: 7, pr: 8, branch: 'feedback/issue-7', base: 'def', head: 'abc', images: 1, body, digest: 'approved' };
const build = { name: 'Feedback build', workflowName: 'Desktop feedback', status: 'COMPLETED', conclusion: 'SUCCESS' };
const pr = { number: 8, state: 'OPEN', author: { login: 'JohnnyBoy2001' }, headRefName: job.branch, headRefOid: 'abc', baseRefName: 'main', baseRefOid: 'def',
	body, mergeStateStatus: 'CLEAN', latestReviews: [], statusCheckRollup: [build] };

test('only new approved snapshots spend a session; later polls revisit the same PR', () => {
	const item = { approved: true, digest: 'approved' };
	assert.equal(nextAction(null, null), 'skip');
	assert.equal(nextAction(null, { ...item, approved: false }), 'skip');
	assert.equal(nextAction(null, item), 'start');
	for (const state of ['running', 'blocked', 'closed', 'merged']) assert.equal(nextAction({ ...job, state }, item), 'skip');
	assert.equal(nextAction(job, item), 'check');
	assert.equal(nextAction(job, { ...item, digest: 'edited' }), 'skip');
	assert.equal(nextAction(job, { ...item, approved: false }), 'skip');
});

test('a verified head can merge, but stale commits, missing images, policy and review blocks cannot', () => {
	assert.equal(mergeReady(job, pr), true);
	for (const change of [{ state: 'CLOSED' }, { isDraft: true }, { isCrossRepository: true }, { author: { login: 'other' } },
		{ baseRefOid: 'moved' }, { baseRefName: 'other' }, { headRefOid: 'unverified' }, { headRefName: 'other' }, { body: 'edited' },
		{ reviewDecision: 'REVIEW_REQUIRED' }, { latestReviews: [{ state: 'CHANGES_REQUESTED' }] }, { mergeStateStatus: 'BLOCKED' }]) {
		assert.equal(mergeReady(job, { ...pr, ...change }), false, JSON.stringify(change));
	}
	assert.equal(mergeReady({ ...job, images: 2 }, pr), false);
	assert.equal(mergeReady({ ...job, body: 'Fixes #7' }, { ...pr, body: 'Fixes #7' }), false);
});

test('an empty check list, a skipped build and any failing or pending check stop the merge', () => {
	for (const statusCheckRollup of [[], [{ ...build, conclusion: 'SKIPPED' }], [{ ...build, workflowName: 'Other' }],
		[build, { ...build, status: 'IN_PROGRESS' }], [build, { ...build, conclusion: 'FAILURE' }],
		[build, { __typename: 'StatusContext', state: 'PENDING' }]]) {
		assert.equal(mergeReady(job, { ...pr, statusCheckRollup }), false);
	}
});

test('automation is not allowed to publish changes to itself, workflows or release configuration', () => {
	const files = ['app/src/shell/Dialog.tsx', 'docs/gui.md'];
	assert.equal(eligible(files), true);
	for (const path of ['scripts/feedback/watch.mjs', 'app/package.json', '.github/workflows/release.yml', 'app/src-tauri/build.rs', 'release-notes.json']) {
		assert.equal(eligible([...files, path]), false);
	}
});
