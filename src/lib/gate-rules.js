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
 * The descriptions are shown publicly on GitHub, so they stay neutral: no ticket keys, no
 * mention of Jira or PMs. The details live on the Jira ticket.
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
    return { state: 'pending', description: 'Preparing review.' };
  }
  if (!status) {
    return { state: 'pending', description: 'Waiting for approval.' };
  }
  if (is(rejected)) {
    return { state: 'failure', description: 'Not approved.' };
  }
  if (accepted.some(is)) {
    return { state: 'success', description: 'Approved.' };
  }
  // Proposed, In Progress, or anything unexpected: not approved yet.
  return { state: 'pending', description: 'Waiting for approval.' };
};
