import api, { route } from '@forge/api';
import { config, RECEIPT_PROPERTY } from '../lib/config';
import { buildRetroJql, toRetroIssue, allRequirementSpaces, toCatalogueEntry } from '../lib/retro-rules';
import { getRequirements } from '../lib/confluence';

/**
 * Rovo actions for the Ship-and-Tell agent. Both run as the user who is chatting with the agent,
 * so they only see the tickets and pages they're allowed to see.
 */

/**
 * get-receipts: the receipts for the work under review, so the agent can reason about planned vs
 * emergent work, friction (blocked, rejected, scope changes), drift, and how shipped work relates
 * to the product requirements.
 *
 * Scope is a sprint when `sprintId` is given, otherwise the last `days` days (default 14),
 * which is what Kanban teams need since they have no sprints.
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
    issues: issues.map((issue) => toRetroIssue(issue, issue.properties?.[RECEIPT_PROPERTY] || null)),
  };
};

/**
 * get-requirements: every configured requirement page (title, space, last updated, a short
 * excerpt), so the agent can tell which requirements got work, which were untouched, and where
 * shipped work isn't covered. Optionally limited to one space.
 *
 * The spaces are the ones Ship-and-Tell is configured with (CONFLUENCE_SPACE_KEYS and
 * REQUIREMENTS_BY_REPO). Read as the user: pages they can't open are simply not listed.
 */
export const getRequirementCatalog = async (payload) => {
  const wanted = (payload?.spaceKey || '').trim().toUpperCase();
  const spaces = allRequirementSpaces(config.requirementSpaces())
    .filter((space) => !wanted || space.key.toUpperCase() === wanted);
  if (spaces.length === 0) {
    return { error: wanted ? `${wanted} is not one of the configured requirement spaces.` : 'No requirement spaces are configured.' };
  }

  const pages = await getRequirements(spaces, { asUser: true });
  if (!pages) return { error: 'Could not read the requirement spaces from Confluence.' };

  return {
    spaces: spaces.map((space) => space.key),
    // Pages without text (section pages that only list their children) aren't requirements.
    requirements: pages.filter((page) => page.text.trim()).map((page) => toCatalogueEntry(page)),
  };
};
