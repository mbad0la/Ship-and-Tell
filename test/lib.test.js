// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyGithubSignature, getHeader } from '../src/lib/signature.js';
import { parseTrailers, summariseUsage } from '../src/lib/trailers.js';
import { decideGate, shouldCloseOnReject, shouldMergeOnAccept, REJECTED_PR_COMMENT } from '../src/lib/gate-rules.js';
import { parseDraft, parseRefinement, findIssueKey } from '../src/lib/draft-parse.js';
import { shouldTrackPush, shouldPropose, shouldStart, canRewrite, encodeBranch, buildPrRemoteLink, addPusher, buildSourceFooter, toJiraDate } from '../src/lib/work-rules.js';
import { buildRetroJql } from '../src/lib/retro-rules.js';
import { withRetry } from '../src/lib/retry.js';
import { decideReadiness, decideReadyMove, latestPerWorkflow, isAccepted } from '../src/lib/review-rules.js';

const sign = (body, secret) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

test('accepts a valid GitHub signature', () => {
  const body = '{"action":"opened"}';
  assert.equal(verifyGithubSignature(body, sign(body, 's3cret'), 's3cret'), true);
});

test('rejects a wrong secret, tampered body, or missing header', () => {
  const body = '{"action":"opened"}';
  assert.equal(verifyGithubSignature(body, sign(body, 'other'), 's3cret'), false);
  assert.equal(verifyGithubSignature(body + ' ', sign(body, 's3cret'), 's3cret'), false);
  assert.equal(verifyGithubSignature(body, undefined, 's3cret'), false);
  assert.equal(verifyGithubSignature(body, 'sha256=abc', 's3cret'), false);
});

test('reads headers case-insensitively', () => {
  assert.equal(getHeader({ 'X-GitHub-Event': ['pull_request'] }, 'x-github-event'), 'pull_request');
  assert.equal(getHeader({}, 'x-github-event'), undefined);
});

test('parses AI trailers from the last paragraph only', () => {
  const message = 'Fix login\n\nAI-Tokens: 999 in body is ignored\n\nAI-Model: claude-sonnet-5-5\nAI-Tokens: 1200\nAI-Cost: 0.42\nCo-authored-by: x';
  assert.deepEqual(parseTrailers(message), { model: 'claude-sonnet-5-5', tokens: 1200, cost: 0.42 });
  assert.deepEqual(parseTrailers('No trailers here'), {});
  assert.deepEqual(parseTrailers('x\n\nAI-Tokens: lots'), {});
});

test('summarises usage across commits', () => {
  const summary = summariseUsage([
    'a\n\nAI-Model: claude-sonnet-5-5\nAI-Tokens: 1000\nAI-Cost: 1.42\nAI-Turns: 3',
    'b\n\nAI-Model: claude-haiku-5-5\nAI-Tokens: 500\nAI-Cost: 1.42',
    'c (human commit)',
  ]);
  assert.deepEqual(summary, {
    tokens: 1500, cost: 2.84, turns: 3,
    models: ['claude-sonnet-5-5', 'claude-haiku-5-5'], commitsWithUsage: 2,
  });
});


const names = { inProgress: 'In Progress', proposed: 'Proposed', rejected: 'Rejected', accepted: ['Accepted'] };

test('gate: only accepted statuses pass', () => {
  assert.equal(decideGate(null, null, names).state, 'pending'); // not drafted yet
  assert.equal(decideGate('SHIP-1', 'Proposed', names).state, 'pending');
  assert.equal(decideGate('SHIP-1', 'In Progress', names).state, 'pending'); // the PR #1 hole, now closed
  assert.equal(decideGate('SHIP-1', 'To Do', names).state, 'pending'); // misconfigured workflow stays blocked
  assert.equal(decideGate('SHIP-1', null, names).state, 'pending'); // deleted ticket
  assert.equal(decideGate('SHIP-1', 'rejected', names).state, 'failure');
  assert.equal(decideGate('SHIP-1', 'Accepted', names).state, 'success');
  assert.equal(decideGate('SHIP-1', 'accepted', names).state, 'success'); // case-insensitive
  assert.equal(decideGate('SHIP-1', 'Done', names).state, 'pending'); // not an accepted status in this workflow
  // Shown publicly on GitHub: no ticket keys, Jira or PM wording in any description.
  for (const status of [null, 'Proposed', 'In Progress', 'Rejected', 'Accepted']) {
    for (const key of [null, 'SHIP-1']) assert.doesNotMatch(decideGate(key, status, names).description, /SHIP|jira|PM|ticket/i);
  }
});

