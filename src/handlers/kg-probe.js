import api, { route } from '@forge/api';

/**
 * Spike: what does the Teamwork Graph return on this site? Runs as the viewing user (the graph
 * can't be called as the app). Every step is caught separately so one failure doesn't hide the
 * rest; results are returned raw for the issue panel to display.
 *
 * Remove once the assignment feature is built on what this finds.
 */

const once = async (query, variables) => {
  const response = await api.asUser().requestTeamworkGraph(query, variables);
  const body = await response.json().catch(() => null);
  return { status: response.status, data: body?.data ?? null, errors: body?.errors ?? null };
};

// The graph sometimes answers PERMISSION_RATE_LIMITED (marked retryable): wait briefly and retry once.
const graph = async (query, variables) => {
  const first = await once(query, variables);
  if (!first.errors?.some((error) => error.extensions?.retryable)) return first;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return { ...(await once(query, variables)), retried: true };
};

const step = async (fn) => {
  try {
    return await fn();
  } catch (error) {
    return { thrown: error.message };
  }
};

const FIELDS = ['atlassianTeamsBySpace', 'atlassianTeamMembers', 'atlassianUserPullRequests'];

// Render a GraphQL type reference as written in SDL, e.g. `[AtlassianUserContentRole!]` or `ID!`.
const typeName = (type) => {
  if (!type) return '?';
  if (type.kind === 'NON_NULL') return `${typeName(type.ofType)}!`;
  if (type.kind === 'LIST') return `[${typeName(type.ofType)}]`;
  return type.name;
};

// `name(arg: Type, ...): ReturnType`, one line per query.
const signature = (field) =>
  `${field.name}(${field.args.map((arg) => `${arg.name}: ${typeName(arg.type)}`).join(', ')}): ${typeName(field.type)}`;

// Queries the explorer doesn't call: raw/custom query languages, lookups by unknown ids, and the
// ones the steps above already run.
const EXPLORE_SKIP = ['echo', 'cypherQuery', 'customQuery', 'objects', 'atlassianGoalByAri', ...FIELDS];

