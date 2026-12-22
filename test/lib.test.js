// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyGithubSignature, getHeader } from '../src/lib/signature.js';
import { decideGate, shouldCloseOnReject, shouldMergeOnAccept, REJECTED_PR_COMMENT } from '../src/lib/gate-rules.js';
import { parseDraft, parseRefinement, findIssueKey } from '../src/lib/draft-parse.js';
import { shouldTrackPush, shouldPropose, shouldStart, canRewrite, encodeBranch, buildPrRemoteLink, addPusher, buildSourceFooter, toJiraDate } from '../src/lib/work-rules.js';
import {
  buildRetroJql, buildAcceptedJql, addHistoryEvent, adfToText, decisionNote, toRetroIssue, allRequirementSpaces, toCatalogueEntry,
} from '../src/lib/retro-rules.js';
import { withRetry } from '../src/lib/retry.js';
import { decideReadiness, decideReadyMove, latestPerWorkflow, isAccepted } from '../src/lib/review-rules.js';
import {
  htmlToText, selectRequirementPages, buildRequirementsContext, parseProduct, parseEngineering, describeAsText,
  buildDescriptionDoc,
  parseSpaceList, parseRepoSpaces, spacesForRepo, keywords, changeSignals, orderRequirements,
} from '../src/lib/product-rules.js';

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
  assert.deepEqual(created, {
    action: 'create',
    summary: 'Fix login',
    product: { userImpact: '', behaviours: [], related: [], risks: [] },
    engineering: [],
    epicKey: null,
  });
});

