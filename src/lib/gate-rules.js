/**
 * Decide the GitHub commit status for a PR from the Jira status of its tickets.
 *
 * - any ticket Rejected                → failure (the dev must drop that work or argue for it)
 * - any ticket still Proposed/missing  → pending
 * - otherwise                          → success (merge button turns green)
 *
 * Pure function so it can be unit-tested without Jira or GitHub.
 */
export const decideGate = (statuses, { proposed, rejected }) => {
  const entries = Object.entries(statuses);
  if (entries.length === 0) {
    return { state: 'pending', description: 'Ship-and-Tell is drafting tickets for this PR…' };
  }

  const is = (status, name) => status?.toLowerCase() === name.toLowerCase();
  const rejectedKeys = entries.filter(([, s]) => is(s, rejected)).map(([k]) => k);
  const waitingKeys = entries.filter(([, s]) => !s || is(s, proposed)).map(([k]) => k);

  if (rejectedKeys.length > 0) {
    return { state: 'failure', description: `Rejected by PM: ${rejectedKeys.join(', ')}. Remove that work or discuss.` };
  }
  if (waitingKeys.length > 0) {
    return { state: 'pending', description: `${waitingKeys.length} ticket(s) awaiting PM acceptance: ${waitingKeys.join(', ')}` };
  }
  return { state: 'success', description: `All ${entries.length} ticket(s) accepted.` };
};
