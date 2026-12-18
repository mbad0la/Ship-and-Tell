import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { RECEIPT_PROPERTY } from '../lib/config';
import { kgProbe } from './kg-probe';

const resolver = new Resolver();

/**
 * Issue panel: load this issue's receipt. Runs as the viewing user, so Jira's own
 * permission checks apply.
 */
resolver.define('getReceipt', async ({ context }) => {
  const issueKey = context.extension.issue.key;
  const response = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${RECEIPT_PROPERTY}`, {
      headers: { Accept: 'application/json' },
    });
  if (response.status === 404) return null; // No receipt: not a Ship-and-Tell ticket (yet).
  if (!response.ok) throw new Error(`Could not load receipt (${response.status})`);
  return (await response.json()).value;
});

// Spike: raw Teamwork Graph results for this issue's space and viewer (see kg-probe.js).
resolver.define('kgProbe', kgProbe);

export const handler = resolver.getDefinitions();
