import api from '@forge/api';

/**
 * Spike: can background code (no signed-in user) call the Teamwork Graph *as a specific user*?
 * Drafting runs from the GitHub webhook, so automatic graph context depends on this.
 *
 * Web trigger with no user: impersonates one fixed test account (never one taken from the
 * request) and returns only statuses and counts, never graph content. Remove with the probe.
 */

const TEST_ACCOUNT_ID = '5a85d7f1899ddd34fb1123d4';
const SHIP_PROJECT_ID = '10202';

export const kgImpersonationCheck = async (_request, context) => {
  // installContext is `ari:cloud:jira::site/<cloudId>`.
  const cloudId = context?.installContext?.split('/').pop();
  const spaceAri = `ari:cloud:jira:${cloudId}:project/${SHIP_PROJECT_ID}`;
  const query = `query shipandtell_impersonationCheck($spaceAri: ID!) {
    atlassianTeamsBySpace(spaceAri: $spaceAri, first: 5) { edges { node { __typename } } } }`;

  const attempt = async (label, client) => {
    try {
      const response = await client.requestTeamworkGraph(query, { spaceAri });
      const body = await response.json().catch(() => null);
      return {
        label,
        status: response.status,
        teams: body?.data?.atlassianTeamsBySpace?.edges?.length ?? null,
        errors: body?.errors?.map((error) => error.message) ?? null,
      };
    } catch (error) {
      return { label, thrown: error.message };
    }
  };

  const results = [await attempt('asUser(accountId)', api.asUser(TEST_ACCOUNT_ID))];
  // asApp has no requestTeamworkGraph in the SDK; record that rather than call it.
  results.push({ label: 'asApp', available: typeof api.asApp().requestTeamworkGraph === 'function' });

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify({ cloudId, spaceAri, results }, null, 2),
  };
};
