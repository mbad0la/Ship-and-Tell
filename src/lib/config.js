/**
 * Runtime configuration, read from Forge environment variables.
 *
 * Set these per environment with the Forge CLI (secrets with --encrypt), e.g.
 *   forge variables set --encrypt GITHUB_TOKEN <token>
 *   forge variables set --encrypt GITHUB_WEBHOOK_SECRET <secret>
 *   forge variables set JIRA_PROJECT_KEY SHIP
 */
export const config = {
  githubToken: () => process.env.GITHUB_TOKEN,
  webhookSecret: () => process.env.GITHUB_WEBHOOK_SECRET,
  projectKey: () => process.env.JIRA_PROJECT_KEY,

  // Workflow status names. "Proposed" should be the initial status of the project's workflow,
  // and the Proposed → Accepted transition should be restricted to a PM project role.
  proposedStatus: () => process.env.PROPOSED_STATUS || 'Proposed',
  rejectedStatus: () => process.env.REJECTED_STATUS || 'Rejected',
  doneStatus: () => process.env.DONE_STATUS || 'Done',
  issueType: () => process.env.ISSUE_TYPE || 'Task',

  // Model used to draft tickets. Forge LLMs lists the supported IDs.
  llmModel: () => process.env.LLM_MODEL || 'claude-sonnet-5-5',
};

/** Commit status context shown on the GitHub PR and used in branch protection. */
export const STATUS_CONTEXT = 'ship-and-tell/tickets-accepted';

/** Jira issue property that holds the receipt shown in the panel and read by Rovo. */
export const RECEIPT_PROPERTY = 'ship-and-tell-receipt';

/** Label added to every ticket the app proposes, so they're easy to filter on boards. */
export const PROPOSED_LABEL = 'ship-and-tell';
