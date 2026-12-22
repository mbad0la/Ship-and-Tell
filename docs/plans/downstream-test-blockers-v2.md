# Downstream test blockers (v2)

Status: building · 2026-12-22 · supersedes [downstream-test-blockers.md](downstream-test-blockers.md)

## Why a v2

The first plan took dependencies from the Teamwork Graph's Atlassian Home "depends on" edge, run by a PM through a
Rovo action. The graph probes ([kg-assignment.md](kg-assignment.md)) showed this site has **no curated query for
project dependencies**, raw `cypherQuery` is closed to apps, and `customQuery` needs a persisted query we can't
register. Background code *can* now read the graph (offline impersonation), so the user-only constraint is gone too.

## Decisions (locked)

| # | Decision | Why |
| --- | --- | --- |
| 1 | Dependencies are an **admin setting**, `DOWNSTREAM_REPOS` = `upstream=downstream1,downstream2; …` (owner/repo or repo). | No dependency edge is reachable in the graph; graph-inferred co-change needs GitHub data in the graph and has no direction. Behind `downstreamFor`, so a graph source can replace it. |
| 2 | The check runs **automatically** whenever a branch with an open PR is processed (PR raised, later pushes), before the ticket is proposed. | No graph call, so no user needed. Replaces the PM-run Rovo action. |
| 3 | Test tickets go in the **same Jira project**, labelled `downstream-test`, linked **Blocks** → shipped ticket. | The app uses one project; one project per repo isn't needed without Home projects. |
| 4 | A **function validator** on Proposed → Accepted / Rejected: no check (when the repo has dependents), a stale check, or a failed ticket refuses both; open blockers refuse Accepted only. Other moves (the app's Proposed → Blocked) pass. | The ticket's own transition is the gate; Accepted still merges. |
| 5 | The check record (issue property `ship-and-tell-downstream-check`) is pinned to each branch's head SHA; re-runs only add tickets for new dependents. | New commits can add new downstream impact; no duplicates. |

## Boundaries

- `parseDownstreamRepos(text)`, `downstreamFor(repo, map) → repos`: the dependency source.
- `planBlockers({ ownRepo, downstreamRepos, existingBlockers }) → { create, keep }`, `buildBlockerTicket(...)`,
  `evaluateTransition(...)`: pure, in `src/lib/blocker-rules.js`.
- `runDownstreamCheck(workKey, record)`, `checkTransition(...)`: `src/lib/downstream.js`.

## Test plan

- **Unit:** parsing and lookup; planning (none, existing, re-run, repo dropped); ticket text; transitions (no check,
  no check without dependents, stale, failed ticket, open blocker refuses Accepted not Rejected, Blocked passes).
- **Live:** set `Ship-and-Tell=ship-and-tell-playground` on the admin page, add the validator to both transitions,
  raise a PR in Ship-and-Tell → a "Test ship-and-tell-playground against SHIP-n" ticket blocks it → Accepted refused,
  naming it → move the test ticket to Done → Accepted works and merges.

## Deferred

- Suggest dependencies from the graph once GitHub data is in it (tickets whose PRs span repos).
- Reflect blocker state in the GitHub check description.
- Smarter impact (only when the diff touches what dependents use), via the LLM over the diff.
