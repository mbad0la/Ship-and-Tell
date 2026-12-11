import { config } from './config';
import { getStatuses } from './jira';
import { setCommitStatus } from './github';
import { decideGate } from './gate-rules';

/** Look up ticket statuses and push the resulting commit status to the PR's head commit. */
export const refreshGate = async (record) => {
  const statuses = await getStatuses(Object.keys(record.issues || {}));
  const decision = decideGate(statuses, { proposed: config.proposedStatus(), rejected: config.rejectedStatus() });
  // TODO: set target_url to a filtered Jira board/JQL link for these tickets.
  await setCommitStatus(record.owner, record.repo, record.headSha, decision.state, decision.description);
  return decision;
};
