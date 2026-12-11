import { refreshGate } from '../lib/gate';
import { getWork, getWorkKeysForIssue } from '../lib/store';

/**
 * Jira trigger: when a ticket's status changes (e.g. a PM moves it Proposed → Accepted),
 * recompute the GitHub gate for the open PR that carries it. This is what turns the merge
 * button green without anyone re-running a check.
 */
export const issueUpdated = async (event) => {
  const statusChanged = event.changelog?.items?.some((item) => item.fieldId === 'status' || item.field === 'status');
  if (!statusChanged) return;

  for (const key of await getWorkKeysForIssue(event.issue.key)) {
    const record = await getWork(key);
    // Stale index entries are ignored; refreshGate skips branches without an open PR.
    if (!record || record.issueKey !== event.issue.key) continue;
    const decision = await refreshGate(record);
    if (decision) console.log(`Gate for ${key} is now ${decision.state} after ${event.issue.key} changed status`);
  }
};
