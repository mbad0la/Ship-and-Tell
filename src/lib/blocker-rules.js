/**
 * Rules for downstream test blockers.
 *
 * When a change ships in one repo, every repo that depends on it (set on the admin page, see
 * DOWNSTREAM_REPOS) gets a test ticket that "blocks" the shipped ticket. A workflow validator then
 * keeps the shipped ticket from being accepted until those tests are done, and from being decided
 * at all until the check has run against its latest commits.
 *
 * Pure functions, so they can be unit-tested without Jira or KVS. Where the dependencies come from
 * is deliberately not their concern: today an admin setting, later perhaps the Teamwork Graph.
 */

/** Jira status category key for finished work ("Done" column, whatever the status is called). */
const DONE_CATEGORY = 'done';

const sameName = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const repoName = (value) => String(value || '').trim().toLowerCase();

/**
 * Parse DOWNSTREAM_REPOS: "upstream=downstream1,downstream2; other=…". Repos are written as
 * "owner/repo" or just "repo", case-insensitive.
 *
 * @returns {Map<string, string[]>} upstream → downstream repos, as written.
 */
export const parseDownstreamRepos = (value = '') =>
  new Map(
    String(value || '')
      .split(';')
      .map((entry) => entry.split('='))
      .filter(([upstream, downstream]) => upstream?.trim() && downstream?.trim())
      .map(([upstream, downstream]) => [repoName(upstream), downstream.split(',').map((repo) => repo.trim()).filter(Boolean)]),
  );

/** The repos that depend on this one: its "owner/repo" entry, else its bare-name entry, else none. */
export const downstreamFor = ({ owner, repo }, map = new Map()) =>
  map.get(repoName(`${owner}/${repo}`)) || map.get(repoName(repo)) || [];

/** "owner/repo" and "repo" name the same repo when the repo parts match. */
const sameRepo = (a, b) => {
  const [x, y] = [repoName(a), repoName(b)];
  return x === y || x.split('/').pop() === y.split('/').pop();
};

/**
 * Decide which downstream repos still need a test ticket.
 *
 * Re-running the check must not create duplicates, so a repo that already has a blocker from an
 * earlier run keeps it, even if that blocker is already done: its result still stands.
 *
 * @param {object}   args
 * @param {string}   args.ownRepo          "owner/repo" of the shipped work (never blocks itself).
 * @param {string[]} args.downstreamRepos  Repos that depend on it.
 * @param {{ issueKey: string, repo: string }[]} args.existingBlockers Blockers from earlier runs.
 * @returns {{ create: string[], keep: { issueKey: string, repo: string }[] }}
 */
export const planBlockers = ({ ownRepo, downstreamRepos = [], existingBlockers = [] }) => {
  const create = [];
  for (const repo of downstreamRepos) {
    if (sameRepo(repo, ownRepo)) continue;
    if (existingBlockers.some((blocker) => sameRepo(blocker.repo, repo))) continue;
    if (create.some((planned) => sameRepo(planned, repo))) continue;
    create.push(repo);
  }
  // Blockers for repos that are no longer downstream are dropped from the check (their tickets
  // stay in Jira); only current dependents gate the shipped ticket.
  const keep = existingBlockers.filter((blocker) => downstreamRepos.some((repo) => sameRepo(repo, blocker.repo)));
  return { create, keep };
};

/**
 * The test ticket for one downstream repo.
 *
 * @param {{ downstreamRepo: string, upstreamRepo: string, shipped: { key: string, summary?: string }, pr?: { number: number, url: string } }} args
 * @returns {{ summary: string, description: string }}
 */
export const buildBlockerTicket = ({ downstreamRepo, upstreamRepo, shipped, pr }) => ({
  summary: `Test ${downstreamRepo} against ${shipped.key}${shipped.summary ? `: ${shipped.summary}` : ''}`.slice(0, 255),
  description: [
    `${shipped.key} changes ${upstreamRepo}, which ${downstreamRepo} depends on.`,
    `Check that ${downstreamRepo} still works with this change${pr?.url ? ` (${pr.url})` : ''}, then move this ticket to Done.`,
    `${shipped.key} can't be accepted until this ticket is done.`,
    'Created by Ship-and-Tell from the downstream repos set on its admin page.',
  ].join('\n'),
});

/**
 * Decide whether a ticket may move from Proposed to Accepted or Rejected.
 *
 * - The downstream check must have run (its record exists, even if there were no dependents).
 * - It must have run against the current head commit of every branch linked to the ticket; a later
 *   push could have touched code other repos depend on. (The check re-runs on every push, so this
 *   only bites in the seconds after a push.)
 * - Accepting additionally needs every blocker to be done. Rejecting doesn't wait for downstream
 *   tests: there is nothing to test once refused.
 *
 * Other moves (e.g. the app's own Proposed → Blocked when CI fails) are always allowed.
 * Messages are shown to the PM in Jira, so they name tickets and say what to do next.
 *
 * @param {object} args
 * @param {string} args.fromStatus   Status the ticket is leaving.
 * @param {string} args.targetStatus Status it is moving to.
 * @param {{ heads?: Record<string, string> } | null} args.checkRecord The stored check result.
 * @param {{ key: string, headSha?: string }[]} args.workRecords Branches linked to the ticket.
 * @param {{ issueKey: string, statusCategory: string, status?: string }[]} args.blockers The check's blockers, with
 *   their current status name and category. A blocker is done in an accepted status, or in any "done"-category
 *   status other than the rejected one (a failed test must not let the change through).
 * @param {boolean} args.hasDownstream Whether any of the ticket's repos has downstream repos set. Without
 *   any, a missing check record isn't an error (e.g. tickets proposed before the check existed).
 * @param {{ proposed: string, accepted: string[], rejected: string }} args.names Workflow status names.
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export const evaluateTransition = ({ fromStatus, targetStatus, checkRecord, workRecords = [], blockers = [], hasDownstream = true, names }) => {
  if (!sameName(fromStatus, names.proposed)) return { ok: true };
  const accepting = names.accepted.some((name) => sameName(name, targetStatus));
  if (!accepting && !sameName(targetStatus, names.rejected)) return { ok: true };

  if (!checkRecord) {
    if (!hasDownstream) return { ok: true };
    return { ok: false, message: 'The downstream check hasn\'t run for this ticket yet. It runs when the PR is raised or updated: push a commit, or mark the PR as draft and ready again.' };
  }

  // A test ticket that couldn't be created would otherwise let the change through untested.
  if (checkRecord.failed?.length > 0) {
    return { ok: false, message: `Ship-and-Tell couldn't create downstream test tickets for ${checkRecord.failed.join(', ')}. Push a commit to retry, or check the app's logs.` };
  }

  const heads = checkRecord.heads || {};
  // A branch without a recorded head yet has nothing new to check.
  const stale = workRecords.some((work) => work.headSha && heads[work.key] !== work.headSha);
  if (stale) {
    return { ok: false, message: 'New commits were pushed after the downstream check. It re-runs on its own; try again in a minute.' };
  }

  if (accepting) {
    const done = (blocker) => names.accepted.some((name) => sameName(name, blocker.status))
      || (blocker.statusCategory === DONE_CATEGORY && !sameName(blocker.status, names.rejected));
    const open = blockers.filter((blocker) => !done(blocker)).map((blocker) => blocker.issueKey);
    if (open.length > 0) {
      return { ok: false, message: `Downstream tests are still open: ${open.join(', ')}. Finish them before accepting.` };
    }
  }

  return { ok: true };
};
