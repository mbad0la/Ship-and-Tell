import { fetch } from '@forge/api';
import { config, STATUS_CONTEXT } from './config';

const API = 'https://api.github.com';

/**
 * Call the GitHub REST API with the token for the repository's owner.
 * Egress to api.github.com is declared in the manifest.
 */
const github = async (owner, path, options = {}) => {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.githubToken(owner)}`,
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
  github(owner, `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);

/** Commits on a PR (GitHub returns up to 250). */
export const listPrCommits = (owner, repo, number) =>
  github(owner, `/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`);

/**
 * Set the commit status that branch protection requires before merging.
 * @param {'pending'|'success'|'failure'|'error'} state
 * @param {string} description Shown on the PR; GitHub truncates at 140 characters.
 * @param {string} [targetUrl]  Link shown next to the status, e.g. the Jira board.
 */
export const setCommitStatus = (owner, repo, sha, state, description, targetUrl) =>
  github(owner, `/repos/${owner}/${repo}/statuses/${sha}`, {
    method: 'POST',
    body: JSON.stringify({
      state,
      context: STATUS_CONTEXT,
      description: description.slice(0, 140),
      ...(targetUrl ? { target_url: targetUrl } : {}),
    }),
  });
