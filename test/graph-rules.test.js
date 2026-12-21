// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickPusherEmail, pickAccountId, teamIdsFrom, confluenceSpacesFrom, chooseRequirementSpaces, isRetryableGraphError,
  relatedPages, accountIdsFrom, rankAssignee, assignmentComment, addDeveloper,
} from '../src/lib/graph-rules.js';

const commit = (email) => ({ commit: { author: { email } } });

test('pickPusherEmail prefers the push event email', () => {
  assert.equal(pickPusherEmail({ pusherEmail: 'dev@example.com', commits: [commit('other@example.com')] }), 'dev@example.com');
});

test('pickPusherEmail falls back to the newest commit author with a usable email', () => {
  const commits = [commit('first@example.com'), commit('last@example.com'), commit('1+bot@users.noreply.github.com')];
  assert.equal(pickPusherEmail({ commits }), 'last@example.com');
});

test('pickPusherEmail skips GitHub noreply addresses and gives null when nothing is usable', () => {
  assert.equal(pickPusherEmail({ pusherEmail: '12+dev@users.noreply.github.com', commits: [commit('noreply@github.com')] }), null);
  assert.equal(pickPusherEmail({ pusherEmail: 'not-an-email' }), null);
});

test('pickAccountId takes the exact email match among active humans', () => {
  const users = [
    { accountId: 'app', accountType: 'app', emailAddress: 'dev@example.com' },
    { accountId: 'a1', accountType: 'atlassian', emailAddress: 'someone@example.com' },
    { accountId: 'a2', accountType: 'atlassian', emailAddress: 'Dev@Example.com' },
  ];
  assert.equal(pickAccountId(users, 'dev@example.com'), 'a2');
});

test('pickAccountId accepts a single human result when emails are hidden, but not several', () => {
  assert.equal(pickAccountId([{ accountId: 'a1', accountType: 'atlassian' }], 'dev@example.com'), 'a1');
  assert.equal(pickAccountId([{ accountId: 'a1', accountType: 'atlassian' }, { accountId: 'a2', accountType: 'atlassian' }], 'dev@example.com'), null);
  assert.equal(pickAccountId([{ accountId: 'a1', accountType: 'atlassian', active: false }], 'dev@example.com'), null);
  assert.equal(pickAccountId([], 'dev@example.com'), null);
});

test('teamIdsFrom skips null nodes', () => {
  const data = { atlassianTeamsBySpace: { edges: [{ node: { id: 't1' } }, null, { node: null }, { node: { id: 't2' } }] } };
  assert.deepEqual(teamIdsFrom(data), ['t1', 't2']);
  assert.deepEqual(teamIdsFrom(null), []);
});

test('confluenceSpacesFrom keeps Confluence spaces only, once each', () => {
  const a = { spacesByAtlassianTeam: { edges: [
    { node: { __typename: 'JiraSpace' } },
    { node: { __typename: 'ConfluenceSpace', key: 'TEAM', name: 'Team space' } },
    null,
  ] } };
  const b = { spacesByAtlassianTeam: { edges: [{ node: { __typename: 'ConfluenceSpace', key: 'TEAM' } }, { node: { __typename: 'ConfluenceSpace', key: 'DOCS' } }] } };
  assert.deepEqual(confluenceSpacesFrom([a, b, null]), [{ key: 'TEAM', name: 'Team space' }, { key: 'DOCS', name: undefined }]);
});

test('chooseRequirementSpaces puts graph spaces first and keeps configured ones after', () => {
  const result = chooseRequirementSpaces({
    graphSpaces: [{ key: 'TEAM' }, { key: 'SAT' }],
    configured: [{ key: 'SAT', rootId: '240' }, { key: 'DESIGN' }],
  });
  assert.deepEqual(result, { spaces: [{ key: 'TEAM' }, { key: 'SAT', rootId: '240' }, { key: 'DESIGN' }], source: 'graph+config' });
});

