import api, { route } from '@forge/api';
import { config } from './config';
import { pickAccountId, teamIdsFrom, confluenceSpacesFrom, isRetryableGraphError, accountIdsFrom, rankAssignee } from './graph-rules';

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

const TEAM_MEMBERS = `query shipandtell_teamMembers($teamAri: ID!) {
  atlassianTeamMembers(teamAri: $teamAri, first: 25) { edges { node { __typename ... on AtlassianUser { accountId } } } } }`;

const PAGE_PEOPLE = `query shipandtell_pagePeople($pageAri: ID!) {
  confluencePageOwners(id: $pageAri, first: 10) { edges { node { __typename ... on AtlassianUser { accountId } } } }
  confluencePageContributors(id: $pageAri, first: 25) { edges { node { __typename ... on AtlassianUser { accountId } } } } }`;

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
  // Permission checks are often briefly unavailable (PERMISSION_RATE_LIMITED, marked retryable):
  // back off 2 s, 4 s, then 8 s before giving up.
  let result = await once();
  for (const delay of [2000, 4000, 8000]) {
    if (!isRetryableGraphError(result.errors)) return result;
    await new Promise((resolve) => setTimeout(resolve, delay));
    result = await once();
  }
  return result;
};

// installContext is `ari:cloud:jira::site/<cloudId>`.
const cloudIdOf = (installContext) => {
  const cloudId = String(installContext || '').split('/').pop();
  if (!cloudId) throw new Error('no cloud id in the install context');
  return cloudId;
};

/** The graph id of this app's Jira space (project). */
const jiraSpaceAri = async (installContext) => {
  const project = await jiraAsApp(route`/rest/api/3/project/${config.projectKey()}`);
  return `ari:cloud:jira:${cloudIdOf(installContext)}:project/${project.id}`;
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
    const spaceAri = await jiraSpaceAri(installContext);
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

/**
 * Who should pick up a new ticket (see rankAssignee): the members of the team(s) linked to this
 * app's Jira space, ranked by how much they own or edit the requirement pages the ticket relates
 * to. Read as `accountId` (the pusher), who is also the fallback.
 *
 * @param {{ accountId: string, installContext: string, pages: { id: string, title?: string }[] }} args
 * @returns {Promise<ReturnType<typeof rankAssignee> | null>} null when the graph couldn't be asked.
 */
export const suggestAssignee = async ({ accountId, installContext, pages = [] }) => {
  try {
    const spaceAri = await jiraSpaceAri(installContext);
    const teams = await graphAs(accountId, TEAMS_BY_SPACE, { spaceAri });
    const memberLists = await Promise.all(teamIdsFrom(teams.data).map((teamAri) => graphAs(accountId, TEAM_MEMBERS, { teamAri })));
    const members = [...new Set(memberLists.flatMap((result) => accountIdsFrom(result.data, 'atlassianTeamMembers')))];
    // If the graph couldn't answer, say nothing: falling back to the pusher would claim nobody on the
    // team knows the work, which we can't tell.
    // (An error with no results means no answer; errors alongside results, e.g. one null member, are fine.)
    const unanswered = [
      ...(teams.errors?.length && teamIdsFrom(teams.data).length === 0 ? [teams] : []),
      ...memberLists.filter((result) => result.errors?.length && accountIdsFrom(result.data, 'atlassianTeamMembers').length === 0),
    ];
    if (unanswered.length > 0) {
      console.warn(`Graph unavailable for the assignee: ${unanswered[0].errors.map((e) => e.message).join('; ')}`);
      return null;
    }

    const cloudId = cloudIdOf(installContext);
    const withPeople = await Promise.all(pages.map(async (page) => {
      const result = await graphAs(accountId, PAGE_PEOPLE, { pageAri: `ari:cloud:confluence:${cloudId}:page/${page.id}` });
      if (result.errors?.length) console.warn(`Graph: people on page ${page.id}: ${result.errors.map((e) => e.message).join('; ')}`);
      const owners = accountIdsFrom(result.data, 'confluencePageOwners');
      const contributors = accountIdsFrom(result.data, 'confluencePageContributors');
      if (result.errors?.length && owners.length + contributors.length === 0) throw new Error(`no answer for page ${page.id}`);
      return { ...page, owners, contributors };
    }));
    console.log(`Graph: ${members.length} team member(s), ${withPeople.length} related page(s) for the assignee`);
    return rankAssignee({ members, pages: withPeople, pusher: accountId });
  } catch (error) {
    console.warn(`Could not suggest an assignee from the Teamwork Graph: ${error.message}`);
    return null;
  }
};
