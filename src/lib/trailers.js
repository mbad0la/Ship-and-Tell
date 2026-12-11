/**
 * Parse AI usage trailers from commit messages and roll them up into a cost summary.
 *
 * A Claude Code hook plus a git `prepare-commit-msg` hook append trailers like:
 *
 *   AI-Model: claude-sonnet-5-5
 *   AI-Tokens: 184000
 *   AI-Cost: 1.42
 *   AI-Turns: 23
 *
 * Trailers live in the last paragraph of a commit message, one `Key: value` per line.
 */

const TRAILER_KEYS = {
  'ai-model': 'model',
  'ai-tokens': 'tokens',
  'ai-cost': 'cost',
  'ai-turns': 'turns',
};

/** Parse the AI trailers from a single commit message. Returns {} when there are none. */
export const parseTrailers = (message = '') => {
  const paragraphs = message.trim().split(/\n\s*\n/);
  const lastParagraph = paragraphs[paragraphs.length - 1] || '';
  const result = {};

  for (const line of lastParagraph.split('\n')) {
    const match = line.match(/^([A-Za-z-]+):\s*(.+)$/);
    if (!match) continue;
    const field = TRAILER_KEYS[match[1].toLowerCase()];
    if (!field) continue;
    const value = match[2].trim();
    result[field] = field === 'model' ? value : Number(value);
  }

  // Drop numeric fields that did not parse, rather than storing NaN.
  for (const key of ['tokens', 'cost', 'turns']) {
    if (key in result && !Number.isFinite(result[key])) delete result[key];
  }
  return result;
};

/**
 * Sum AI usage across all commits in a PR.
 * @param {string[]} messages Commit messages.
 * @returns {{ tokens: number, cost: number, turns: number, models: string[], commitsWithUsage: number }}
 */
export const summariseUsage = (messages = []) => {
  const summary = { tokens: 0, cost: 0, turns: 0, models: [], commitsWithUsage: 0 };

  for (const message of messages) {
    const usage = parseTrailers(message);
    if (Object.keys(usage).length === 0) continue;
    summary.commitsWithUsage += 1;
    summary.tokens += usage.tokens || 0;
    summary.cost += usage.cost || 0;
    summary.turns += usage.turns || 0;
    if (usage.model && !summary.models.includes(usage.model)) summary.models.push(usage.model);
  }

  // Avoid floating point noise like 2.8400000000000003 in the UI.
  summary.cost = Math.round(summary.cost * 100) / 100;
  return summary;
};