test('push: only real work on feature branches is tracked', () => {
  const base = { ref: 'refs/heads/feature/login', defaultBranch: 'main', senderType: 'User', commitCount: 2, ignoredPrefixes: ['dependabot/'] };
  assert.deepEqual(shouldTrackPush(base), { track: true, branch: 'feature/login' });
  assert.equal(shouldTrackPush({ ...base, ref: 'refs/heads/main' }).track, false);
  assert.equal(shouldTrackPush({ ...base, ref: 'refs/tags/v1.0' }).track, false);
  assert.equal(shouldTrackPush({ ...base, deleted: true }).track, false);
  assert.equal(shouldTrackPush({ ...base, senderType: 'Bot' }).track, false);
  assert.equal(shouldTrackPush({ ...base, ref: 'refs/heads/dependabot/npm/x' }).track, false);
  assert.equal(shouldTrackPush({ ...base, commitCount: 0 }).track, false); // branch created with no new commits
});

test('PR raised: ticket moves to Proposed only while work is in flight', () => {
  assert.equal(shouldPropose('In Progress', names), true);
  assert.equal(shouldPropose('To Do', names), true);
  assert.equal(shouldPropose('Proposed', names), false); // already there (e.g. a queue retry)
  assert.equal(shouldPropose('Accepted', names), false);
  assert.equal(shouldPropose('Rejected', names), false);
});

test('linking an existing ticket starts it only from the to-do category', () => {
  assert.equal(shouldStart('new'), true);
  assert.equal(shouldStart('indeterminate'), false);
  assert.equal(shouldStart('done'), false);
});

test('refine: rewrite only app-created tickets before a PM has acted', () => {
  assert.equal(canRewrite({ createdByApp: true, status: 'In Progress' }, names), true);
  assert.equal(canRewrite({ createdByApp: true, status: 'Proposed' }, names), true);
  assert.equal(canRewrite({ createdByApp: true, status: 'Accepted' }, names), false);
  assert.equal(canRewrite({ createdByApp: false, status: 'In Progress' }, names), false);
});

test('branch names become valid KVS key parts', () => {
  const encoded = encodeBranch('feature/fix login#2');
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(encoded, 'base64url').toString(), 'feature/fix login#2');
});

test('explicit key in branch or title is found, other projects ignored', () => {
  assert.equal(findIssueKey(['SHIP-12-fix-login', 'Fix login'], 'SHIP'), 'SHIP-12');
  assert.equal(findIssueKey(['feature/ship-7_auth', ''], 'SHIP'), 'SHIP-7');
  assert.equal(findIssueKey(['fix-login', 'SHIP-3: Fix login'], 'SHIP'), 'SHIP-3');
  assert.equal(findIssueKey(['OTHER-12-fix', 'Fix'], 'SHIP'), null);
  assert.equal(findIssueKey(['MYSHIP-12-fix'], 'SHIP'), null); // must not match inside another key
  assert.equal(findIssueKey([undefined, null], 'SHIP'), null);
});

test('draft: links a known candidate, otherwise creates one ticket', () => {
  assert.deepEqual(parseDraft('{"ticket":{"action":"link","existingKey":"SHIP-9"}}', ['SHIP-9'], 'PR'), { action: 'link', existingKey: 'SHIP-9' });
  // invented key -> create, falling back to the PR title for the summary
  const created = parseDraft('```json\n{"ticket":{"action":"link","existingKey":"FAKE-1","epicKey":"FAKE-2"}}\n```', ['SHIP-9'], 'Fix login');
  assert.deepEqual(created, { action: 'create', summary: 'Fix login', description: '', epicKey: null });
});

test('refine: returns the refreshed text, tolerating missing fields', () => {
  assert.deepEqual(parseRefinement('{"ticket":{"summary":"Fix login and refactor auth"}}'), { summary: 'Fix login and refactor auth', description: null });
  assert.deepEqual(parseRefinement('{}'), { summary: null, description: null });
});

test('retro: sprint when given, otherwise a clamped day window (Kanban)', () => {
  assert.equal(buildRetroJql({ projectKey: 'SHIP', sprintId: '42' }).scope, 'sprint 42');
  assert.match(buildRetroJql({ projectKey: 'SHIP' }).jql, /updated >= -14d/);
  assert.equal(buildRetroJql({ projectKey: 'SHIP', days: 30 }).scope, 'last 30 days');
  assert.equal(buildRetroJql({ projectKey: 'SHIP', days: 500 }).scope, 'last 90 days');
  assert.equal(buildRetroJql({ projectKey: 'SHIP', sprintId: '1 OR 1=1', days: 'x' }).scope, 'sprint 1'); // parseInt keeps JQL clean
  assert.equal(buildRetroJql({ projectKey: 'SHIP', sprintId: 'abc' }).scope, 'last 14 days');
});

