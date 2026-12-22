import { checkTransition } from '../lib/downstream';
import { getStatusName } from '../lib/jira';

/**
 * Jira workflow validator "Downstream tests done (Ship-and-Tell)". Add it to Proposed → Accepted and
 * Proposed → Rejected. Jira calls it with the issue and the transition (status ids) and shows
 * `errorMessage` to the person moving the ticket when `result` is false.
 */
export const downstreamValidator = async (args) => {
  const issueKey = args?.issue?.key;
  try {
    const [fromStatus, targetStatus] = await Promise.all([
      args?.transition?.from?.id ? getStatusName(args.transition.from.id) : null,
      args?.transition?.to?.id ? getStatusName(args.transition.to.id) : null,
    ]);
    if (!issueKey || !targetStatus) {
      // Unexpected payload: say so in the logs, and refuse rather than let work through unchecked.
      console.warn(`Downstream validator: missing issue or target status (payload keys: ${Object.keys(args || {}).join(', ')})`);
      return { result: false, errorMessage: 'Ship-and-Tell could not read this transition. Check the app\'s logs.' };
    }
    const decision = await checkTransition({ issueKey, fromStatus, targetStatus });
    if (!decision.result) console.log(`Downstream validator refused ${issueKey} → ${targetStatus}: ${decision.errorMessage}`);
    return decision;
  } catch (error) {
    console.warn(`Downstream validator failed for ${issueKey}: ${error.message}`);
    return { result: false, errorMessage: `Ship-and-Tell could not check downstream tests (${error.message}). Try again in a minute.` };
  }
};
