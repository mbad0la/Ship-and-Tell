import { kvs } from '@forge/kvs';

/**
 * Forge KVS records linking GitHub PRs and Jira issues.
 *
 *   pr:<owner>:<repo>:<number>  → { owner, repo, number, url, title, headSha, issues: { KEY: { commitShas, action } } }
 *   issue:<KEY>                 → '<pr key>'   (reverse index used by the issue-updated trigger)
 *
 * KVS keys can't contain "/", so owner/repo are joined with ":".
 */

export const prKey = (owner, repo, number) => `pr:${owner}:${repo}:${number}`;

export const getPr = (key) => kvs.get(key);

export const savePr = async (key, record) => {
  await kvs.set(key, record);
  // Keep the reverse index in step so a status change on any ticket can find its PR.
  await Promise.all(Object.keys(record.issues || {}).map((issueKey) => kvs.set(`issue:${issueKey}`, key)));
};

export const getPrKeyForIssue = (issueKey) => kvs.get(`issue:${issueKey}`);