test('chooseRequirementSpaces falls back to configured spaces, then none', () => {
  assert.deepEqual(chooseRequirementSpaces({ graphSpaces: null, configured: [{ key: 'SAT' }] }), { spaces: [{ key: 'SAT' }], source: 'config' });
  assert.deepEqual(chooseRequirementSpaces({ graphSpaces: [], configured: [] }), { spaces: [], source: 'none' });
  assert.deepEqual(chooseRequirementSpaces({ graphSpaces: [{ key: 'TEAM' }] }), { spaces: [{ key: 'TEAM' }], source: 'graph' });
});

test('isRetryableGraphError reads the graph error extension', () => {
  assert.equal(isRetryableGraphError([{ extensions: { code: 'PERMISSION_RATE_LIMITED', retryable: true } }]), true);
  assert.equal(isRetryableGraphError([{ extensions: { classification: 'DataFetchingException' } }]), false);
  assert.equal(isRetryableGraphError(null), false);
});

test('relatedPages takes related pages, then behaviour pages, once each', () => {
  const product = {
    related: [{ id: '1', title: 'Gate' }],
    behaviours: [{ text: 'a', requirement: { id: '2', title: 'Receipts' } }, { text: 'b', requirement: { id: '1', title: 'Gate' } }, { text: 'c', requirement: null }],
  };
  assert.deepEqual(relatedPages(product), [{ id: '1', title: 'Gate' }, { id: '2', title: 'Receipts' }]);
  assert.deepEqual(relatedPages(undefined), []);
});

test('accountIdsFrom reads user connections, skipping nulls and duplicates', () => {
  const data = { atlassianTeamMembers: { edges: [{ node: { accountId: 'm' } }, null, { node: { accountId: 'p' } }, { node: { accountId: 'm' } }] } };
  assert.deepEqual(accountIdsFrom(data, 'atlassianTeamMembers'), ['m', 'p']);
  assert.deepEqual(accountIdsFrom(null, 'confluencePageOwners'), []);
});

test('rankAssignee prefers page owners over contributors, among team members only', () => {
  const result = rankAssignee({
    members: ['mayank', 'prakhar'],
    pusher: 'prakhar',
    pages: [
      { id: '1', title: 'Gate', owners: ['mayank', 'outsider'], contributors: ['prakhar', 'mayank'] },
      { id: '2', title: 'Receipts', owners: [], contributors: ['outsider'] },
    ],
  });
  assert.deepEqual(result, { accountId: 'mayank', owned: ['Gate'], contributed: [], basis: 'pages' });
});

test('rankAssignee breaks ties in favour of the pusher', () => {
  const pages = [{ id: '1', title: 'Gate', owners: [], contributors: ['mayank', 'prakhar'] }];
  assert.equal(rankAssignee({ members: ['mayank', 'prakhar'], pusher: 'prakhar', pages }).accountId, 'prakhar');
  assert.equal(rankAssignee({ members: ['mayank', 'prakhar'], pusher: null, pages }).accountId, 'mayank');
});

test('rankAssignee falls back to the pusher, or nobody', () => {
  assert.deepEqual(rankAssignee({ members: ['mayank'], pusher: 'prakhar', pages: [] }), { accountId: 'prakhar', owned: [], contributed: [], basis: 'pusher' });
  assert.equal(rankAssignee({ members: [], pusher: null, pages: [] }), null);
});

test('assignmentComment explains the choice', () => {
  assert.match(assignmentComment({ owned: ['Gate'], contributed: ['Receipts'], basis: 'pages' }), /owns Gate and contributes to Receipts/);
  assert.match(assignmentComment({ basis: 'pusher' }), /person who pushed/);
});

test('addDeveloper adds once and returns the same list when nothing changes', () => {
  const developers = ['a'];
  assert.deepEqual(addDeveloper(developers, 'b'), ['a', 'b']);
  assert.equal(addDeveloper(developers, 'a'), developers);
  assert.equal(addDeveloper(developers, null), developers);
  assert.deepEqual(addDeveloper(undefined, 'a'), ['a']);
});
