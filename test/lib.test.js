// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyGithubSignature, getHeader } from '../src/lib/signature.js';
import { parseTrailers, summariseUsage } from '../src/lib/trailers.js';
import { decideGate } from '../src/lib/gate-rules.js';
import { parseDraft, parseRefinement, chooseMode } from '../src/lib/draft-parse.js';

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

test('gate: pending while drafting or while any ticket is Proposed', () => {
  assert.equal(decideGate({}, names).state, 'pending');
  const d = decideGate({ 'SHIP-1': 'Accepted', 'SHIP-2': 'Proposed' }, names);
  assert.equal(d.state, 'pending');
  assert.match(d.description, /SHIP-2/);
});

test('gate: failure if any ticket is Rejected, success when all accepted', () => {
  assert.equal(decideGate({ 'SHIP-1': 'Rejected', 'SHIP-2': 'Proposed' }, names).state, 'failure');
  assert.equal(decideGate({ 'SHIP-1': 'Accepted', 'SHIP-2': 'In Progress' }, names).state, 'success');
  assert.equal(decideGate({ 'SHIP-1': null }, names).state, 'pending'); // deleted/unknown issue
});

test('draft: tolerates code fences and drops hallucinated keys and SHAs', () => {
  const reply = '```json\n{"tickets":[' +
    '{"action":"link","existingKey":"SHIP-9","commitShas":["a","zzz"]},' +
    '{"action":"link","existingKey":"FAKE-1","summary":"Refactor auth","description":"d","commitShas":["b"]},' +
    '{"action":"create","commitShas":["c"]}]}\n```';
  const tickets = parseDraft(reply, ['a', 'b', 'c'], ['SHIP-9']);
  assert.equal(tickets.length, 2); // the create with no summary is dropped
  assert.deepEqual(tickets[0].commitShas, ['a']);
  assert.equal(tickets[1].action, 'create'); // unknown key FAKE-1 downgraded to create
});

test('mode: draft only when a PR is raised, refine on later pushes', () => {
  assert.equal(chooseMode('opened', false), 'draft');
  assert.equal(chooseMode('ready_for_review', false), 'draft');
  assert.equal(chooseMode('synchronize', false), 'skip'); // PR raised before the app was installed
  assert.equal(chooseMode('synchronize', true), 'refine');
  assert.equal(chooseMode('reopened', true), 'refine');
  assert.equal(chooseMode('opened', true), 'skip'); // never re-draft a PR that has tickets
});

test('refine: keeps only this PR\'s tickets, never adds new ones', () => {
  const reply = '{"tickets":[' +
    '{"key":"SHIP-1","summary":"Fix login redirect","description":"d1","commitShas":["a","b"]},' +
    '{"key":"SHIP-99","summary":"New thing","commitShas":["c"]}]}';
  const tickets = parseRefinement(reply, ['a', 'b', 'c'], ['SHIP-1', 'SHIP-2']);
  assert.deepEqual(tickets.map((t) => t.key), ['SHIP-1', 'SHIP-2']);
  // "c" was given to an unknown ticket, so it falls back to the first ticket
  assert.deepEqual(tickets[0].commitShas, ['a', 'b', 'c']);
  assert.deepEqual(tickets[1], { key: 'SHIP-2', summary: null, description: null, commitShas: [] });
});

test('refine: a commit claimed twice stays on the first ticket; rebased SHAs are dropped', () => {
  const reply = '{"tickets":[{"key":"SHIP-1","commitShas":["a","old"]},{"key":"SHIP-2","commitShas":["a","b"]}]}';
  const [one, two] = parseRefinement(reply, ['a', 'b'], ['SHIP-1', 'SHIP-2']);
  assert.deepEqual(one.commitShas, ['a']);
  assert.deepEqual(two.commitShas, ['b']);
});