test('refine: returns the refreshed text, tolerating missing fields', () => {
  assert.deepEqual(parseRefinement('{"ticket":{"summary":"Fix login and refactor auth"}}'), { summary: 'Fix login and refactor auth', product: null, engineering: null });
  assert.deepEqual(parseRefinement('{}'), { summary: null, product: null, engineering: null });
  // An older-style description string still becomes the Engineering lines.
  assert.deepEqual(parseRefinement('{"ticket":{"description":"Adds a toggle\\n- Saves the choice"}}').engineering, ['Adds a toggle', 'Saves the choice']);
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

// --- Product view ---

const PAGES = [
  { id: '11', title: 'Accessibility and theming', url: 'https://example.atlassian.net/wiki/spaces/TT/pages/11' },
  { id: '12', title: 'Portfolio view', url: 'https://example.atlassian.net/wiki/spaces/TT/pages/12' },
];

test('requirements: Confluence storage format becomes plain text', () => {
  const html = '<h2>Themes</h2><p>Users can switch to a <strong>low-light</strong> theme &amp; keep it.</p>' +
    '<ul><li>Applies to every view</li><li>No flash on load</li></ul>' +
    '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[theme=dark]]></ac:plain-text-body></ac:structured-macro>' +
    '<table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>&#39;quoted&#x27;&nbsp;x';
  assert.equal(htmlToText(html), "Themes\nUsers can switch to a low-light theme & keep it.\n- Applies to every view\n- No flash on load\ntheme=dark\nA | B |\n'quoted' x");
  assert.equal(htmlToText(''), '');
});

test('requirements: a root page selects itself and everything under it', () => {
  const pages = [
    { id: '3', parentId: '2' }, // listed before its parent
    { id: '2', parentId: '1' },
    { id: '1', parentId: '0' },
    { id: '9', parentId: '0' },
  ];
  assert.deepEqual(selectRequirementPages(pages, '1').map((p) => p.id), ['3', '2', '1']);
  assert.equal(selectRequirementPages(pages, undefined).length, 4);
  assert.deepEqual(selectRequirementPages(pages, '404'), []);
});

test('requirements: the prompt context stays within its limits and skips empty pages', () => {
  const limits = { pages: 2, charsPerPage: 5, totalChars: 8 };
  const pages = [
    { id: 1, title: 'Empty', text: '  ' },
    { id: 2, title: 'A', text: 'aaaaaaaaaa' },
    { id: 3, title: 'B', text: 'bbbbbbbbbb' },
    { id: 4, title: 'C', text: 'cccc' },
  ];
  assert.deepEqual(buildRequirementsContext(pages, limits), [
    { id: '2', title: 'A', text: 'aaaaa' },
    { id: '3', title: 'B', text: 'bbb' }, // total capped at 8
  ]);
});

test('product view: tags are checked against the requirements that were sent', () => {
  const product = parseProduct({
    userImpact: '  Traders can switch to a dark theme.  ',
    behaviours: [
      { text: 'When a trader clicks the theme button, the app switches theme', requirementId: '11' },
      { text: 'The choice is remembered in this browser', requirementId: null },
      { text: 'Something tagged with a made-up page', requirementId: '999' },
      { text: '' },
      'A plain string behaviour',
    ],
    related: [
      { requirementId: '11', relation: 'Delivers the low-light theme' },
      { requirementId: '11', relation: 'duplicate' },
      { requirementId: '999', relation: 'invented' },
      { requirementId: 12 },
    ],
    risks: ['Default stays light', '', 42],
  }, PAGES);

  assert.equal(product.userImpact, 'Traders can switch to a dark theme.');
  assert.deepEqual(product.behaviours, [
    { text: 'When a trader clicks the theme button, the app switches theme', requirement: { id: '11', title: 'Accessibility and theming', url: PAGES[0].url } },
    { text: 'The choice is remembered in this browser', requirement: null }, // not covered
    { text: 'Something tagged with a made-up page' }, // no tag rather than a wrong one
    { text: 'A plain string behaviour', requirement: null },
  ]);
  assert.deepEqual(product.related.map((r) => [r.id, r.relation]), [['11', 'Delivers the low-light theme'], ['12', '']]);
  assert.deepEqual(product.risks, ['Default stays light']);
});

test('product view: without requirements nothing is tagged or related', () => {
  const product = parseProduct({ behaviours: [{ text: 'X now does Y', requirementId: null }], related: [{ requirementId: '11' }] }, []);
  assert.deepEqual(product.behaviours, [{ text: 'X now does Y' }]);
  assert.deepEqual(product.related, []);
  assert.deepEqual(parseProduct(null, PAGES), { userImpact: '', behaviours: [], related: [], risks: [] });
});

test('product view: lists are capped', () => {
  const many = Array.from({ length: 9 }, (_, i) => `item ${i}`);
  const product = parseProduct({ behaviours: many, risks: many, related: PAGES.map((p) => ({ requirementId: p.id })) }, PAGES);
  assert.equal(product.behaviours.length, 5);
  assert.equal(product.risks.length, 3);
  assert.equal(parseEngineering(many).length, 5);
  assert.deepEqual(parseEngineering(undefined), []);
});

const textOf = (node) => (node.text || '') + (node.content || []).map(textOf).join('');

test('description: Product first, then Engineering, then the footer', () => {
  const product = parseProduct({
    userImpact: 'Traders can switch to a dark theme.',
    behaviours: [{ text: 'The toggle switches theme', requirementId: '11' }, { text: 'The choice is remembered', requirementId: null }],
    related: [{ requirementId: '11', relation: 'delivers the low-light theme' }],
    risks: ['Default stays light'],
  }, PAGES);
  const doc = buildDescriptionDoc({ product, engineering: ['CSS variables for colours'], footer: 'From PR: https://github.com/o/r/pull/1\nPushed by @alex' });

  assert.equal(doc.type, 'doc');
  const blocks = doc.content.map((node) => node.type === 'heading' ? `# ${textOf(node)}` : node.type === 'rule' ? '---' : textOf(node));
  assert.deepEqual(blocks, [
    '# Product',
    'What changes for users: Traders can switch to a dark theme.',
    'New behaviours',
    'The toggle switches theme → Accessibility and themingThe choice is remembered → not covered by requirements',
    'Related requirements',
    'Accessibility and theming: delivers the low-light theme',
    'Risks and rollout',
    'Default stays light',
    '# Engineering',
    'CSS variables for colours',
    '---',
    'From PR: https://github.com/o/r/pull/1',
    'Pushed by @alex',
  ]);
  // Requirement tags and footer URLs are links.
  const json = JSON.stringify(doc);
  assert.match(json, /"href":"https:\/\/example.atlassian.net\/wiki\/spaces\/TT\/pages\/11"/);
  assert.match(json, /"href":"https:\/\/github.com\/o\/r\/pull\/1"/);
});

test('description: empty sections are left out', () => {
  const doc = buildDescriptionDoc({ product: { userImpact: '', behaviours: [], related: [], risks: [] }, engineering: ['Refactor only'], footer: 'Pushed by @alex' });
  assert.deepEqual(doc.content.map((node) => node.type), ['bulletList', 'rule', 'paragraph']); // no Product heading
  assert.equal(buildDescriptionDoc({}).content.length, 1); // still a valid document
  assert.equal(describeAsText({ userImpact: 'Users see X.', behaviours: [{ text: 'X happens' }] }, ['Adds X']), 'Users see X.\n- X happens\n- Adds X');
});

// --- Several spaces ---

test('spaces: lists, root pages, and per-repo mappings', () => {
  assert.deepEqual(parseSpaceList(' TT, DESIGN:240 ,,'), [{ key: 'TT' }, { key: 'DESIGN', rootId: '240' }]);
  assert.deepEqual(parseSpaceList(undefined), []);

  const byRepo = parseRepoSpaces('ticker-tape=TT,DESIGN:240; mbad0la/Ship-and-Tell=SAT; broken; =X');
  assert.deepEqual([...byRepo.keys()], ['ticker-tape', 'mbad0la/ship-and-tell']);

  const defaults = [{ key: 'ALL' }];
  assert.deepEqual(spacesForRepo({ owner: 'mbad0la', repo: 'Ticker-Tape' }, { byRepo, defaults }).map((s) => s.key), ['TT', 'DESIGN']);
  assert.deepEqual(spacesForRepo({ owner: 'mbad0la', repo: 'Ship-and-Tell' }, { byRepo, defaults }).map((s) => s.key), ['SAT']);
  assert.deepEqual(spacesForRepo({ owner: 'someone', repo: 'Ship-and-Tell' }, { byRepo, defaults }), defaults); // owner/repo must match
  assert.deepEqual(spacesForRepo({ owner: 'x', repo: 'y' }, { byRepo: new Map(), defaults: [] }), []);
});

test('relevance: what a push is about, from the GitHub event', () => {
  assert.deepEqual([...keywords('Add darkMode toggle to public/styles.css (#12)')], ['dark', 'mode', 'toggle', 'public', 'styles']);
  const signals = changeSignals({
    work: { branch: 'feature/dark-mode', title: 'Dark theme' },
    commits: [{ commit: { message: 'Persist theme choice' } }],
    files: [{ filename: 'public/theme.js' }],
  });
  for (const word of ['dark', 'mode', 'theme', 'persist', 'choice', 'public']) assert.ok(signals.has(word), word);
  assert.ok(!signals.has('feature'), 'stop words are ignored');
});

test('relevance: related pages first within a space, and spaces take turns', () => {
  const pages = [
    { id: '1', spaceKey: 'TT', title: 'Market data', text: 'Prices refresh every second' },
    { id: '2', spaceKey: 'TT', title: 'Watchlist', text: 'Traders keep a watchlist' },
    { id: '3', spaceKey: 'TT', title: 'Accessibility', text: 'Users can switch to a dark theme' },
    { id: '4', spaceKey: 'DESIGN', title: 'Dark theme colours', text: 'Palette for the dark theme' },
    { id: '5', spaceKey: 'DESIGN', title: 'Typography', text: 'Fonts' },
  ];
  const ordered = orderRequirements(pages, keywords('dark theme toggle'));
  // TT's best (3), DESIGN's best (4), then the rest of each space in Confluence's order.
  assert.deepEqual(ordered.map((p) => p.id), ['3', '4', '1', '5', '2']);
  assert.deepEqual(orderRequirements([], new Set()), []);
  // An empty section page doesn't take its space's turn.
  const withSection = [{ id: '0', spaceKey: 'TT', title: 'Requirements', text: '' }, ...pages];
  assert.deepEqual(orderRequirements(withSection, keywords('dark theme toggle')).map((p) => p.id), ['3', '4', '1', '5', '2']);
  // Nothing related: Confluence's order, still alternating between spaces.
  assert.deepEqual(orderRequirements(pages, new Set()).map((p) => p.id), ['1', '4', '2', '5', '3']);
});

test('several spaces: the space is sent to Claude and named on the ticket', () => {
  const pages = [
    { id: '11', title: 'Theming', url: 'https://example.atlassian.net/wiki/x/11', spaceName: 'Ticker Tape', text: 'Dark theme' },
    { id: '40', title: 'Colours', url: 'https://example.atlassian.net/wiki/x/40', spaceName: 'Design', text: 'Palette' },
  ];
  assert.deepEqual(buildRequirementsContext(pages)[1], { id: '40', title: 'Colours', space: 'Design', text: 'Palette' });

  const product = parseProduct({
    behaviours: [{ text: 'Toggle switches theme', requirementId: '11' }],
    related: [{ requirementId: '40', relation: 'uses the palette' }],
  }, pages);
  assert.equal(product.labelSpaces, true);
  const doc = buildDescriptionDoc({ product, engineering: [] });
  const lines = doc.content.map(textOf);
  assert.ok(lines.includes('Toggle switches theme → Theming (Ticker Tape)'));
  assert.ok(lines.includes('Colours (Design): uses the palette'));

  // One space: no labels.
  const single = parseProduct({ related: [{ requirementId: '11' }] }, [pages[0]]);
  assert.equal(single.labelSpaces, undefined);
  assert.ok(buildDescriptionDoc({ product: { ...single, userImpact: 'x' } }).content.map(textOf).includes('Theming'));
});

test('product view: long lines are cut at a word, never mid-word', () => {
  const long = 'When a trader clicks the theme button in the header, the whole app switches between the light and the dark theme, and every chart, table and badge follows along immediately';
  const [behaviour] = parseProduct({ behaviours: [{ text: long, requirementId: null }] }, []).behaviours;
  assert.ok(behaviour.text.length <= 160, behaviour.text.length);
  assert.match(behaviour.text, /\w…$/); // ends on a whole word, then the ellipsis
  assert.ok(long.startsWith(behaviour.text.slice(0, -1)));
  // Short lines and odd whitespace are just tidied.
  assert.equal(parseProduct({ userImpact: '  Two\n  lines  ' }, []).userImpact, 'Two lines');
});

// --- Ship-and-Tell agent ---

test('agent: review history keeps the latest events', () => {
  let history = [];
  for (let i = 0; i < 25; i += 1) history = addHistoryEvent(history, { type: 'blocked', reason: `r${i}`, at: `t${i}` });
  assert.equal(history.length, 20);
  assert.equal(history[0].reason, 'r5');
  assert.equal(history.at(-1).reason, 'r24');
  assert.deepEqual(addHistoryEvent(undefined, { type: 'accepted' }), [{ type: 'accepted' }]);
});

test('agent: a decision note is the PM\'s latest comment from around the decision', () => {
  const body = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const at = '2026-12-22T10:00:00Z';
  const comments = [
    { author: { accountType: 'app' }, created: '2026-12-22T09:59:00Z', body: body('Ship-and-Tell: blocked.') },
    { author: { accountType: 'atlassian' }, created: '2026-12-22T09:30:00Z', body: body('Out of scope   for this quarter.') },
    { author: { accountType: 'atlassian' }, created: '2026-12-20T09:00:00Z', body: body('Old comment') },
  ];
  assert.equal(decisionNote(comments, at), 'Out of scope for this quarter.');
  assert.equal(decisionNote(comments.slice(0, 1), at), null); // only the app commented
  assert.equal(decisionNote([comments[2]], at), null); // too long before the decision
  assert.equal(adfToText({ type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }] }] }).trim(), 'a');
});

