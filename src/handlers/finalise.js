import { updateReceipt, getStatuses, addComment } from '../lib/jira';
import { statusNames } from '../lib/config';
import { linkPr } from './work';
import { getWorkForPr, saveWork } from '../lib/store';

/**
 * Queue consumer for merged PRs: record the merge on the ticket's receipt, mark the branch as
 * merged and show the PR as merged in the ticket's links.
 *
 * Accepted is the final status, so the ticket isn't moved. If the PR was merged before a PM
 * accepted the ticket (possible where the check isn't enforced), say so on the ticket.
 */
export const finalisePr = async (event) => {
  const { owner, repo, number } = event.body;
  const found = await getWorkForPr(owner, repo, number);
  const record = found?.record;
  if (!record?.issueKey) {
    console.warn(`Merged PR ${owner}/${repo}#${number} has no Ship-and-Tell ticket; skipping`);
    return;
  }

  await updateReceipt(record.issueKey, { mergedAt: new Date().toISOString() });

  // Mark the PR as merged so later status changes on the ticket stop updating its checks.
  await saveWork(found.key, { ...record, mergedAt: new Date().toISOString() });

  // Show the PR as merged in the ticket's links (same link, updated in place).
  if (record.pr) await linkPr(record.issueKey, { owner, repo, ...record.pr }, true);

  const { [record.issueKey]: status } = await getStatuses([record.issueKey]);
  const accepted = statusNames().accepted.some((name) => name.toLowerCase() === status?.toLowerCase());
  if (!accepted) {
    await addComment(record.issueKey, `Ship-and-Tell: PR #${number} was merged before a PM accepted this ticket (status: ${status || 'unknown'}).`);
    console.warn(`${owner}/${repo}#${number} merged while ${record.issueKey} was ${status}`);
  }
};
