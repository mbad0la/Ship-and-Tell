// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickPusherEmail, pickAccountId, teamIdsFrom, confluenceSpacesFrom, chooseRequirementSpaces, isRetryableGraphError,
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