test('agent: a receipt becomes what the agent reasons about', () => {
  const issue = { key: 'SHIP-42', fields: { summary: 'Dark theme', status: { name: 'Accepted' } } };
  const receipt = {
    origin: 'emergent',
    pr: { url: 'https://github.com/o/r/pull/7' },
    shipped: 'Adds a theme toggle',
    product: {
      userImpact: 'Traders can use a dark theme.',
      behaviours: [
        { text: 'Toggle switches theme', requirement: { id: '11', title: 'Theming', url: 'u' } },
        { text: 'Choice is remembered', requirement: null },
        { text: 'Untagged' },
      ],
      related: [{ id: '11', title: 'Theming', url: 'u', relation: 'delivers it' }],
    },
    history: [{ type: 'blocked', reason: 'CI failed: test', at: 't1' }, { type: 'accepted', at: 't2' }],
    usage: { cost: 9 }, // deprecated fields are ignored
  };
  const out = toRetroIssue(issue, receipt);
  assert.deepEqual(out.newBehaviours.map((b) => b.requirement), ['Theming', 'not covered by requirements', null]);
  assert.deepEqual(out.relatedRequirements, [{ id: '11', title: 'Theming' }]);
  assert.equal(out.history.length, 2);
  assert.equal(out.userImpact, 'Traders can use a dark theme.');
  assert.ok(!('usage' in out) && !('aiUsage' in out));
  assert.equal(toRetroIssue(issue, null).origin, 'planned (no PR receipt)');
});

