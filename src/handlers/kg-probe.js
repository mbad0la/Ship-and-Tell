import api from '@forge/api';

/**
 * Spike: what does the Teamwork Graph return on this site? Runs as the viewing user (the graph
 * can't be called as the app). Every step is caught separately so one failure doesn't hide the
 * rest; results are returned raw for the issue panel to display.
 *
 * Remove once the assignment feature is built on what this finds.
 */

const graph = async (query, variables) => {
  const response = await api.asUser().requestTeamworkGraph(query, variables);
  const body = await response.json().catch(() => null);
  return { status: response.status, data: body?.data ?? null, errors: body?.errors ?? null };
};

const step = async (fn) => {
  try {
    return await fn();
  } catch (error) {
    return { thrown: error.message };
  }
};

const FIELDS = ['atlassianTeamsBySpace', 'atlassianTeamMembers', 'atlassianUserPullRequests'];

export const kgProbe = async ({ context }) => {
  const cloudId = context.cloudId;
  const projectId = context.extension?.project?.id;
  const spaceAri = `ari:cloud:jira:${cloudId}:project/${projectId}`; // format not documented; checked here
  const userAri = `ari:cloud:identity::user/${context.accountId}`;
  const result = { inputs: { spaceAri, userAri } };

  // 1. Schema: argument types and return types of the three curated fields, and the PR role enum.
  result.schema = await step(async () => {
    const res = await graph(`query shipandtell_probeSchema {
      __schema { queryType { fields { name
        args { name type { kind name ofType { kind name ofType { kind name } } } }
        type { kind name ofType { kind name } } } } }
      roles: __type(name: "AtlassianUserPullRequestRole") { enumValues { name } }
    }`);
    const fields = res.data?.__schema?.queryType?.fields?.filter((field) => FIELDS.includes(field.name)) ?? null;
    const all = res.data?.__schema?.queryType?.fields ?? [];
    // Every curated query on this site, and the full signature of any that could lead to
    // Confluence pages (directly, or through a team, space or repository link).
    const pageRelatedFields = all.filter((field) => /confluence|page|document|content|link/i.test(field.name));
    return {
      status: res.status,
      errors: res.errors,
      fields,
      roles: res.data?.roles ?? null,
      allFieldNames: all.map((field) => field.name),
      pageRelatedFields,
    };
  });

  // 2. Teams linked to this issue's space.
  result.teams = await step(() =>
    graph(
      `query shipandtell_teamsBySpace($spaceAri: ID!) { atlassianTeamsBySpace(spaceAri: $spaceAri, first: 25) {
        edges { node { __typename ... on AtlassianTeam { id displayName } } } } }`,
      { spaceAri }
    )
  );

  // 3. Members of the first team found.
  const teamAri = result.teams?.data?.atlassianTeamsBySpace?.edges?.[0]?.node?.id;
  result.members = teamAri
    ? await step(() =>
        graph(
          `query shipandtell_teamMembers($teamAri: ID!) { atlassianTeamMembers(teamAri: $teamAri, first: 25) {
            edges { node { __typename ... on AtlassianUser { id accountId name } } } } }`,
          { teamAri }
        )
      )
    : { skipped: 'no team linked to this space' };

  // 4. The viewer's own recent PRs (created or reviewed), to see whether GitHub PRs reach the graph.
  result.viewerPullRequests = await step(() =>
    graph(
      `query shipandtell_userPullRequests($userId: ID!) { atlassianUserPullRequests(userId: $userId, since: "P90D", first: 25) {
        edges { node { __typename ... on ExternalPullRequest { id title url status } } } } }`,
      { userId: userAri }
    )
  );

  return result;
};
