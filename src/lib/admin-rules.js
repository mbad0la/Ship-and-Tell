/**
 * Pure helpers for the admin page: how settings and setup checks are presented.
 * No Forge imports, so they can be unit-tested.
 */

const same = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();

/**
 * Which of the statuses the app moves tickets between exist in the project's workflow.
 *
 * @param {string[]} projectStatuses Status names used by the project (any issue type).
 * @param {{ inProgress: string, proposed: string, blocked: string, rejected: string, accepted: string[] }} names
 * @returns {{ status: string, role: string, present: boolean }[]}
 */
export const checkWorkflowStatuses = (projectStatuses, names) => {
  const wanted = [
    { status: names.inProgress, role: 'work in flight' },
    { status: names.blocked, role: 'CI failed or changes requested' },
    { status: names.proposed, role: 'ready for a PM' },
    ...names.accepted.map((status) => ({ status, role: 'PM accepted: PR merges' })),
    { status: names.rejected, role: 'PM rejected: PR closes' },
  ];
  return wanted.map((item) => ({ ...item, present: projectStatuses.some((name) => same(name, item.status)) }));
};
