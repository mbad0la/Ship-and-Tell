/**
 * Pure rules for the branch → ticket lifecycle. No Forge imports, so they can be unit-tested.
 *
 *   first push on a branch → ticket found or created, moved to In Progress
 *   later pushes           → same ticket refined
 *   PR raised              → ticket moved to Proposed (PM decides)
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
