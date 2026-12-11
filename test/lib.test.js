// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyGithubSignature, getHeader } from '../src/lib/signature.js';
import { parseTrailers, summariseUsage } from '../src/lib/trailers.js';
import { decideGate } from '../src/lib/gate-rules.js';
import { parseDraft, parseRefinement, chooseMode, findIssueKey } from '../src/lib/draft-parse.js';
import { buildRetroJql } from '../src/lib/retro-rules.js';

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


const names = { proposed: 'Proposed', rejected: 'Rejected' };

test('gate: one ticket per PR decides the check', () => {
  assert.equal(decideGate(null, null, names).state, 'pending'); // not drafted yet
  assert.equal(decideGate('SHIP-1', 'Proposed', names).state, 'pending');
  assert.equal(decideGate('SHIP-1', null, names).state, 'pending'); // deleted ticket
  assert.equal(decideGate('SHIP-1', 'rejected', names).state, 'failure');
  assert.equal(decideGate('SHIP-1', 'Accepted', names).state, 'success');
  assert.equal(decideGate('SHIP-1', 'In Progress', names).state, 'success');
  assert.match(decideGate('SHIP-1', 'Proposed', names).description, /SHIP-1/);
});

test('mode: draft only when a PR is raised, refine on later pushes', () => {
  assert.equal(chooseMode('opened', false), 'draft');
  assert.equal(chooseMode('ready_for_review', false), 'draft');
  assert.equal(chooseMode('synchronize', false), 'skip'); // PR raised before the app was installed
  assert.equal(chooseMode('synchronize', true), 'refine');
  assert.equal(chooseMode('reopened', true), 'refine');
  assert.equal(chooseMode('opened', true), 'skip'); // never draft a second ticket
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
