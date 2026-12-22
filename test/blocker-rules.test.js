// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDownstreamRepos, downstreamFor, planBlockers, buildBlockerTicket, evaluateTransition } from '../src/lib/blocker-rules.js';

test('parseDownstreamRepos and downstreamFor: owner/repo first, then the bare name', () => {
  const map = parseDownstreamRepos(' mbad0la/Ship-and-Tell = ship-and-tell-playground, ticker-tape ; api=web ; broken; =x ');
  assert.deepEqual(downstreamFor({ owner: 'mbad0la', repo: 'Ship-and-Tell' }, map), ['ship-and-tell-playground', 'ticker-tape']);
  assert.deepEqual(downstreamFor({ owner: 'someone', repo: 'API' }, map), ['web']);
  assert.deepEqual(downstreamFor({ owner: 'x', repo: 'none' }, map), []);
  assert.deepEqual(downstreamFor({ owner: 'x', repo: 'y' }, parseDownstreamRepos(undefined)), []);
});

test('planBlockers: one per downstream repo, never duplicated or self-referencing', () => {
  assert.deepEqual(planBlockers({ ownRepo: 'mbad0la/api', downstreamRepos: ['web', 'mbad0la/ship', 'api', 'WEB'], existingBlockers: [] }), {
    create: ['web', 'mbad0la/ship'],
    keep: [],
  });
  // Re-run: existing blockers are kept (even if done), only new dependents get a ticket, and a
  // repo no longer listed drops out of the check.
  const existing = [{ issueKey: 'SHIP-7', repo: 'web' }, { issueKey: 'SHIP-8', repo: 'ops' }];
  assert.deepEqual(planBlockers({ ownRepo: 'api', downstreamRepos: ['owner/web', 'ship'], existingBlockers: existing }), {
    create: ['ship'],
    keep: [{ issueKey: 'SHIP-7', repo: 'web' }],
  });
  assert.deepEqual(planBlockers({ ownRepo: 'api' }), { create: [], keep: [] });
});

test('buildBlockerTicket names both repos, the shipped ticket and the PR', () => {
  const ticket = buildBlockerTicket({
    downstreamRepo: 'ticker-tape', upstreamRepo: 'mbad0la/Ship-and-Tell',
    shipped: { key: 'SHIP-9', summary: 'Change trailers' }, pr: { number: 3, url: 'https://github.com/x/y/pull/3' },
  });
  assert.equal(ticket.summary, 'Test ticker-tape against SHIP-9: Change trailers');
  assert.match(ticket.description, /mbad0la\/Ship-and-Tell, which ticker-tape depends on/);
  assert.match(ticket.description, /pull\/3/);
});

const names = { proposed: 'Proposed', accepted: ['Accepted'], rejected: 'Rejected' };

test('leaving Proposed: the check must have run on the current heads', () => {
  const work = [{ key: 'w1', headSha: 'aaa' }, { key: 'w2', headSha: 'bbb' }];
  const base = { fromStatus: 'Proposed', workRecords: work, blockers: [], names };
  const fresh = { heads: { w1: 'aaa', w2: 'bbb' } };

  assert.equal(evaluateTransition({ ...base, targetStatus: 'Accepted', checkRecord: null }).ok, false);
  assert.equal(evaluateTransition({ ...base, targetStatus: 'Rejected', checkRecord: null }).ok, false);
  const stale = evaluateTransition({ ...base, targetStatus: 'Rejected', checkRecord: { heads: { w1: 'aaa', w2: 'old' } } });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /New commits/);
  // Zero dependents is a valid, completed check.
  assert.deepEqual(evaluateTransition({ ...base, targetStatus: 'accepted', checkRecord: fresh }), { ok: true });
});

test('leaving Proposed: only Accepted and Rejected are guarded', () => {
  const base = { fromStatus: 'Proposed', checkRecord: null, workRecords: [], blockers: [], names };
  // The app's own move when CI fails, and moves that don't start in Proposed.
  assert.deepEqual(evaluateTransition({ ...base, targetStatus: 'Blocked' }), { ok: true });
  assert.deepEqual(evaluateTransition({ ...base, fromStatus: 'In Progress', targetStatus: 'Accepted' }), { ok: true });
});

test('leaving Proposed: open blockers stop Accepted, not Rejected', () => {
  const base = { fromStatus: 'Proposed', workRecords: [{ key: 'w1', headSha: 'aaa' }], checkRecord: { heads: { w1: 'aaa' } }, names };
  const blockers = [{ issueKey: 'SHIP-7', statusCategory: 'done' }, { issueKey: 'SHIP-8', statusCategory: 'indeterminate' }];

  const refused = evaluateTransition({ ...base, targetStatus: 'Accepted', blockers });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /still open: SHIP-8\./);
  assert.deepEqual(evaluateTransition({ ...base, targetStatus: 'Rejected', blockers }), { ok: true });
  assert.deepEqual(evaluateTransition({ ...base, targetStatus: 'Accepted', blockers: [blockers[0]] }), { ok: true });
});

test('leaving Proposed: no record is fine when the repo has no downstream repos', () => {
  const base = { fromStatus: 'Proposed', targetStatus: 'Accepted', checkRecord: null, workRecords: [{ key: 'w1', headSha: 'a' }], names };
  assert.deepEqual(evaluateTransition({ ...base, hasDownstream: false }), { ok: true });
  assert.equal(evaluateTransition({ ...base, hasDownstream: true }).ok, false);
});

test('leaving Proposed: a failed test ticket blocks the decision', () => {
  const result = evaluateTransition({
    fromStatus: 'Proposed', targetStatus: 'Rejected', names,
    checkRecord: { heads: { w1: 'a' }, failed: ['ticker-tape'] }, workRecords: [{ key: 'w1', headSha: 'a' }],
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /ticker-tape/);
});

test('leaving Proposed: a blocker counts as done when accepted, or done but not rejected', () => {
  const base = { fromStatus: 'Proposed', targetStatus: 'Accepted', workRecords: [{ key: 'w1', headSha: 'a' }], checkRecord: { heads: { w1: 'a' } }, names };
  // Accepted in a workflow where Accepted isn't in the Done category.
  assert.deepEqual(evaluateTransition({ ...base, blockers: [{ issueKey: 'SHIP-36', status: 'Accepted', statusCategory: 'indeterminate' }] }), { ok: true });
  // A rejected (failed) test never lets the change through, even in a Done-category status.
  assert.equal(evaluateTransition({ ...base, blockers: [{ issueKey: 'SHIP-36', status: 'Rejected', statusCategory: 'done' }] }).ok, false);
  assert.deepEqual(evaluateTransition({ ...base, blockers: [{ issueKey: 'SHIP-36', status: 'Done', statusCategory: 'done' }] }), { ok: true });
});
