# Downstream test blockers

Status: superseded by [downstream-test-blockers-v2.md](downstream-test-blockers-v2.md) · 2026-12-15

## Idea

A shipped ticket is a log of work that already happened. Extend it with guardrails from the wider
system: when a change ships in one repo, the repos that depend on it need testing. Those tests become
**"is blocked by"** tickets on the shipped ticket, and because the PM moving the ticket to Accepted is
already the merge gate, Jira itself refuses Accepted until the downstream tests are done.

## Decisions (locked)

| # | Decision | Why |
| --- | --- | --- |
| 1 | Dependency knowledge comes from **Teamwork Graph** (via Rovo context). | Atlassian's cross-product knowledge layer; the hackathon story. |
| 2 | Blockers are added by a **Rovo action the PM runs while reviewing a Proposed ticket**. | Teamwork Graph API runs only as a user (`asUser`), never as the app, so the webhook/queue pipeline can't call it. |
| 3 | Enforced by a **Forge workflow validator on every transition out of Proposed** (Accepted, Rejected, any other). `gate.js` is unchanged. | Until blockers are evaluated and added, the PM can't move the ticket at all. Check lives in Jira; Accepted still means green on GitHub. |
| 4 | **One Atlassian Home project and one Jira project per repo.** The Home project holds the repo's context (description, links) and its `depends on` links; a Forge variable maps each repo → `{ homeProject, jiraProject }`. Replaces the single `JIRA_PROJECT_KEY`. | Teamwork Graph's only dependency edge is `atlassian_project_depends_on_atlassian_project`, and `AtlassianProject` is an Atlassian Home project (`ari:cloud:townsquare:project`), not a Jira project. There is no repo → repo or Jira → Jira dependency edge. |
| 5 | The action **must run** before the ticket can leave Proposed: it writes a check record (issue property) even when there are zero dependents. | Otherwise a forgotten run leaves the gate toothless. |
| 6 | The check record is **pinned to the head SHA**. A later push invalidates it; re-runs are idempotent per downstream project. | New commits can add new downstream impact. |

## Flow

1. Branch pushed / PR raised: unchanged, except the ticket is created in the repo's own project (decision 4).
2. PM opens the Proposed ticket, asks the reviewer agent to check downstream impact → Rovo action `add-downstream-blockers` (runs as the PM):
   1. Resolve the ticket's repo → its Home project. Query Teamwork Graph for Home projects that **depend on** it
      (incoming edges: `(downstream)-[:atlassian_project_depends_on_atlassian_project]->(this)`), then map each back to its Jira project.
   2. For each downstream Jira project without an existing blocker from a previous run: create a test ticket there
      (summary + test notes drafted from the shipped ticket and diff summary), link it `Blocks` → shipped ticket.
   3. Write issue property `ship-and-tell-downstream-check` = `{ checkedAt, checkedBy, heads: { <workKey>: <headSha> }, blockers: [{ project, issueKey }] }`.
3. PM tries to move the ticket out of Proposed (to any status) → validator:
   - no check record → refuse: "Run the downstream check first."
   - any `heads[workKey]` ≠ current `headSha` in KVS → refuse: "New commits since the downstream check; run it again."
   - target is Accepted and any `is blocked by` issue is not in a done status category → refuse, listing the open keys.
   - else allow. (Rejected only needs a current check record; open blockers don't stop a rejection.)

## Boundaries (typed, so later swaps don't rewrite the slice)

- `findDownstreamProjects(homeProjectAri) → homeProjectAri[]`: Teamwork Graph today; a config map could replace it. The repo map turns results into Jira project keys.
- `planBlockers({ downstream, existingBlockers }) → { create: string[], keep: Blocker[] }`: pure.
- `evaluateTransition({ targetStatus, checkRecord, workRecords, blockerStatuses }) → { ok: true } | { ok: false, message }`: pure.

## Slice 1 (thin end-to-end)

- Repo → project map in config; drafter creates tickets in the mapped project (fallback: `JIRA_PROJECT_KEY`).
- Rovo agent **Ship-and-Tell Reviewer** + action `add-downstream-blockers` (Teamwork Graph query, create + link, check record).
- `jira:workflowValidator` with a function handler calling `evaluateTransition`, added to every transition out of Proposed in the workflow.
- Manifest scopes: Teamwork Graph read scope (confirm exact name, changelog mentions `read:graph:jira`).

## Test plan

- **Unit (`node --test`)**: `planBlockers` (none / some existing / all existing / re-run after new project), `evaluateTransition` (no record → refused for Accepted and Rejected; stale SHA; multiple branches on one ticket; open blocker refuses Accepted but not Rejected; all done; zero dependents), Teamwork Graph response parsing from a recorded fixture.
- **Integration (`forge tunnel` on the dev site)**, seed: Jira projects `SHIP`, `API`, `WEB`; matching Atlassian Home projects with `WEB depends on API`, `SHIP depends on API`; repo map `api-service → { home: <API home ARI>, jira: API }`.
  End-to-end path: push to `api-service` → ticket in API → raise PR → Proposed → try Rejected and Accepted (both refused, no check) → run action → blockers created in WEB and SHIP → try Accepted (refused, lists both) → resolve both → push a new commit → try Accepted (refused, stale) → re-run (no duplicates) → Accepted → GitHub check green.
- Teamwork Graph response must be checked against the real site once, not only the fixture.

## Open questions / risks

- **Teamwork Graph API access**: docs say EAP / Preview, and raw `cypherQuery` is unavailable to new apps (curated or persisted queries only). Must be enrolled, and the incoming depends-on query must be available, before slice 1 works. Fallback: a config map behind `findDownstreamProjects`.
- **Atlassian Home** must be enabled on the site.
- **Edge direction**: docs show `(source)-[:depends_on]->(target)` = source depends on target; confirm against real data.
- Does the PM have create permission in every downstream project? The action runs as them; failures must be reported per project, not abort the run.
- Validator access to KVS: function validators run as the app; confirm `storage:app` reads work there.
- Who owns closing test tickets (downstream team) and what "done" means: status category Done for now.

## Deferred

- Auto-run on PR raised once Teamwork Graph supports app-level access.
- Reflect blocker state in the GitHub check description.
- Smarter impact (only depend-on projects whose interface the diff touches), via LLM over the diff.
- Test ticket templates per downstream project.