test('agent: every configured requirement space once, and short catalogue entries', () => {
  const byRepo = parseRepoSpaces('ticker-tape=TICKER,DESIGN; Ship-and-Tell=SAT; other=TICKER');
  const spaces = allRequirementSpaces({ defaults: [{ key: 'SAT' }, { key: 'PROD' }], byRepo });
  assert.deepEqual(spaces.map((s) => s.key), ['SAT', 'PROD', 'TICKER', 'DESIGN']);
  assert.deepEqual(allRequirementSpaces({}), []);

  const entry = toCatalogueEntry({ id: '11', title: 'Theming', spaceName: 'Ticker Tape', url: 'u', lastUpdated: '2026-12-01', text: 'x'.repeat(500) });
  assert.equal(entry.excerpt.length, 300);
  assert.equal(entry.space, 'Ticker Tape');
  assert.equal(entry.lastUpdated, '2026-12-01');
});

// ── Updating requirements from delivered work ──────────────────────────────

import {
  acceptedAt, deliveriesByPage, uncoveredWork, toDeliveredPage, rankDeliveredPages, markdownToStorage, parseIssueKeys, versionMessage,
  updatedBody, validateWrite, writeErrorMessage, MAX_CONTENT_CHARS,
} from '../src/lib/requirement-update-rules.js';

