# CI and review gate before Proposed

Status: locked · 2026-12-18

## Idea

A ticket should only reach a PM (Proposed) when the PR is actually reviewable: CI is green and no reviewer
has asked for changes. Failing CI or a "Request changes" review moves the ticket to **Blocked** until it's fixed.

```
PR raised ──► CI running ──► CI green, no changes requested ──► Proposed ──► PM: Accepted / Rejected
   (stays In Progress)            │                                ▲
                                  └── CI red / changes requested ──► Blocked ── fixed ──┘
```

## Decisions (locked)

| # | Decision | Why |
| --- | --- | --- |
| 1 | Only a **"Request changes"** review blocks. A reviewer's newer approval, or dismissing the review, clears it. | GitHub's explicit signal; comments and nits don't block, and it's event-driven (no polling). |
| 2 | A head commit with **no checks at all** is treated as passing: the ticket goes to Proposed right away. | Repos without CI keep today's behaviour and can't get stuck. CI gates a repo as soon as it adds a workflow. |
| 3 | Blocked applies only from **In Progress or Proposed**. Accepted and Rejected are final and untouched. | Matches "Accepted is final". |
| 4 | Leaving Blocked: CI green **and** no outstanding "changes requested" → back to **Proposed**. | Same rule as entering Proposed. |
| 5 | GitHub check shows **pending** while Blocked (`decideGate` already treats any non-accepted status as pending). | Never green without a PM. |

## Readiness rule (pure, `review-rules.js`)

`decideReadiness({ checks, statuses, reviews }) → 'waiting' | 'ready' | 'blocked'` for the PR's head commit:

- **CI**: all check runs (`GET /commits/{sha}/check-runs`) plus commit statuses (`GET /commits/{sha}/status`),
  **excluding our own `review/approval`**.
  - any failed (`failure`, `timed_out`, `cancelled`, `action_required`, status `failure`/`error`) → `blocked`
  - any still queued / in progress / pending → `waiting`
  - all passed, or none at all → CI passes
- **Reviews** (`GET /pulls/{n}/reviews`): latest non-comment review per reviewer. Any `CHANGES_REQUESTED` → `blocked`.
- Otherwise `ready`.

Ticket moves: `ready` → Proposed; `blocked` → Blocked; `waiting` → no move (stays In Progress, or wherever it is).

## Events

| GitHub event | Action |
| --- | --- |
| `pull_request` opened / reopened / ready_for_review | Evaluate readiness (replaces today's unconditional move to Proposed) |
| `check_suite` completed, `status` (not our own context) | Evaluate readiness for PRs whose head is that SHA |
| `pull_request_review` submitted / dismissed | Evaluate readiness |
| `push` to the PR branch | Unchanged (refine ticket); CI on the new head will report back through `check_suite` |

All go through the existing `branch-work` queue with the per-branch concurrency key, so evaluations for a branch
are serialised.

## Setup changes

- **Jira workflow:** add status **Blocked**; transitions In Progress → Blocked, Proposed → Blocked, Blocked → Proposed.
  Config `BLOCKED_STATUS` (default `Blocked`). Board column for it.
- **Webhook events** on every tracked repo: add *Check suites*, *Statuses*, *Pull request reviews* (repo admin; Mayank for `mbad0la/*`).
- **Token:** add *Checks: read* (check runs). *Commit statuses* (already read & write) and *Pull requests: read* cover the rest.
- **CI in the demo repos:** neither `Ship-and-Tell` nor `ticker-tape` has a workflow today. Add a minimal Actions
  workflow (`npm ci && npm test`) to each so the gate has something to wait on.
- Interaction with [downstream-test-blockers](downstream-test-blockers.md): its validator guards transitions *out of*
  Proposed. The app's own Proposed → Blocked move must be exempt (allow target = Blocked).

## Slice 1

1. `review-rules.js` `decideReadiness` + tests.
2. `github.js`: list check runs, combined status, PR reviews; find open PRs for a head SHA (from KVS by work record headSha).
3. Webhook routes the three new events into the queue; `work.js` replaces the unconditional `propose` with readiness evaluation.
4. Config `BLOCKED_STATUS`; README (workflow, webhook events, token permission, behaviour table).
5. CI workflow PRs for `Ship-and-Tell` and `ticker-tape`.

## Test plan

- **Unit:** `decideReadiness` — no checks (ready), running (waiting), one failed (blocked), our own `review/approval` ignored,
  statuses vs check runs, reviewer requests changes then approves (ready), two reviewers one still requesting changes (blocked),
  dismissed review (ready), COMMENTED reviews ignored.
- **Integration on development** (ticker-tape, with CI added): open PR with a failing test → ticket Blocked;
  fix and push → Proposed; reviewer "Request changes" → Blocked; reviewer approves → Proposed; PM accepts → check green.

## Risks

- **Race on PR open:** workflows may not have registered a check suite yet when the PR event is processed, so a repo
  with CI can briefly look like "no checks" → Proposed, then Blocked when CI fails. Mitigation if it shows up: when no
  checks exist, re-evaluate once on the first `check_suite` event before treating the PR as CI-less.
- Webhook event changes need repo admin on Mayank's repos.
