import { fetch } from '@forge/api';
import { config, STATUS_CONTEXT } from './config';

const API = 'https://api.github.com';

/** Call the GitHub REST API with the app's token. Egress to api.github.com is declared in the manifest. */
const github = async (path, options = {}) => {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.githubToken()}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  if (!response.ok) {
    // Log status and path only; never log the token or response bodies that may contain code.
    throw new Error(`GitHub ${options.method || 'GET'} ${path} failed: ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
};

/**
 * Everything on a branch that isn't on the base branch: commits (up to 250) and changed files.
 * Used for branches with or without a PR, so ticket drafting works the same either way.
 */
export const compareBranch = (owner, repo, base, head) =>
  github(`/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);

/** Commits on a PR (GitHub returns up to 250). */
export const listPrCommits = (owner, repo, number) =>
  github(`/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`);

/**
 * Set the commit status that branch protection requires before merging.
 * @param {'pending'|'success'|'failure'|'error'} state
 * @param {string} description Shown on the PR; GitHub truncates at 140 characters.
 * @param {string} [targetUrl]  Link shown next to the status, e.g. the Jira board.
 */
export const setCommitStatus = (owner, repo, sha, state, description, targetUrl) =>
  github(`/repos/${owner}/${repo}/statuses/${sha}`, {
    method: 'POST',
    body: JSON.stringify({
      state,
      context: STATUS_CONTEXT,
      description: description.slice(0, 140),
      ...(targetUrl ? { target_url: targetUrl } : {}),
    }),
  });

/**
 * GitHub Actions workflow runs for a commit. Needs the token's Actions: read permission.
 * Check runs would also cover non-Actions CI, but fine-grained tokens can't be given the Checks
 * permission (GitHub Apps only), so they always get 403 there.
 */
export const listWorkflowRuns = async (owner, repo, sha) =>
  (await github(`/repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100`)).workflow_runs || [];

/** Commit statuses on a commit (older CI integrations, and our own review/approval). */
export const listStatuses = async (owner, repo, sha) =>
  (await github(`/repos/${owner}/${repo}/commits/${sha}/status?per_page=100`)).statuses || [];

/** Reviews on a PR, oldest first. */
export const listPrReviews = (owner, repo, number) =>
  github(`/repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`);

/** Comment on a PR. PRs share issue numbers, so this uses the issue comments endpoint. */
export const commentOnPr = (owner, repo, number, body) =>
  github(`/repos/${owner}/${repo}/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body }) });

/** Close a PR without merging it. Its branch is left in place. */
export const closePr = (owner, repo, number) =>
  github(`/repos/${owner}/${repo}/pulls/${number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) });

/**
 * Merge a PR. `sha` must be the PR's current head, so a commit pushed after review is never
 * merged unseen (GitHub answers 409 instead). Needs the token's Contents: write permission.
 * @param {'merge' | 'squash' | 'rebase'} method
 */
export const mergePr = (owner, repo, number, sha, method) =>
  github(`/repos/${owner}/${repo}/pulls/${number}/merge`, { method: 'PUT', body: JSON.stringify({ sha, merge_method: method }) });

/** Is the token accepted by GitHub at all? (Fine-grained tokens don't report their permissions.) */
export const checkToken = () => github('/rate_limit');