test('requirement updates: when a ticket was accepted, from its review history or Jira', () => {
  const receipt = { history: [{ type: 'accepted', at: '2026-12-01T00:00:00Z' }, { type: 'blocked', at: 'x' }, { type: 'accepted', at: '2026-12-05T00:00:00Z' }] };
  assert.equal(acceptedAt(receipt, '2026-12-09T00:00:00.000+0000'), '2026-12-05T00:00:00.000Z');
  // Accepted before the history was kept: Jira's status category change date.
  assert.equal(acceptedAt({ history: [] }, '2026-12-09T10:00:00.000+0000'), '2026-12-09T10:00:00.000Z');
  assert.equal(acceptedAt(null, undefined), null);
  assert.equal(acceptedAt(null, 'not a date'), null);
});

test('requirement updates: accepted tickets grouped by the pages their receipts relate them to', () => {
  const tickets = [
    { key: 'SHIP-3', summary: 'Three', acceptedAt: '2026-12-20T00:00:00.000Z', related: [{ id: '11', title: 'Theming', url: 'u11', relation: 'adds dark mode' }, { id: '12', title: 'Gate' }] },
    { key: 'SHIP-1', summary: 'One', acceptedAt: '2026-12-01T00:00:00.000Z', related: [{ id: 11, title: 'Theming' }, { id: 11, title: 'Theming' }] },
    { key: 'SHIP-4', summary: 'Four', acceptedAt: null, related: [] },
  ];
  const byPage = deliveriesByPage(tickets);
  assert.deepEqual([...byPage.keys()], ['11', '12']);
  assert.deepEqual(byPage.get('11').deliveries.map((d) => [d.issueKey, d.relation]), [['SHIP-1', null], ['SHIP-3', 'adds dark mode']]);
  assert.deepEqual([...deliveriesByPage(tickets, { since: '2026-12-15T00:00:00.000Z' }).get('11').deliveries.map((d) => d.issueKey)], ['SHIP-3']);

  const page = { id: '11', title: 'Theming', url: 'u', spaceKey: 'SAT', spaceName: 'Ship and Tell', lastUpdated: '2026-12-10T00:00:00Z', text: 'x'.repeat(5000) };
  const out = toDeliveredPage(page, byPage.get('11').deliveries);
  assert.deepEqual(out.deliveries.map((d) => [d.issueKey, d.newSinceLastEdit]), [['SHIP-1', false], ['SHIP-3', true]]);
  assert.equal(out.newDeliveries, 1);
  assert.equal(out.space, 'Ship and Tell');
  assert.ok(out.currentText.length <= 4001 && out.currentText.endsWith('…'));

  const ranked = rankDeliveredPages([
    { id: 'a', newDeliveries: 0, deliveries: [{}] },
    { id: 'b', newDeliveries: 2, deliveries: [{}, {}] },
    { id: 'c', newDeliveries: 0, deliveries: [] },
  ]);
  assert.deepEqual(ranked.map((p) => p.id), ['b', 'a']);
});

