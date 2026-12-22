// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS, SECRET_NAMES, validateSettings, applyPlain, effectiveValue, settingsView } from '../src/lib/settings-rules.js';
import { checkWorkflowStatuses } from '../src/lib/admin-rules.js';

test('the secrets are the GitHub token and webhook secret', () => {
  assert.deepEqual(SECRET_NAMES, ['GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET']);
  assert.equal(new Set(SETTINGS.map((def) => def.name)).size, SETTINGS.length);
});

test('validateSettings splits plain values and secrets, trims, and treats empty as clear', () => {
  const result = validateSettings({ JIRA_PROJECT_KEY: ' SHIP ', MERGE_METHOD: '', GITHUB_TOKEN: 'ghp_x' });
  assert.deepEqual(result, { plain: { JIRA_PROJECT_KEY: 'SHIP', MERGE_METHOD: null }, secrets: { GITHUB_TOKEN: 'ghp_x' }, errors: [] });
});

test('validateSettings rejects unknown names, bad options, bad project keys and non-text', () => {
  const { errors, plain } = validateSettings({ NOPE: 'x', MERGE_METHOD: 'fast-forward', JIRA_PROJECT_KEY: 'ship', LLM_MODEL: 42 });
  assert.equal(errors.length, 4);
  assert.deepEqual(plain, {});
});

test('applyPlain sets and clears saved values', () => {
  assert.deepEqual(applyPlain({ A: '1', B: '2' }, { A: null, C: '3' }), { B: '2', C: '3' });
});

test('effectiveValue prefers the admin page, then the Forge variable', () => {
  assert.equal(effectiveValue({ X: 'app' }, { X: 'var' }, 'X'), 'app');
  assert.equal(effectiveValue({ X: ' ' }, { X: 'var' }, 'X'), 'var');
  assert.equal(effectiveValue({}, {}, 'X'), undefined);
});

test('settingsView never returns secret values and says where each value comes from', () => {
  const view = settingsView({
    saved: { JIRA_PROJECT_KEY: 'SHIP' },
    savedSecrets: ['GITHUB_TOKEN'],
    env: { GITHUB_TOKEN: 'from-var', GITHUB_WEBHOOK_SECRET: 'whsec', MERGE_METHOD: 'squash' },
  });
  const row = (name) => view.find((item) => item.name === name);
  assert.equal(row('JIRA_PROJECT_KEY').source, 'app');
  assert.equal(row('JIRA_PROJECT_KEY').value, 'SHIP');
  assert.equal(row('GITHUB_TOKEN').source, 'app');
  assert.equal(row('GITHUB_WEBHOOK_SECRET').source, 'variable');
  assert.equal(row('MERGE_METHOD').source, 'variable');
  assert.equal(row('MERGE_METHOD').variableValue, 'squash');
  assert.equal(row('LLM_MODEL').source, 'default');
  assert.equal(row('REQUIREMENTS_BY_REPO').source, 'unset');
  assert.ok(!JSON.stringify(view).includes('from-var') && !JSON.stringify(view).includes('whsec'));
});

test('checkWorkflowStatuses flags missing statuses, case-insensitively', () => {
  const names = { inProgress: 'In Progress', proposed: 'Proposed', blocked: 'Blocked', rejected: 'Rejected', accepted: ['Accepted'] };
  const result = checkWorkflowStatuses(['in progress', 'Proposed', 'Accepted', 'Rejected'], names);
  assert.deepEqual(result.filter((item) => !item.present).map((item) => item.status), ['Blocked']);
});
