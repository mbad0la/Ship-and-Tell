import { refreshGate } from '../lib/gate';
import { shouldCloseOnReject, shouldMergeOnAccept, REJECTED_PR_COMMENT } from '../lib/gate-rules';
import { closePr, commentOnPr } from '../lib/github';
import { addComment, getStatusInfo, getRecentComments, appendReceiptHistory } from '../lib/jira';
import { isAccepted } from '../lib/review-rules';
import { statusNames } from '../lib/config';
import { decisionNote } from '../lib/retro-rules';
import { checkReadiness, mergeAccepted } from '../lib/readiness';
import { getWork, getWorkKeysForIssue, saveWork } from '../lib/store';

/**
 * Jira trigger: when a ticket's status changes (e.g. a PM moves it Proposed → Accepted),
 * recompute the GitHub gate for the open PR that carries it. This is what turns the merge
 * button green without anyone re-running a check.
 *
 * An accepted ticket merges its PR (if CI is still green and no changes are requested); a
 * rejected ticket closes its PR, with a neutral comment so the author is notified.
 *
 * Accepted work isn't written back to Confluence: each receipt already names the requirement pages
 * its ticket relates to, so the Rovo agent finds what was delivered against a page from the tickets.
 */
export const issueUpdated = async (event) => {
  const statusChanged = event.changelog?.items?.some((item) => item.fieldId === 'status' || item.field === 'status');
  if (!statusChanged) return;

  const keys = await getWorkKeysForIssue(event.issue.key);
  if (keys.length === 0) return;
  const names = statusNames();
  const status = (await getStatusInfo(event.issue.key))?.name;
  const accepted = isAccepted(status, names);
  const rejected = status?.toLowerCase() === names.rejected.toLowerCase();
  if (accepted || rejected) await recordDecision(event.issue.key, accepted ? 'accepted' : 'rejected');

  for (const key of keys) {
    const record = await getWork(key);
    // Stale index entries are ignored; refreshGate skips branches without an open PR.
    if (!record || record.issueKey !== event.issue.key) continue;
    const decision = await refreshGate(record);
    if (decision) console.log(`Gate for ${key} is now ${decision.state} after ${event.issue.key} changed status`);
    if (shouldCloseOnReject(decision, record)) await closeRejectedPr(key, record);
    if (shouldMergeOnAccept(decision, record)) await mergeAcceptedPr(key, record);
  }
};

/**
 * Keep the PM's decision on the receipt, with their latest comment as the note (PMs often say why
 * when they reject). The agent uses it to explain rejections in a retro. A failure is logged only:
 * it must never get in the way of the merge or the PR being closed.
 */
const recordDecision = async (issueKey, type) => {
  const at = new Date().toISOString();
  try {
    const note = decisionNote(await getRecentComments(issueKey), at);
    await appendReceiptHistory(issueKey, { type, ...(note ? { note } : {}), at });
  } catch (error) {
    console.warn(`Could not record the ${type} decision on ${issueKey}: ${error.message}`);
  }
};

/**
 * Accepted: merge now if the PR is still ready. If it isn't (CI running or failed, changes
 * requested, conflicts), say why on the ticket. A PR still waiting for CI is merged later, when
 * its CI reports back (see work.js).
 */
const mergeAcceptedPr = async (key, record) => {
  // Remember which commit the PM accepted: a later CI pass may only merge that exact commit,
  // never a new PR or push that happens to share an accepted ticket.
  await saveWork(key, { ...record, acceptedSha: record.headSha });
  const result = await mergeAccepted(record, await checkReadiness(record));
  const pr = `${record.owner}/${record.repo}#${record.pr.number}`;
  if (result.merged) {
    console.log(`Merged ${pr} after ${record.issueKey} was accepted`);
    return;
  }
  console.warn(`Not merging ${pr} yet: ${result.reason}`);
  await addComment(record.issueKey, `Ship-and-Tell: accepted, but the PR isn't merged yet. ${result.reason}.`);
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
