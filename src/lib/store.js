import { kvs } from '@forge/kvs';

/**
 * Forge KVS records linking GitHub PRs and Jira issues. Every PR has exactly one ticket; a
 * ticket can be shared by several PRs (for example a follow-up fix).
 *
 *   pr:<owner>:<repo>:<number>  → { owner, repo, number, url, title, headSha, issueKey,
 *                                   issue: { action, summary, description }, drafterUsage }
 *   issue:<KEY>                 → ['<pr key>', ...]   (reverse index used by the issue-updated trigger)
 *
 * KVS keys can't contain "/", so owner/repo are joined with ":".
 */

export const prKey = (owner, repo, number) => `pr:${owner}:${repo}:${number}`;

export const getPr = (key) => kvs.get(key);

export const savePr = async (key, record) => {
  await kvs.set(key, record);
  if (!record.issueKey) return;

  // Keep the reverse index in step so a status change on the ticket can find all of its PRs.
  // TODO: this read-modify-write can race if two PRs link the same ticket at the same moment;
  // move to a KVS transaction or custom entity if that matters beyond the demo.
  const indexKey = `issue:${record.issueKey}`;
  const prKeys = (await kvs.get(indexKey)) || [];
  if (!prKeys.includes(key)) await kvs.set(indexKey, [...prKeys, key]);
};

/** All PR keys whose ticket is this issue. */
export const getPrKeysForIssue = async (issueKey) => (await kvs.get(`issue:${issueKey}`)) || [];
