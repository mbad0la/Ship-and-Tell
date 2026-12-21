import api, { route } from '@forge/api';
import { config } from './config';
import { pickAccountId, teamIdsFrom, confluenceSpacesFrom, isRetryableGraphError } from './graph-rules';

/**
 * Teamwork Graph calls made while drafting a ticket.
 *
 * The graph only answers as a user, and drafting runs in the background with no user signed in,
 * so calls are made as the pusher with `asUser(accountId)` ("offline impersonation"). That needs
 * `allowImpersonation: true` on each graph scope in manifest.yml. Results are what that person
 * is allowed to see.
 *
 * Every function here returns null instead of throwing: the graph only adds context, and a
 * ticket must still be drafted without it.
 */

// Curated graph queries must be named `<company>_<operation>`; anonymous queries are rejected.
const TEAMS_BY_SPACE = `query shipandtell_teamsBySpace($spaceAri: ID!) {
  atlassianTeamsBySpace(spaceAri: $spaceAri, first: 5) { edges { node { __typename ... on AtlassianTeam { id } } } } }`;

const SPACES_BY_TEAM = `query shipandtell_spacesByTeam($teamAri: ID!) {
  spacesByAtlassianTeam(teamAri: $teamAri, first: 25) { edges { node { __typename ... on ConfluenceSpace { key name } } } } }`;

const jiraAsApp = async (path) => {
  const response = await api.asApp().requestJira(path, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Jira request failed: ${response.status}`);
  return response.json();
};

/** The Atlassian account behind an email (see pickAccountId), or null. Needs read:jira-user. */
export const findAccountIdByEmail = async (email) => {
  try {
    const users = await jiraAsApp(route`/rest/api/3/user/search?query=${email}&maxResults=5`);
    return pickAccountId(users, email);
  } catch (error) {
    console.warn(`Could not look up the Atlassian account for a pusher email: ${error.message}`);
    return null;
  }
};

/** Run one graph query as `accountId`, retrying once when the graph says the error is temporary. */
const graphAs = async (accountId, query, variables) => {
  const once = async () => {
    const response = await api.asUser(accountId).requestTeamworkGraph(query, variables);
    const body = await response.json().catch(() => null);
    return { data: body?.data ?? null, errors: body?.errors ?? null };
  };
  const first = await once();
  if (!isRetryableGraphError(first.errors)) return first;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return once();
};

/**
 * The Confluence spaces of the team(s) linked to this app's Jira space, as seen by `accountId`:
 * Jira space → `atlassianTeamsBySpace` → each team → `spacesByAtlassianTeam`.
 *
 * @param {string} accountId Whose view of the graph to use.
 * @param {string} installContext The function context's installContext, which carries the cloud id.
 * @returns {Promise<{ key: string, name?: string }[] | null>} null when the graph couldn't be asked.
 */
export const teamConfluenceSpaces = async (accountId, installContext) => {
  try {
    // installContext is `ari:cloud:jira::site/<cloudId>`.
    const cloudId = String(installContext || '').split('/').pop();
    if (!cloudId) throw new Error('no cloud id in the install context');
    const project = await jiraAsApp(route`/rest/api/3/project/${config.projectKey()}`);
    const spaceAri = `ari:cloud:jira:${cloudId}:project/${project.id}`;

    const teams = await graphAs(accountId, TEAMS_BY_SPACE, { spaceAri });
    if (teams.errors?.length) console.warn(`Graph: teams for ${config.projectKey()}: ${teams.errors.map((e) => e.message).join('; ')}`);
    const teamIds = teamIdsFrom(teams.data);
    if (teamIds.length === 0) return [];

    const perTeam = await Promise.all(teamIds.map((teamAri) => graphAs(accountId, SPACES_BY_TEAM, { teamAri })));
    perTeam.filter((result) => result.errors?.length).forEach((result) =>
      console.warn(`Graph: spaces for a team: ${result.errors.map((e) => e.message).join('; ')}`));
    return confluenceSpacesFrom(perTeam.map((result) => result.data));
  } catch (error) {
    console.warn(`Could not read the team's spaces from the Teamwork Graph: ${error.message}`);
    return null;
  }
};
