import { config } from './config';
import { getStatuses } from './jira';
import { setCommitStatus } from './github';
import { decideGate } from './gate-rules';

/** Look up the PR's ticket status and push the resulting commit status to the PR's head commit. */
export const refreshGate = async (record) => {
  const statuses = record.issueKey ? await getStatuses([record.issueKey]) : {};
  const decision = decideGate(record.issueKey || null, statuses[record.issueKey] ?? null, {
    proposed: config.proposedStatus(),
    rejected: config.rejectedStatus(),
  });
  // TODO: set target_url to the ticket's Jira URL so reviewers can jump straight to it.
  await setCommitStatus(record.owner, record.repo, record.headSha, decision.state, decision.description);
  return decision;
};
