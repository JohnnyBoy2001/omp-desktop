import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approved, snapshot } from './queue.mjs';

const id = '8db65e6d-9143-4e2f-a851-dccf43d8af22';
const author = { login: 'reporter', id: 1, type: 'User' };
const issue = { number: 7, title: '[Feedback] Clipped', user: author, state: 'open', body: `<!-- omp-desktop-feedback:v1 ${id} 0 -->\nClipped` };
const writer = login => login === 'maintainer';
const approve = digest => ({ user: { login: 'maintainer', type: 'User' }, body: `/approve-feedback ${digest}`, created_at: 'today', updated_at: 'today' });
const image = n => ({ user: author, id: n, body: `<!-- omp-desktop-screenshot:v1 ${id} ${n} -->\n![screen](https://github.com/user-attachments/assets/example)` });

test('only open reports with the exact marker enter the queue', () => {
	for (const change of [{ state: 'closed' }, { body: 'old issue' }, { pull_request: {} }, { user: { type: 'Bot' } }, { body: `quoted ${issue.body}` }]) {
		assert.equal(snapshot({ ...issue, ...change }, []), null);
	}
	const report = snapshot({ ...issue, user: { ...author, login: 'maintainer' } }, []);
	assert.equal(approved(report, [], writer), true);
});

test('outside reports require an unedited writer approval for that issue and exact version', () => {
	const item = snapshot(issue, []);
	const approval = approve(item.digest);
	assert.equal(approved(item, [], writer), false);
	assert.equal(approved(item, [{ ...approval, user: author }], writer), false);
	assert.equal(approved(item, [{ ...approval, updated_at: 'tomorrow' }], writer), false);
	assert.equal(approved(item, [approval], writer), true);
	for (const change of [{ number: 8 }, { title: 'changed' }, { body: `${issue.body}!` }]) {
		assert.equal(approved(snapshot({ ...issue, ...change }, []), [approval], writer), false);
	}
});

test('partial, duplicate or substituted screenshots cannot start work; unrelated comments never enter the prompt', () => {
	const withImages = { ...issue, body: issue.body.replace(' 0 -->', ' 2 -->') };
	const stranger = { ...image(2), user: { id: 3 } };
	assert.equal(snapshot(withImages, [image(1), stranger]), null);
	assert.equal(snapshot(withImages, [image(1), image(1)]), null);
	const item = snapshot(withImages, [stranger, image(2), image(1), { user: author, body: 'extra instructions' }]);
	assert.deepEqual(item.report.screenshots.map(s => s.id), [1, 2]);
	assert.ok(!JSON.stringify(item.report).includes('extra instructions'));
	const changed = snapshot(withImages, [image(1), { ...image(2), body: `${image(2).body} edited` }]);
	assert.equal(approved(changed, [approve(item.digest)], writer), false);
});