export const kgProbe = async ({ context }) => {
  const cloudId = context.cloudId;
  const projectId = context.extension?.project?.id;
  const spaceAri = `ari:cloud:jira:${cloudId}:project/${projectId}`; // format not documented; checked here
  const userAri = `ari:cloud:identity::user/${context.accountId}`;
  const issueAri = `ari:cloud:jira:${cloudId}:issue/${context.extension?.issue?.id}`;
  const result = { inputs: { spaceAri, userAri, issueAri } };

  // 1. Schema: a one-line signature for every curated query, plus the PR role enum.
  let queryFields = [];
  result.schema = await step(async () => {
    const res = await graph(`query shipandtell_probeSchema {
      __schema { queryType { fields { name
        args { name type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }
        type { kind name ofType { kind name } } } } }
      roles: __type(name: "AtlassianUserPullRequestRole") { enumValues { name } }
    }`);
    queryFields = res.data?.__schema?.queryType?.fields ?? [];
    return {
      status: res.status,
      errors: res.errors,
      roles: res.data?.roles ?? null,
      signatures: queryFields.map(signature),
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

  // 5. Pages the viewer has worked on: the shape of atlassianUserContent (role enum, node types).
  result.contentSchema = await step(async () => {
    const res = await graph(`query shipandtell_probeContentSchema {
      roles: __type(name: "AtlassianUserContentRole") { enumValues { name } }
      connection: __type(name: "AtlassianUserContentConnection") { fields { name
        type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }
    }`);
    return { status: res.status, errors: res.errors, ...res.data };
  });

  // 6. The viewer's own content from the last 90 days; __typename shows which node types come back.
  result.viewerContent = await step(() =>
    graph(
      `query shipandtell_userContent($userId: ID!) { atlassianUserContent(userId: $userId, since: "P90D", first: 25) {
        edges { node { __typename } } } }`,
      { userId: userAri }
    )
  );

  // 7. Explore: call every other connection query whose required arguments can be filled from this
  // issue's context, and record which node types come back. Answers "what could we query?".
  const valueFor = (field, arg) => {
    if (arg.name === 'userId') return userAri;
    if (arg.name === 'spaceAri') return spaceAri;
    if (arg.name === 'teamAri' || (arg.name === 'id' && /team/i.test(field.name))) return teamAri;
    if (arg.name === 'id' && field.name.startsWith('jiraWorkItem')) return issueAri;
    if (arg.name === 'since' || arg.name === 'window') return 'P90D';
    return undefined;
  };
  result.explore = {};
  const typenames = new Set();
  // Calls run in parallel: a resolver has about 25 seconds in total.
  const calls = [];
  for (const field of queryFields) {
    if (EXPLORE_SKIP.includes(field.name) || !/Connection$/.test(typeName(field.type).replace('!', ''))) continue;
    const required = field.args.filter((arg) => arg.type.kind === 'NON_NULL');
    const missing = required.filter((arg) => valueFor(field, arg) === undefined).map((arg) => arg.name);
    if (missing.length > 0) {
      result.explore[field.name] = { skipped: `no value for ${missing.join(', ')}` };
      continue;
    }
    const variables = Object.fromEntries(required.map((arg) => [arg.name, valueFor(field, arg)]));
    const declared = required.map((arg) => `$${arg.name}: ${typeName(arg.type)}`).join(', ');
    const passed = [...required.map((arg) => `${arg.name}: $${arg.name}`), ...(field.args.some((arg) => arg.name === 'first') ? ['first: 5'] : [])].join(', ');
    const opName = `shipandtell_${field.name}`.slice(0, 100);
    calls.push(step(async () => {
      const res = await graph(`query ${opName}${declared ? `(${declared})` : ''} { ${field.name}(${passed}) { edges { node { __typename } } } }`, variables);
      const nodes = res.data?.[field.name]?.edges?.map((edge) => edge.node?.__typename) ?? null;
      nodes?.forEach((name) => name && typenames.add(name));
      return { status: res.status, count: nodes?.length ?? null, nodeTypes: nodes ? [...new Set(nodes)] : null, errors: res.errors };
    }).then((outcome) => { result.explore[field.name] = outcome; }));
  }
  await Promise.all(calls);

  // 8. Fields of every node type that came back, so real queries can select them.
  result.nodeTypes = await step(async () => {
    const out = {};
    await Promise.all([...typenames].map(async (name) => {
      const res = await graph(`query shipandtell_probeType($name: String!) { __type(name: $name) { fields { name type { kind name ofType { kind name } } } } }`, { name });
      out[name] = res.data?.__type?.fields?.map((field) => `${field.name}: ${typeName(field.type)}`) ?? res.errors;
    }));
    return out;
  });

  // 9. Follow the viewer's Confluence content: fetch ids for the node types step 7 found, then ask
  // the graph for each page's linked pages, owners and contributors.
  const contentTypes = result.explore?.atlassianUserContent?.nodeTypes ?? [];
  const withId = contentTypes.filter((name) => result.nodeTypes?.[name]?.some?.((field) => field.startsWith('id:')));
  result.pages = withId.length === 0
    ? { skipped: `no content node types with an id (found: ${contentTypes.join(', ') || 'none'})` }
    : await step(async () => {
        const fragments = withId.map((name) => `... on ${name} { id }`).join(' ');
        const res = await graph(
          `query shipandtell_userPages($userId: ID!) { atlassianUserContent(userId: $userId, since: "P90D", first: 5) {
            edges { node { __typename ${fragments} } } } }`,
          { userId: userAri }
        );
        const ids = res.data?.atlassianUserContent?.edges?.map((edge) => edge.node?.id).filter(Boolean) ?? [];
        const first = ids[0];
        if (!first) return { contentErrors: res.errors, ids };
        const follow = async (field) => {
          const out = await graph(`query shipandtell_${field}($id: ID!) { ${field}(id: $id, first: 5) { edges { node { __typename } } } }`, { id: first });
          return { nodeTypes: out.data?.[field]?.edges?.map((edge) => edge.node?.__typename) ?? null, errors: out.errors };
        };
        const [linked, owners, contributors] = await Promise.all(
          ['confluencePageLinkedConfluencePages', 'confluencePageOwners', 'confluencePageContributors'].map(follow)
        );
        return { ids, firstPage: first, linked, owners, contributors };
      });

  // 9b. Start from real pages instead: the three most recently edited Confluence pages the viewer
  // can see (Confluence REST, as the viewer), then ask the graph about each page's people and links.
  result.pagesFromConfluence = await step(async () => {
    const response = await api.asUser().requestConfluence(route`/wiki/api/v2/pages?limit=3&sort=-modified-date`);
    const body = await response.json().catch(() => null);
    const pages = body?.results?.map((page) => ({ id: page.id, title: page.title, spaceId: page.spaceId })) ?? [];
    if (pages.length === 0) return { status: response.status, pages };
    const typenames = new Set();
    const ask = async (field, id) => {
      const res = await graph(`query shipandtell_${field}($id: ID!) { ${field}(id: $id, first: 5) { edges { node { __typename } } } }`, { id });
      const nodes = res.data?.[field]?.edges?.map((edge) => edge.node?.__typename) ?? null;
      nodes?.forEach((name) => name && typenames.add(name));
      return { count: nodes?.length ?? null, nodeTypes: nodes ? [...new Set(nodes)] : null, errors: res.errors };
    };
    const PAGE_FIELDS = ['confluencePageLinkedConfluencePages', 'confluencePageCreator', 'confluencePageOwners', 'confluencePageContributors'];
    const perPage = await Promise.all(pages.map(async (page) => {
      const ari = `ari:cloud:confluence:${cloudId}:page/${page.id}`; // format not documented; checked here
      const answers = await Promise.all(PAGE_FIELDS.map((field) => ask(field, ari)));
      return { ...page, ari, ...Object.fromEntries(PAGE_FIELDS.map((field, i) => [field, answers[i]])) };
    }));
    const types = {};
    await Promise.all([...typenames].map(async (name) => {
      const res = await graph(`query shipandtell_probeType($name: String!) { __type(name: $name) { fields { name type { kind name ofType { kind name } } } } }`, { name });
      types[name] = res.data?.__type?.fields?.map((field) => `${field.name}: ${typeName(field.type)}`) ?? res.errors;
    }));
    return { pages: perPage, nodeTypes: types };
  });

  // 10. Raw Cypher: is it open to this app? The connection's shape, then one tiny query.
  result.cypher = await step(async () => {
    const shape = await graph(`query shipandtell_cypherShape { __type(name: "CypherQueryConnection") { fields { name
      type { kind name ofType { kind name ofType { kind name } } } } } }`);
    const run = await graph(`query shipandtell_cypherTry { cypherQuery(query: "MATCH (n) RETURN n LIMIT 1", first: 1) { __typename } }`);
    return {
      connectionFields: shape.data?.__type?.fields?.map((field) => `${field.name}: ${typeName(field.type)}`) ?? shape.errors,
      tryStatus: run.status,
      tryData: run.data,
      tryErrors: run.errors,
    };
  });

  return result;
};
