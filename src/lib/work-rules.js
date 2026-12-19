/**
 * Pure rules for the branch → ticket lifecycle. No Forge imports, so they can be unit-tested.
 *
 *   first push on a branch → ticket found or created, moved to In Progress
 *   later pushes           → same ticket refined
 *   PR raised              → ticket moved to Proposed once CI is green and no changes are requested,
 *                            otherwise Blocked (see review-rules.js); then a PM decides
 *   PM accepts             → PR check passes
 */

const same = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();

/**
 * Should this GitHub push create or refine a ticket?
 * @returns {{ track: boolean, reason?: string, branch?: string }}
 */
export const shouldTrackPush = ({ ref, deleted, defaultBranch, senderType, commitCount, ignoredPrefixes = [] }) => {
  if (!ref?.startsWith('refs/heads/')) return { track: false, reason: 'not a branch (tag or other ref)' };
  const branch = ref.slice('refs/heads/'.length);
  if (deleted) return { track: false, reason: 'branch deleted', branch };
  if (branch === defaultBranch) return { track: false, reason: 'push to the default branch', branch };
  if (senderType === 'Bot') return { track: false, reason: 'pushed by a bot', branch };
  if (ignoredPrefixes.some((prefix) => branch.startsWith(prefix))) return { track: false, reason: 'ignored branch prefix', branch };
  if (!commitCount) return { track: false, reason: 'no new commits', branch };
  return { track: true, branch };
};

/**
 * When a PR is raised, should its ticket move to Proposed? Only if work is still in flight:
 * a ticket the PM already accepted, rejected or closed keeps its status.
 */
export const shouldPropose = (status, names) =>
  !same(status, names.proposed) &&
  !same(status, names.rejected) &&
  !names.accepted.some((accepted) => same(status, accepted));

/**
 * When a branch first links an existing ticket, should it move to In Progress? Only from the
 * "to do" category (e.g. To Do, Backlog). Tickets further along keep their status.
 */
export const shouldStart = (statusCategoryKey) => statusCategoryKey === 'new';

/**
 * Can Ship-and-Tell rewrite this ticket's summary and description during a refine?
 * Only tickets it created, and only before a PM has acted on them.
 */
export const canRewrite = ({ createdByApp, status, statusCategoryKey }, names) =>
  createdByApp && (same(status, names.inProgress) || same(status, names.proposed) || statusCategoryKey === 'new');

/**
 * GitHub branch names can contain "/" and other characters Forge KVS keys don't allow,
 * so encode them (base64url only uses A-Z, a-z, 0-9, "-" and "_").
 */
export const encodeBranch = (branch) => Buffer.from(branch, 'utf8').toString('base64url');

/**
 * The Jira remote link that shows a ticket's PR in Jira's own "links" section.
 *
 * `globalId` identifies the PR, so posting again updates the same link (e.g. to mark it
 * merged) instead of adding a second one. Jira sets any field left out to null, so the
 * whole link is always sent.
 *
 * @param {{ owner: string, repo: string, number: number, url: string, title: string }} pr
 * @param {boolean} merged  Merged PRs show as resolved (struck through) in Jira.
 */
export const buildPrRemoteLink = ({ owner, repo, number, url, title }, merged = false) => ({
  globalId: `github-pr=${owner}/${repo}#${number}`.slice(0, 255),
  application: { type: 'com.github', name: 'GitHub' },
  relationship: 'Pull request',
  object: {
    url,
    title: `${repo}#${number}`,
    summary: title,
    icon: { url16x16: 'https://github.com/favicon.ico', title: 'Pull request' },
    status: { resolved: merged, icon: { url16x16: 'https://github.com/favicon.ico', title: merged ? 'Merged' : 'Open' } },
  },
});

/** Add a GitHub login to the people who pushed to a branch: once each, in the order they appeared. */
export const addPusher = (pushers = [], login) => (login && !pushers.includes(login) ? [...pushers, login] : pushers);

/**
 * Footer for descriptions Ship-and-Tell writes: where the work lives (the PR once there is one,
 * otherwise the branch) and who pushed it. Ticket reporters are the app, so this is how a reader
 * finds the people behind the work. GitHub logins only: no lookup of Jira accounts.
 */
export const buildSourceFooter = ({ owner, repo, branch, pr, pushers = [] }) =>
  [
    pr ? `From PR: ${pr.url}` : `From branch: https://github.com/${owner}/${repo}/tree/${branch}`,
    ...(pushers.length > 0 ? [`Pushed by ${pushers.map((login) => `@${login}`).join(', ')}`] : []),
  ].join('\n');

/**
 * GitHub timestamp → Jira date-only value ("2026-12-19T00:06:18Z" → "2026-12-19"), in UTC like
 * GitHub's own timestamps. Returns null for anything that isn't a valid timestamp.
 */
export const toJiraDate = (timestamp) => {
  const date = new Date(timestamp ?? NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};
