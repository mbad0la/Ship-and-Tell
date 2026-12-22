/**
 * Pure rules for using the Teamwork Graph (Atlassian's knowledge graph) while drafting tickets.
 * No Forge or network calls here, so they can be unit-tested; see graph.js for the calls.
 *
 * The graph tells us which Confluence spaces belong to the team that owns the Jira space. Those
 * spaces hold the team's product docs, and drafting relates each change to them.
 */

// GitHub's privacy addresses (e.g. 123+login@users.noreply.github.com) never match an Atlassian
// account, so they are skipped rather than looked up.
const isUsableEmail = (email) =>
  typeof email === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !/noreply\.github\.com$|^noreply@github\.com$/i.test(email);

/**
 * Whose eyes the graph is read through: the pusher's email from the push event, or else the
 * newest commit author's email (pull_request events carry no email). Assumes GitHub emails
 * match Atlassian account emails.
 *
 * @param {{ pusherEmail?: string, commits?: { commit?: { author?: { email?: string } } }[] }} args
 *   `commits` as returned by GitHub's compare API, oldest first.
 * @returns {string | null}
 */
export const pickPusherEmail = ({ pusherEmail, commits = [] }) => {
  if (isUsableEmail(pusherEmail)) return pusherEmail;
  for (let i = commits.length - 1; i >= 0; i -= 1) {
    const email = commits[i]?.commit?.author?.email;
    if (isUsableEmail(email)) return email;
  }
  return null;
};

/**
 * The Atlassian account for an email, from Jira's user search results. Prefers an exact email
 * match; when the site hides emails from apps, a single active human result is taken as the match.
 *
 * @param {{ accountId: string, accountType?: string, active?: boolean, emailAddress?: string }[]} users
 * @returns {string | null}
 */
export const pickAccountId = (users = [], email = '') => {
  const humans = (users || []).filter((user) => user?.accountType === 'atlassian' && user.active !== false);
  const exact = humans.find((user) => user.emailAddress && user.emailAddress.toLowerCase() === email.toLowerCase());
  if (exact) return exact.accountId;
  return humans.length === 1 && !humans[0].emailAddress ? humans[0].accountId : null;
};

/**
 * Team ids from an `atlassianTeamsBySpace` response. Null nodes (the graph sometimes returns one
 * with an error alongside the good edges) are skipped.
 */
export const teamIdsFrom = (data) =>
  (data?.atlassianTeamsBySpace?.edges || []).map((edge) => edge?.node?.id).filter(Boolean);

/**
 * Confluence spaces from one or more `spacesByAtlassianTeam` responses, as the
 * `{ key }` list getRequirements expects. Jira spaces and duplicates are dropped.
 *
 * @returns {{ key: string, name?: string }[]}
 */
export const confluenceSpacesFrom = (responses = []) => {
  const seen = new Map();
  for (const data of responses) {
    for (const edge of data?.spacesByAtlassianTeam?.edges || []) {
      const node = edge?.node;
      if (node?.__typename !== 'ConfluenceSpace' || !node.key) continue;
      if (!seen.has(node.key)) seen.set(node.key, { key: node.key, name: node.name || undefined });
    }
  }
  return [...seen.values()];
};

/**
 * Which Confluence spaces to read requirements from. The team's spaces from the graph come first;
 * spaces configured for the repo are kept after them (a configured entry wins when both name the
 * same space, because it can limit the space to a page subtree). With no graph answer, the
 * configured spaces are used on their own, as before the graph was wired in.
 *
 * @param {{ graphSpaces?: { key: string }[] | null, configured?: { key: string, rootId?: string }[] }} args
 * @returns {{ spaces: { key: string, rootId?: string }[], source: 'graph' | 'graph+config' | 'config' | 'none' }}
 */
export const chooseRequirementSpaces = ({ graphSpaces, configured = [] }) => {
  const fromGraph = graphSpaces || [];
  if (fromGraph.length === 0) return { spaces: configured, source: configured.length > 0 ? 'config' : 'none' };
  const configuredKeys = new Map(configured.map((space) => [space.key, space]));
  const spaces = [
    ...fromGraph.map((space) => configuredKeys.get(space.key) || { key: space.key }),
    ...configured.filter((space) => !fromGraph.some((graphSpace) => graphSpace.key === space.key)),
  ];
  return { spaces, source: configured.length > 0 ? 'graph+config' : 'graph' };
};

