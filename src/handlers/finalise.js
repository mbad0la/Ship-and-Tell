import { listPrCommits } from '../lib/github';
import { transitionTo, updateReceipt } from '../lib/jira';
import { summariseUsage } from '../lib/trailers';
import { config } from '../lib/config';
import { prKey, getPr } from '../lib/store';

/**
 * Queue consumer for merged PRs: attach AI usage from commit trailers to each ticket and close it.
 */
export const finalisePr = async (event) => {
  const { owner, repo, number } = event.body;
  const record = await getPr(prKey(owner, repo, number));
  if (!record) {
    console.warn(`Merged PR ${owner}/${repo}#${number} has no Ship-and-Tell record; skipping`);
    return;
  }

  const commits = await listPrCommits(owner, repo, number);
  const messageBySha = Object.fromEntries(commits.map((c) => [c.sha, c.commit.message]));

  for (const [issueKey, { commitShas = [] }] of Object.entries(record.issues || {})) {
    // Attribute usage only from the commits the drafter assigned to this ticket.
    const usage = summariseUsage(commitShas.map((sha) => messageBySha[sha]).filter(Boolean));
    await updateReceipt(issueKey, { usage, mergedAt: new Date().toISOString() });

    const moved = await transitionTo(issueKey, config.doneStatus());
    if (!moved) console.warn(`No transition to "${config.doneStatus()}" available for ${issueKey}`);
  }
};
