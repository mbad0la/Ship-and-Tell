/**
 * Runtime configuration, read from Forge environment variables.
 *
 * Set these per environment with the Forge CLI. Encrypted values are prompted for, never
 * passed as arguments:
 *   forge variables set -e development --encrypt GITHUB_TOKEN
 *   forge variables set -e development --encrypt GITHUB_WEBHOOK_SECRET
 *   forge variables set -e development JIRA_PROJECT_KEY SHIP
 *
 * Repositories owned by different GitHub accounts can use their own token and webhook secret
 * (a fine-grained token only reaches one owner's repositories). Suffix the variable with the
 * owner's login in upper case, with anything other than letters and digits replaced by "_":
 *   forge variables set -e development --encrypt GITHUB_TOKEN_PRAKHARCODE
 *   forge variables set -e development --encrypt GITHUB_WEBHOOK_SECRET_PRAKHARCODE
 * Owners without their own variables use GITHUB_TOKEN and GITHUB_WEBHOOK_SECRET.
 */
const list = (value, fallback) =>
  (value || fallback)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** Name of an owner-specific variable, e.g. ("GITHUB_TOKEN", "my-org") → "GITHUB_TOKEN_MY_ORG". */
export const ownerVariable = (name, owner) => `${name}_${owner.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/** The owner's own value for a credential if one is set, otherwise the shared one. */
const forOwner = (name, owner) => (owner && process.env[ownerVariable(name, owner)]) || process.env[name];

export const config = {
  githubToken: (owner) => forOwner('GITHUB_TOKEN', owner),
  webhookSecret: (owner) => forOwner('GITHUB_WEBHOOK_SECRET', owner),
  projectKey: () => process.env.JIRA_PROJECT_KEY,

  // Workflow status names: In Progress → Proposed → Accepted / Rejected. A branch's ticket is
  // In Progress while work happens, moves to Proposed when its PR is raised, and a PM (only)
  // moves it to Accepted or Rejected. Accepted is final: merging doesn't move the ticket.
  inProgressStatus: () => process.env.IN_PROGRESS_STATUS || 'In Progress',
  proposedStatus: () => process.env.PROPOSED_STATUS || 'Proposed',
  rejectedStatus: () => process.env.REJECTED_STATUS || 'Rejected',
  // Statuses that let the PR merge. Anything else keeps the check pending.
  acceptedStatuses: () => list(process.env.ACCEPTED_STATUSES, 'Accepted'),
  issueType: () => process.env.ISSUE_TYPE || 'Task',

  // Branches that never get a ticket (bots, release tooling). Comma-separated prefixes.
  ignoredBranchPrefixes: () => list(process.env.IGNORED_BRANCH_PREFIXES, 'dependabot/,renovate/'),

  // Model used to draft tickets. Forge LLMs lists the supported IDs.
  llmModel: () => process.env.LLM_MODEL || 'claude-sonnet-5-5',
};

/** The workflow status names, in the shape the pure rule helpers expect. */
export const statusNames = () => ({
  inProgress: config.inProgressStatus(),
  proposed: config.proposedStatus(),
  rejected: config.rejectedStatus(),
  accepted: config.acceptedStatuses(),
});

/**
 * Commit status context shown on the GitHub PR and used in branch protection.
 * Deliberately generic, like the status descriptions (see gate-rules.js): PRs on public repos
 * are visible to anyone, and the check shouldn't reveal how the approval works.
 */
export const STATUS_CONTEXT = 'review/approval';

/** Jira issue property that holds the receipt shown in the panel and read by Rovo. */
export const RECEIPT_PROPERTY = 'ship-and-tell-receipt';

/** Label added to every ticket the app creates, so they're easy to filter on boards. */
export const PROPOSED_LABEL = 'ship-and-tell';
