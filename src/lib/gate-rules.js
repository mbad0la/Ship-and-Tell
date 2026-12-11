/**
 * Decide the GitHub commit status for a PR from the Jira status of its one ticket.
 *
 * - no ticket yet          → pending (still drafting)
 * - ticket Rejected        → failure (the PM refused this PR's work)
 * - ticket Proposed/missing → pending (waiting for the PM)
 * - otherwise              → success (merge button turns green)
 *
 * Pure function so it can be unit-tested without Jira or GitHub.
 *
 * @param {string|null} issueKey The PR's ticket, or null if it hasn't been drafted.
 * @param {string|null} status   The ticket's current Jira status name (null if it was deleted).
 */
export const decideGate = (issueKey, status, { proposed, rejected }) => {
  const is = (name) => status?.toLowerCase() === name.toLowerCase();

  if (!issueKey) {
    return { state: 'pending', description: 'Ship-and-Tell drafts this PR\'s ticket when the PR is raised.' };
  }
  if (is(rejected)) {
    return { state: 'failure', description: `${issueKey} was rejected by a PM. Discuss it, or close this PR.` };
  }
  if (!status) {
    return { state: 'pending', description: `${issueKey} could not be found in Jira.` };
  }
  if (is(proposed)) {
    return { state: 'pending', description: `${issueKey} is awaiting PM acceptance.` };
  }
  return { state: 'success', description: `${issueKey} accepted (${status}).` };
};
