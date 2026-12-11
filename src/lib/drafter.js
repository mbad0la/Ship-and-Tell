import { chat } from '@forge/llm';
import { config } from './config';
import { buildUserPrompt, buildRefinePrompt, parseDraft, parseRefinement } from './draft-parse';

/**
 * Ask Claude (via Forge LLMs) to turn a PR into Jira tickets, and to keep them up to date.
 *
 * When the PR is raised, the model splits a snowballed branch into separate concerns and, for
 * each one, links an existing open ticket or proposes a new one. On later pushes it only refines
 * those same tickets.
 */

const SYSTEM_PROMPT = `You turn a GitHub pull request into Jira tickets for a team that codes with AI agents.
Group the commits into distinct concerns (a branch that started as a bug fix may also contain a refactor).
For each concern, either link ONE existing ticket from the candidates if it clearly covers the same work,
or propose a new ticket. Never invent ticket keys that are not in the candidates.

Respond with JSON only, no prose, matching:
{"tickets":[{"action":"link"|"create","existingKey":"ABC-1 (link only)","summary":"imperative, <80 chars (create only)",
"description":"what changed and why, 2-5 short lines (create only)","epicKey":"candidate epic key or null","commitShas":["sha", ...]}]}
Every commit must belong to exactly one ticket.`;

const REFINE_PROMPT = `You keep Jira tickets in step with a GitHub pull request that has received new commits.
The PR's tickets were drafted when it was opened. Do NOT create new tickets: assign every commit to exactly one
of the existing tickets, and rewrite each ticket's summary and description so they describe everything that
ticket's commits now do. Use only the ticket keys you are given.

Respond with JSON only, no prose, matching:
{"tickets":[{"key":"ABC-1","summary":"imperative, <80 chars","description":"what changed and why, 2-5 short lines",
"commitShas":["sha", ...]}]}`;

/** Send one system + user message to Claude and return the reply text and token usage. */
const ask = async (system, user) => {
  const response = await chat({
    model: config.llmModel(),
    max_completion_tokens: 4000,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });
  const content = response.choices?.[0]?.message?.content;
  const text = Array.isArray(content) ? content.map((part) => part.text || '').join('') : content || '';
  return { text, usage: response.usage || {} };
};

/**
 * First pass, when the PR is raised: split the work and link or propose tickets.
 * @returns {Promise<{ tickets: object[], usage: object }>} usage = tokens Ship-and-Tell itself spent.
 */
export const draftTickets = async ({ pr, commits, files, candidates }) => {
  const { text, usage } = await ask(SYSTEM_PROMPT, buildUserPrompt({ pr, commits, files, candidates }));
  // TODO: on a parse failure, retry once with the error message appended (see Forge LLMs error handling docs).
  const tickets = parseDraft(text, commits.map((c) => c.sha), candidates.map((c) => c.key));
  return { tickets, usage };
};

/**
 * Later pushes: reassign all current commits to the PR's existing tickets and refresh their text.
 * Using all commits (not just new ones) keeps the mapping right after a rebase or force-push.
 * @param {{ key: string, summary: string, description: string }[]} tickets The PR's current tickets.
 */
export const refineTickets = async ({ pr, commits, files, tickets }) => {
  const { text, usage } = await ask(REFINE_PROMPT, buildRefinePrompt({ pr, commits, files, tickets }));
  const refined = parseRefinement(text, commits.map((c) => c.sha), tickets.map((t) => t.key));
  return { tickets: refined, usage };
};
