import { refreshGate } from '../lib/gate';
import { getPr, getPrKeysForIssue } from '../lib/store';

/**
 * Jira trigger: when a ticket's status changes (e.g. a PM moves it Proposed → Accepted),
 * recompute the GitHub gate for every PR whose ticket it is. This is what turns the merge
 * button green without anyone re-running a check.
 */
export const issueUpdated = async (event) => {
  const statusChanged = event.changelog?.items?.some((item) => item.fieldId === 'status' || item.field === 'status');
  if (!statusChanged) return;

  const prKeys = await getPrKeysForIssue(event.issue.key);
  for (const prKey of prKeys) {
    const record = await getPr(prKey);
    // Merged PRs no longer need a check, and stale index entries are ignored.
    if (!record || record.mergedAt || record.issueKey !== event.issue.key) continue;
    const decision = await refreshGate(record);
    console.log(`Gate for ${prKey} is now ${decision.state} after ${event.issue.key} changed status`);
  }
};
