import api, { route } from '@forge/api';
import { config, RECEIPT_PROPERTY } from '../lib/config';

/**
 * Rovo action: return the receipts for every issue in a sprint, so the retro agent can
 * reason about planned vs emergent work, AI cost and drift.
 *
 * Runs as the user who is chatting with the agent, so they only see issues they can access.
 */
export const getSprintReceipts = async (payload) => {
  const sprintClause = payload?.sprintId ? `sprint = ${Number(payload.sprintId)}` : 'sprint in openSprints()';
  const jql = `project = "${config.projectKey()}" AND ${sprintClause} ORDER BY created ASC`;

  const response = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults: 100, fields: ['summary', 'status', 'labels'], properties: [RECEIPT_PROPERTY] }),
  });
  if (!response.ok) return { error: `Could not search the sprint (${response.status}).` };

  const { issues = [] } = await response.json();
  // TODO: paginate with nextPageToken for sprints with more than 100 issues.

  return {
    sprint: payload?.sprintId || 'active sprint',
    issues: issues.map((issue) => {
      const receipt = issue.properties?.[RECEIPT_PROPERTY] || null;
      return {
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        origin: receipt?.origin || 'planned (no PR receipt)',
        pr: receipt?.pr?.url || null,
        shipped: receipt?.shipped || null,
        aiUsage: receipt?.usage || null,
      };
    }),
  };
};
