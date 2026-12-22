import api, { route } from '@forge/api';
import { config, RECEIPT_PROPERTY } from '../lib/config';
import { buildRetroJql } from '../lib/retro-rules';

/**
 * Rovo action: return the receipts for the work under review, so the retro agent can reason
 * about planned vs emergent work, drift, and how shipped work relates to the product requirements.
 *
 * Scope is a sprint when `sprintId` is given, otherwise the last `days` days (default 14),
 * which is what Kanban teams need since they have no sprints.
 *
 * Runs as the user who is chatting with the agent, so they only see issues they can access.
 */
export const getReceipts = async (payload) => {
  const { jql, scope } = buildRetroJql({ projectKey: config.projectKey(), sprintId: payload?.sprintId, days: payload?.days });

  const response = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults: 100, fields: ['summary', 'status', 'labels'], properties: [RECEIPT_PROPERTY] }),
  });
  if (!response.ok) return { error: `Could not search for tickets (${response.status}).` };

  const { issues = [] } = await response.json();
  // TODO: paginate with nextPageToken when there are more than 100 issues.

  return {
    scope,
    issues: issues.map((issue) => {
      const receipt = issue.properties?.[RECEIPT_PROPERTY] || null;
      return {
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        origin: receipt?.origin || 'planned (no PR receipt)',
        pr: receipt?.pr?.url || null,
        shipped: receipt?.shipped || null,
        userImpact: receipt?.product?.userImpact || null,
        relatedRequirements: (receipt?.product?.related || []).map((page) => page.title),
        detachedFromPr: receipt?.detachedAt ? receipt.detachedReason : null,
      };
    }),
  };
};
