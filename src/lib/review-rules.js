/**
 * Is a PR ready for a PM to look at? Pure rules, so they can be unit-tested without GitHub or Jira.
 *
 * A ticket only reaches Proposed when its PR is reviewable: CI is green and no reviewer has asked
 * for changes. Failing CI or a "Request changes" review moves the ticket to Blocked until fixed.
 */

const same = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();

// Check run conclusions that count as passing. Anything else that has completed is a failure
// (failure, timed_out, cancelled, action_required, startup_failure, stale).
const PASSING_CONCLUSIONS = ['success', 'neutral', 'skipped'];

/**
 * Decide readiness for a PR's head commit.
 *
 * @param {object} args
 * @param {{ name: string, status: string, conclusion: string | null }[]} args.checkRuns CI runs on the commit
 *   (GitHub Actions workflow runs, see latestPerWorkflow).
 * @param {{ context: string, state: string }[]} args.statuses From GET /commits/{sha}/status (`statuses`).
 * @param {{ user: { login: string }, state: string }[]} args.reviews From GET /pulls/{n}/reviews, oldest first.
 * @param {string} args.ownContext Our own commit status context, which must never count as CI.
 * @returns {{ state: 'ready' | 'waiting' | 'blocked', reason: string }}
 */
export const decideReadiness = ({ checkRuns = [], statuses = [], reviews = [], ownContext }) => {
  const failedChecks = checkRuns.filter((run) => run.status === 'completed' && !PASSING_CONCLUSIONS.includes(run.conclusion));
  const runningChecks = checkRuns.filter((run) => run.status !== 'completed');

  const ciStatuses = statuses.filter((status) => status.context !== ownContext);
  const failedStatuses = ciStatuses.filter((status) => status.state === 'failure' || status.state === 'error');
  const pendingStatuses = ciStatuses.filter((status) => status.state === 'pending');

  const failed = [...failedChecks.map((run) => run.name), ...failedStatuses.map((status) => status.context)];
  if (failed.length > 0) return { state: 'blocked', reason: `CI failed: ${failed.join(', ')}` };

  // Only a reviewer's latest decision counts: a later approval or a dismissal clears an earlier
  // "Request changes". Plain comments are not decisions and are skipped.
  const latestByReviewer = new Map();
  for (const review of reviews) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latestByReviewer.set(review.user?.login, review.state);
  }
  const requesting = [...latestByReviewer].filter(([, state]) => state === 'CHANGES_REQUESTED').map(([login]) => login);
  if (requesting.length > 0) return { state: 'blocked', reason: `Changes requested by ${requesting.map((login) => `@${login}`).join(', ')}` };

  const running = [...runningChecks.map((run) => run.name), ...pendingStatuses.map((status) => status.context)];
  if (running.length > 0) return { state: 'waiting', reason: `CI running: ${running.join(', ')}` };

  // No checks at all counts as passing: repos without CI keep working, and get gated as soon
  // as they add a workflow.
  return { state: 'ready', reason: checkRuns.length + ciStatuses.length > 0 ? 'CI passed' : 'No CI checks' };
};

/**
 * Where should the ticket go for this readiness? Returns the target status name, or null to
 * leave it. Only tickets still in flight move: Accepted and Rejected are a PM's final decision.
 *
 * @param {'ready' | 'waiting' | 'blocked'} readiness
 * @param {string | null} status The ticket's current status name.
 * @param {{ inProgress: string, proposed: string, blocked: string, rejected: string, accepted: string[] }} names
 */
export const decideReadyMove = (readiness, status, names) => {
  const inFlight = [names.inProgress, names.proposed, names.blocked].some((name) => same(status, name));
  if (!inFlight) return null;
  if (readiness === 'ready' && !same(status, names.proposed)) return names.proposed;
  if (readiness === 'blocked' && !same(status, names.blocked)) return names.blocked;
  return null; // waiting, or already where it belongs
};

/**
 * One run per workflow: the most recently created. A workflow re-triggered on the same commit
 * (e.g. run again by hand) creates a new run, and only its result counts. Re-running jobs keeps
 * the same run, whose status GitHub updates in place.
 *
 * @param {{ workflow_id: number, name: string, status: string, conclusion: string | null, created_at: string }[]} runs
 * @returns {{ name: string, status: string, conclusion: string | null }[]}
 */
export const latestPerWorkflow = (runs = []) => {
  const latest = new Map();
  for (const run of runs) {
    const current = latest.get(run.workflow_id);
    if (!current || run.created_at > current.created_at) latest.set(run.workflow_id, run);
  }
  return [...latest.values()].map(({ name, status, conclusion }) => ({ name, status, conclusion }));
};

/** Is this one of the workflow's accepted statuses (case-insensitive)? */
export const isAccepted = (status, names) => names.accepted.some((name) => same(status, name));