test('retry: transient failures are retried, then succeed', async () => {
  let calls = 0;
  const waits = [];
  const result = await withRetry(async () => { calls += 1; if (calls < 3) throw new Error('400 Bad Request'); return 'queued'; },
    { sleep: async (ms) => waits.push(ms) });
  assert.equal(result, 'queued');
  assert.equal(calls, 3);
  assert.deepEqual(waits, [500, 1500]);
});

test('retry: gives up after the last attempt, and never retries permanent errors', async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw new Error('down'); }, { sleep: async () => {} }), /down/);
  assert.equal(calls, 3);

  calls = 0;
  class PayloadTooBig extends Error {}
  await assert.rejects(withRetry(async () => { calls += 1; throw new PayloadTooBig('too big'); },
    { sleep: async () => {}, shouldRetry: (e) => !(e instanceof PayloadTooBig) }), /too big/);
  assert.equal(calls, 1);
});

test('PR remote link: stable id for updates, resolved once merged', () => {
  const pr = { owner: 'mbad0la', repo: 'Ship-and-Tell', number: 4, url: 'https://github.com/mbad0la/Ship-and-Tell/pull/4', title: 'Link PRs in Jira' };
  const open = buildPrRemoteLink(pr);
  const merged = buildPrRemoteLink(pr, true);
  assert.equal(open.globalId, 'github-pr=mbad0la/Ship-and-Tell#4');
  assert.equal(merged.globalId, open.globalId); // same link, updated in place
  assert.equal(open.object.title, 'Ship-and-Tell#4');
  assert.equal(open.object.summary, 'Link PRs in Jira');
  assert.equal(open.object.url, pr.url);
  assert.equal(open.object.status.resolved, false);
  assert.equal(merged.object.status.resolved, true);
});

test('readiness: CI and reviews decide Proposed vs Blocked', () => {
  const own = 'review/approval';
  const run = (name, status, conclusion = null) => ({ name, status, conclusion });
  const review = (login, state) => ({ user: { login }, state });
  const ready = (args) => decideReadiness({ ownContext: own, ...args }).state;

  assert.equal(ready({}), 'ready'); // no CI at all
  assert.equal(ready({ checkRuns: [run('test', 'completed', 'success'), run('lint', 'completed', 'skipped')] }), 'ready');
  assert.equal(ready({ checkRuns: [run('test', 'in_progress')] }), 'waiting');
  assert.deepEqual(decideReadiness({ ownContext: own, checkRuns: [run('test', 'completed', 'failure'), run('lint', 'queued')] }), {
    state: 'blocked',
    reason: 'CI failed: test',
  });
  // Our own gate status never counts as CI; other statuses do.
  assert.equal(ready({ statuses: [{ context: own, state: 'pending' }] }), 'ready');
  assert.equal(ready({ statuses: [{ context: 'ci/legacy', state: 'error' }] }), 'blocked');
  assert.equal(ready({ statuses: [{ context: 'ci/legacy', state: 'pending' }] }), 'waiting');

  // Only each reviewer's latest decision counts; comments are ignored.
  assert.equal(ready({ reviews: [review('ann', 'CHANGES_REQUESTED'), review('ann', 'COMMENTED')] }), 'blocked');
  assert.equal(ready({ reviews: [review('ann', 'CHANGES_REQUESTED'), review('ann', 'APPROVED')] }), 'ready');
  assert.equal(ready({ reviews: [review('ann', 'CHANGES_REQUESTED'), review('ann', 'DISMISSED')] }), 'ready');
  assert.deepEqual(decideReadiness({ ownContext: own, reviews: [review('ann', 'APPROVED'), review('bob', 'CHANGES_REQUESTED')] }), {
    state: 'blocked',
    reason: 'Changes requested by @bob',
  });
  // Requested changes block even while CI is still running.
  assert.equal(ready({ checkRuns: [run('test', 'queued')], reviews: [review('bob', 'CHANGES_REQUESTED')] }), 'blocked');
});

