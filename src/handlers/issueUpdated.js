import { refreshGate } from '../lib/gate';
import { shouldCloseOnReject, REJECTED_PR_COMMENT } from '../lib/gate-rules';
import { closePr, commentOnPr } from '../lib/github';
import { getWork, getWorkKeysForIssue, saveWork } from '../lib/store';

/**
 * Jira trigger: when a ticket's status changes (e.g. a PM moves it Proposed → Accepted),
 * recompute the GitHub gate for the open PR that carries it. This is what turns the merge
 * button green without anyone re-running a check.
 *
 * A rejected ticket also closes its PR, with a neutral comment so the author is notified.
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
    if (shouldCloseOnReject(decision, record)) await closeRejectedPr(key, record);
  }
};

/**
 * Comment first, so the author's notification says why, then close. Failures are logged rather
 * than thrown: the red check already blocks the merge, so a missing permission shouldn't break
 * the gate update for other branches on the same ticket.
 */
const closeRejectedPr = async (key, record) => {
  const { owner, repo } = record;
  const { number } = record.pr;
  try {
    await commentOnPr(owner, repo, number, REJECTED_PR_COMMENT);
    await closePr(owner, repo, number);
  } catch (error) {
    console.warn(`Could not close rejected PR ${owner}/${repo}#${number}: ${error.message}. Does the token have Pull requests: write?`);
    return;
  }
  // Remember it, so this PR is closed only once even if it's reopened or the ticket is edited.
  await saveWork(key, { ...record, closedOnRejectAt: new Date().toISOString() });
  console.log(`Closed ${owner}/${repo}#${number} after ${record.issueKey} was rejected`);
};
