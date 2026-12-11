/**
 * Decide the GitHub commit status for a PR from the Jira status of its one ticket.
 *
 * - no ticket yet                 → pending (still drafting)
 * - ticket Rejected               → failure (the PM refused this PR's work)
 * - ticket in an accepted status  → success (merge button turns green)
 * - anything else                 → pending (Proposed, In Progress, missing…)
 *
 * Only explicitly accepted statuses pass, so a misconfigured workflow keeps the PR blocked
 * rather than letting it through.
 *
 * Pure function so it can be unit-tested without Jira or GitHub.
 *
 * @param {string|null} issueKey The PR's ticket, or null if it hasn't been drafted.
 * @param {string|null} status   The ticket's current Jira status name (null if it was deleted).
 * @param {{ proposed: string, rejected: string, accepted: string[] }} names
 */
export const decideGate = (issueKey, status, { proposed, rejected, accepted }) => {
  const is = (name) => status?.toLowerCase() === name.toLowerCase();

  if (!issueKey) {
    return { state: 'pending', description: 'Ship-and-Tell is preparing this PR\'s ticket.' };
  }
  if (!status) {
    return { state: 'pending', description: `${issueKey} could not be found in Jira.` };
  }
  if (is(rejected)) {
    return { state: 'failure', description: `${issueKey} was rejected by a PM. Discuss it, or close this PR.` };
  }
  if (accepted.some(is)) {
    return { state: 'success', description: `${issueKey} accepted (${status}).` };
  }
  if (is(proposed)) {
    return { state: 'pending', description: `${issueKey} is awaiting PM acceptance.` };
  }
  return { state: 'pending', description: `${issueKey} is ${status}; it needs a PM to accept it.` };
};