test('readiness: only tickets in flight move; a PM decision is final', () => {
  const names = { inProgress: 'In Progress', proposed: 'Proposed', blocked: 'Blocked', rejected: 'Rejected', accepted: ['Accepted'] };
  assert.equal(decideReadyMove('ready', 'In Progress', names), 'Proposed');
  assert.equal(decideReadyMove('ready', 'blocked', names), 'Proposed');
  assert.equal(decideReadyMove('ready', 'Proposed', names), null);
  assert.equal(decideReadyMove('blocked', 'Proposed', names), 'Blocked');
  assert.equal(decideReadyMove('blocked', 'In Progress', names), 'Blocked');
  assert.equal(decideReadyMove('blocked', 'Blocked', names), null);
  assert.equal(decideReadyMove('waiting', 'In Progress', names), null);
  assert.equal(decideReadyMove('blocked', 'Accepted', names), null);
  assert.equal(decideReadyMove('ready', 'Rejected', names), null);
  assert.equal(decideReadyMove('ready', 'To Do', names), null);
});

test('source footer: where the work lives and who pushed it', () => {
  let pushers = addPusher(undefined, 'alice');
  pushers = addPusher(pushers, 'bob');
  pushers = addPusher(pushers, 'alice');
  pushers = addPusher(pushers, undefined);
  assert.deepEqual(pushers, ['alice', 'bob']);

  const branch = { owner: 'o', repo: 'r', branch: 'feat/x', pr: null };
  assert.equal(buildSourceFooter({ ...branch, pushers }), 'From branch: https://github.com/o/r/tree/feat/x\nPushed by @alice, @bob');
  assert.equal(buildSourceFooter({ ...branch, pr: { url: 'https://github.com/o/r/pull/7' } }), 'From PR: https://github.com/o/r/pull/7');
});

test('reject: close an open PR once, with a neutral comment', () => {
  const failure = { state: 'failure' };
  const open = { pr: { number: 3 } };
  assert.equal(shouldCloseOnReject(failure, open), true);
  assert.equal(shouldCloseOnReject({ state: 'pending' }, open), false);
  assert.equal(shouldCloseOnReject(null, open), false); // no PR to gate
  assert.equal(shouldCloseOnReject(failure, { pr: null }), false);
  assert.equal(shouldCloseOnReject(failure, { ...open, mergedAt: '2026-12-18' }), false);
  assert.equal(shouldCloseOnReject(failure, { ...open, closedOnRejectAt: '2026-12-18' }), false); // only once
  assert.doesNotMatch(REJECTED_PR_COMMENT, /SHIP|jira|PM|ticket/i); // public on GitHub
});

test('CI runs: only the latest run of each workflow counts', () => {
  const runs = [
    { workflow_id: 1, name: 'CI', status: 'completed', conclusion: 'failure', created_at: '2026-12-18T10:00:00Z' },
    { workflow_id: 1, name: 'CI', status: 'completed', conclusion: 'success', created_at: '2026-12-18T11:00:00Z' },
    { workflow_id: 2, name: 'Lint', status: 'in_progress', conclusion: null, created_at: '2026-12-18T10:30:00Z' },
  ];
  assert.deepEqual(latestPerWorkflow(runs), [
    { name: 'CI', status: 'completed', conclusion: 'success' },
    { name: 'Lint', status: 'in_progress', conclusion: null },
  ]);
  assert.deepEqual(latestPerWorkflow(), []);
  assert.equal(decideReadiness({ checkRuns: latestPerWorkflow(runs.slice(0, 2)), ownContext: 'review/approval' }).state, 'ready');
});

test('accept: merge an open PR that has not been merged or closed', () => {
  const success = { state: 'success' };
  const open = { pr: { number: 3 } };
  assert.equal(shouldMergeOnAccept(success, open), true);
  assert.equal(shouldMergeOnAccept({ state: 'pending' }, open), false);
  assert.equal(shouldMergeOnAccept({ state: 'failure' }, open), false);
  assert.equal(shouldMergeOnAccept(null, open), false);
  assert.equal(shouldMergeOnAccept(success, { pr: null }), false);
  assert.equal(shouldMergeOnAccept(success, { ...open, mergedAt: '2026-12-18' }), false);
  assert.equal(shouldMergeOnAccept(success, { ...open, closedOnRejectAt: '2026-12-18' }), false);

  const names = { accepted: ['Accepted', 'Done'] };
  assert.equal(isAccepted('accepted', names), true);
  assert.equal(isAccepted('Proposed', names), false);
  assert.equal(isAccepted(null, names), false);
});

test('start date: a GitHub timestamp becomes a Jira date', () => {
  assert.equal(toJiraDate('2026-12-19T00:06:18Z'), '2026-12-19');
  assert.equal(toJiraDate('2026-12-18T23:59:59-02:00'), '2026-12-19'); // UTC, like GitHub
  assert.equal(toJiraDate(undefined), null);
  assert.equal(toJiraDate('not a date'), null);
});
