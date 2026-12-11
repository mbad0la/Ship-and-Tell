/**
 * Run `fn`, retrying a couple of times with a short wait when it fails with an error that
 * `shouldRetry` says is transient.
 *
 * Used for queueing webhook work: GitHub never redelivers a failed webhook on its own, and
 * the handler has to answer within GitHub's 10 second timeout, so waits are kept short
 * (0.5s, then 1.5s: about 2s in the worst case).
 *
 * Pure apart from the injected `sleep`, so it can be unit-tested without real delays.
 */
export const withRetry = async (fn, { shouldRetry = () => true, delaysMs = [500, 1500], sleep = defaultSleep, onRetry } = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= delaysMs.length || !shouldRetry(error)) throw error;
      onRetry?.(error, attempt + 1);
      await sleep(delaysMs[attempt]);
    }
  }
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
