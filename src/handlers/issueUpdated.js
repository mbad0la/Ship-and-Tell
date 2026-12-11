import { refreshGate } from '../lib/gate';
import { getPr, getPrKeyForIssue } from '../lib/store';

/**
 * Jira trigger: when a ticket's status changes (e.g. a PM moves it Proposed → Accepted),
 * recompute the GitHub gate for the PR it came from. This is what turns the merge button
 * green without anyone re-running a check.
 */
export const issueUpdated = async (event) => {
  const statusChanged = event.changelog?.items?.some((item) => item.fieldId === 'status' || item.field === 'status');
  if (!statusChanged) return;

  const prKey = await getPrKeyForIssue(event.issue.key);
  if (!prKey) return; // Not a Ship-and-Tell ticket.

  const record = await getPr(prKey);
  if (!record) return;

  const decision = await refreshGate(record);
  console.log(`Gate for ${prKey} is now ${decision.state} after ${event.issue.key} changed status`);
};
