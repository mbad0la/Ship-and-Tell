import { statusNames } from './config';
import { getStatuses } from './jira';
import { setCommitStatus } from './github';
import { decideGate } from './gate-rules';

/**
 * Look up the ticket's status and push the resulting commit status to the PR's head commit.
 * Does nothing for branches without an open PR: there's nothing to gate yet.
 */
export const refreshGate = async (record) => {
  if (!record.pr || record.mergedAt) return null;
  const statuses = record.issueKey ? await getStatuses([record.issueKey]) : {};
  const decision = decideGate(record.issueKey || null, statuses[record.issueKey] ?? null, statusNames());
  // TODO: set target_url to the ticket's Jira URL so reviewers can jump straight to it.
  await setCommitStatus(record.owner, record.repo, record.headSha, decision.state, decision.description);
  return decision;
};