test('requirement updates: behaviours no page covers, per accepted ticket', () => {
  const tickets = [
    { key: 'SHIP-5', summary: 'Five', acceptedAt: '2026-12-20T00:00:00.000Z', userImpact: 'PMs can export receipts.', behaviours: [
      { text: 'Export to CSV', requirement: null },
      { text: 'Gate stays pending', requirement: { id: '12', title: 'Gate' } },
      { text: 'Untagged', requirement: undefined }, // no requirements were configured: not "uncovered"
    ] },
    { key: 'SHIP-2', summary: 'Two', acceptedAt: '2026-12-02T00:00:00.000Z', behaviours: [{ text: 'Old one', requirement: null }] },
    { key: 'SHIP-6', summary: 'Six', acceptedAt: '2026-12-21T00:00:00.000Z', behaviours: [{ text: 'Covered', requirement: { id: '11' } }] },
  ];
  assert.deepEqual(uncoveredWork(tickets), [
    { issueKey: 'SHIP-2', summary: 'Two', userImpact: null, acceptedAt: '2026-12-02T00:00:00.000Z', behaviours: ['Old one'] },
    { issueKey: 'SHIP-5', summary: 'Five', userImpact: 'PMs can export receipts.', acceptedAt: '2026-12-20T00:00:00.000Z', behaviours: ['Export to CSV'] },
  ]);
  assert.deepEqual(uncoveredWork(tickets, { since: '2026-12-10T00:00:00.000Z' }).map((t) => t.issueKey), ['SHIP-5']);
  assert.deepEqual(uncoveredWork(undefined), []);
});

test('requirement updates: the accepted-tickets JQL uses every accepted status', () => {
  assert.equal(buildAcceptedJql({ projectKey: 'SHIP', accepted: ['Accepted', 'Done "final"'] }),
    'project = "SHIP" AND status in ("Accepted", "Done \\"final\\"") ORDER BY updated DESC');
});

test('requirement updates: agreed markdown becomes Confluence storage format, escaped', () => {
  const storage = markdownToStorage([
    '## Delivered',
    'Traders can switch to a **dark** theme. See [SHIP-31](https://x.atlassian.net/browse/SHIP-31).',
    '',
    '- The choice is *remembered*',
    '- Uses `prefers-color-scheme`',
    '1. First',
    '2. Second',
    '<script>alert(1)</script> & more',
  ].join('\n'));
  assert.equal(storage,
    '<h2>Delivered</h2>' +
    '<p>Traders can switch to a <strong>dark</strong> theme. See <a href="https://x.atlassian.net/browse/SHIP-31">SHIP-31</a>.</p>' +
    '<ul><li>The choice is <em>remembered</em></li><li>Uses <code>prefers-color-scheme</code></li></ul>' +
    '<ol><li>First</li><li>Second</li></ol>' +
    '<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; more</p>');
  // Only http(s) links become links.
  assert.ok(!markdownToStorage('[x](javascript:alert(1))').includes('<a '));
});

test('requirement updates: append keeps the page, replace rewrites it; requests are checked', () => {
  assert.equal(updatedBody('<table>t</table>', '<p>new</p>'), '<table>t</table><p>new</p>');
  assert.equal(updatedBody('<table>t</table>', '<p>new</p>', 'replace'), '<p>new</p>');

  assert.deepEqual(parseIssueKeys('ship-1, SHIP-2 and SHIP-1'), ['SHIP-1', 'SHIP-2']);
  assert.deepEqual(parseIssueKeys(undefined), []);
  assert.equal(versionMessage(['SHIP-1', 'SHIP-2']), 'Updated with Ship-and-Tell from delivered work: SHIP-1, SHIP-2');

  assert.match(validateWrite({ content: '  ' }), /no content/);
  assert.match(validateWrite({ content: 'x'.repeat(MAX_CONTENT_CHARS + 1) }), /too long/);
  assert.match(validateWrite({ content: 'x', mode: 'overwrite' }), /append/);
  assert.match(validateWrite({ content: 'x', needsTitle: true }), /title/);
  assert.equal(validateWrite({ content: 'x', mode: 'replace' }), null);

  assert.match(writeErrorMessage(403), /permission/);
  assert.match(writeErrorMessage(409), /changed/);
  assert.match(writeErrorMessage(500, 'create the page'), /create the page.*500/);
});