/** Did the graph say the failure is temporary (e.g. PERMISSION_RATE_LIMITED)? */
export const isRetryableGraphError = (errors) => (errors || []).some((error) => error?.extensions?.retryable === true);

/**
 * The requirement pages a drafted ticket relates to: its "related" pages and the pages its
 * behaviours serve, once each, in that order.
 *
 * @param {{ related?: { id: string, title?: string }[], behaviours?: { requirement?: { id: string, title?: string } | null }[] }} product
 * @returns {{ id: string, title?: string }[]}
 */
export const relatedPages = (product) => {
  const pages = new Map();
  for (const page of product?.related || []) if (page?.id && !pages.has(page.id)) pages.set(page.id, { id: page.id, title: page.title });
  for (const behaviour of product?.behaviours || []) {
    const page = behaviour?.requirement;
    if (page?.id && !pages.has(page.id)) pages.set(page.id, { id: page.id, title: page.title });
  }
  return [...pages.values()];
};

/**
 * Account ids from a user connection (`atlassianTeamMembers`, `confluencePageOwners`,
 * `confluencePageContributors`), skipping null nodes and duplicates.
 */
export const accountIdsFrom = (data, field) => [
  ...new Set((data?.[field]?.edges || []).map((edge) => edge?.node?.accountId).filter(Boolean)),
];

/**
 * Who should pick up the ticket: the team member most involved with the requirement pages the
 * change relates to. Owning a page counts 2, contributing to one counts 1; only the team's
 * members are considered. Ties go to the pusher, then to whoever was listed first.
 * With no one involved, the pusher is suggested if they could be matched to an account.
 *
 * @param {{ members: string[], pages: { id: string, title?: string, owners: string[], contributors: string[] }[], pusher?: string | null }} args
 * @returns {{ accountId: string, owned: string[], contributed: string[], basis: 'pages' | 'pusher' } | null}
 *   `owned` / `contributed` are the titles of the pages behind the choice.
 */
export const rankAssignee = ({ members = [], pages = [], pusher = null }) => {
  const scores = new Map();
  const score = (accountId) => {
    if (!scores.has(accountId)) scores.set(accountId, { accountId, points: 0, owned: [], contributed: [] });
    return scores.get(accountId);
  };
  for (const page of pages) {
    const title = page.title || page.id;
    for (const accountId of page.owners || []) {
      if (!members.includes(accountId)) continue;
      const entry = score(accountId);
      entry.points += 2;
      entry.owned.push(title);
    }
    for (const accountId of page.contributors || []) {
      if (!members.includes(accountId) || (page.owners || []).includes(accountId)) continue;
      const entry = score(accountId);
      entry.points += 1;
      entry.contributed.push(title);
    }
  }
  const ranked = [...scores.values()].sort((a, b) =>
    b.points - a.points || (b.accountId === pusher) - (a.accountId === pusher) || members.indexOf(a.accountId) - members.indexOf(b.accountId));
  if (ranked.length > 0) {
    const { accountId, owned, contributed } = ranked[0];
    return { accountId, owned, contributed, basis: 'pages' };
  }
  return pusher ? { accountId: pusher, owned: [], contributed: [], basis: 'pusher' } : null;
};

/** The ticket comment explaining an assignment made from the graph. */
export const assignmentComment = ({ owned = [], contributed = [], basis }) => {
  if (basis === 'pusher') return 'Ship-and-Tell assigned this ticket to the person who pushed the work: no one on the team owns or edits the requirement pages it relates to.';
  const parts = [
    owned.length > 0 ? `owns ${owned.join(', ')}` : null,
    contributed.length > 0 ? `contributes to ${contributed.join(', ')}` : null,
  ].filter(Boolean);
  return `Ship-and-Tell assigned this ticket from the Teamwork Graph: on the team that owns this space, the assignee ${parts.join(' and ')}, the requirement pages this work relates to.`;
};

/**
 * Add a developer's account id to the list (same array back when it's already there or empty, so
 * callers can skip a write).
 */
export const addDeveloper = (developers = [], accountId) =>
  accountId && !developers.includes(accountId) ? [...developers, accountId] : developers;
