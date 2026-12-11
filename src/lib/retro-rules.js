/**
 * Pure helper for the Rovo retro action: build the JQL for "the work we're reviewing".
 *
 * Scrum teams pass a sprint ID. Kanban boards have no sprints, so by default the retro covers
 * tickets updated in the last N days (14 unless the user asks for something else).
 */
export const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;

export const buildRetroJql = ({ projectKey, sprintId, days }) => {
  const sprint = Number.parseInt(sprintId, 10);
  if (Number.isInteger(sprint) && sprint > 0) {
    return { jql: `project = "${projectKey}" AND sprint = ${sprint} ORDER BY created ASC`, scope: `sprint ${sprint}` };
  }

  // Clamp to a sensible window; anything unparsable falls back to the default.
  const parsed = Number.parseInt(days, 10);
  const window = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, MAX_DAYS) : DEFAULT_DAYS;
  return {
    jql: `project = "${projectKey}" AND updated >= -${window}d ORDER BY created ASC`,
    scope: `last ${window} days`,
  };
};
