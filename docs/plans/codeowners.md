# Code owners on the ticket, and their approval

Status: locked · 2026-12-18 · builds on [ci-review-gate](ci-review-gate.md)

## Idea

When a branch changes paths that a repo's `CODEOWNERS` assigns to people, those people go on the ticket, and the
ticket only reaches a PM once they have all approved the PR in GitHub.

## Decisions (locked)

| # | Decision | Why |
| --- | --- | --- |
| 1 | Owners go in a multi-user custom field **"Code owners"** on the ticket. | Jira has one Assignee; a field shows on the board, is filterable (`"Code owners" = currentUser()`), and drives the approval rule. |
| 2 | Owners approve in **GitHub reviews**. Readiness adds: every required owner's latest review is APPROVED. | No duplicate approval UI; GitHub's "Require review from Code Owners" can enforce the merge side too. |
| 3 | The **PR author is never a required approver.** | GitHub doesn't allow approving your own PR; a sole-owner author would otherwise never be ready. |
| 4 | Owners are **recomputed on every push** (changed paths can change). | The field always reflects the branch. |
| 5 | **Team owners** (`@org/team`) and owners with no Jira match are listed in a ticket comment, not the field. | Expanding teams needs org permissions; deferred. |
| 6 | GitHub login → Jira user via the login's **public email** → Jira user search. | Verified for this team: commit/profile emails are real addresses and match Atlassian logins. |

## Flow

1. Push / PR raised (existing `work.js` path, which already has the changed files from `compare`):
   - read `CODEOWNERS` from the head commit (`.github/CODEOWNERS`, then `CODEOWNERS`, then `docs/CODEOWNERS`, GitHub's order);
   - `matchOwners(rules, files) → { users: login[], teams: string[] }` (last matching rule wins per file, GitHub semantics);
   - map logins → Jira accountIds (cached in KVS `gh-user:<login>`), set the "Code owners" field;
   - comment once about unmapped/team owners.
2. Readiness (`decideReadiness`) gets `requiredApprovers` = mapped owner logins minus the PR author:
   - any of them not APPROVED as their latest review → `waiting` ("Waiting for review from @a, @b");
   - CHANGES_REQUESTED → `blocked` (already the case).
3. Readiness is re-evaluated on `pull_request_review` events (already routed by the CI gate).

## Boundaries

- `parseCodeowners(text) → { pattern, owners }[]` and `matchOwners(rules, files)`: pure, GitHub glob semantics
  (`*`, `**`, leading `/` anchors to root, trailing `/` = directory, no leading `/` = match at any depth).
- `resolveJiraUser(login) → accountId | null`: GitHub `GET /users/{login}` email → Jira `GET /rest/api/3/user/search?query=`.
- `decideReadiness({ …, requiredApprovers })`: extends the CI gate rule.

## Setup

- Jira: create custom field **Code owners** (User picker, multiple users), add to the project's screens. Config
  `CODE_OWNERS_FIELD` = its id (e.g. `customfield_10050`).
- Scopes: `read:jira-user` (user search) on top of `read/write:jira-work`.
- Token: *Contents: read* already covers `CODEOWNERS`; `GET /users/{login}` needs no extra permission.
- Optional, per repo: branch protection "Require review from Code Owners".
- Demo: add a `CODEOWNERS` to `ticker-tape` and the playground with paths owned by `@mbad0la` and `@prakharcode`.

## Test plan

- **Unit:** CODEOWNERS parsing (comments, blank lines, multiple owners, emails, teams); matching (`*.js`, `/src/`,
  `docs/**`, last rule wins, unowned file); readiness with required approvers (all approved → ready; one missing →
  waiting; author excluded; changes requested still blocks).
- **Integration (development):** in ticker-tape, PR touching a path owned by `@mbad0la` → field shows Mayank, ticket
  waits; Mayank approves → Proposed; a second push touching a `@prakharcode` path → field adds Prakhar, ticket waits again.

## Deferred

- Expanding `@org/team` owners (needs org *Members: read*).
- Owners in the issue panel with per-owner approval state.
- Approval reset on new push (GitHub's "dismiss stale approvals" setting handles it on the GitHub side).
