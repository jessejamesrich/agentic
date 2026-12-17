/** @format */

/**
 * The arithmetic of waiting between attempts.
 *
 * The engine holds no clock. It decides whether a step gets another attempt
 * and how long to wait before it, and the queue does the waiting.
 */

import type { RetryType } from "./types.js";

/** The wait before an attempt: none before the first, then `delayMs` doubling up to `maxDelayMs`. */
export const retryDelayMs = (retry: RetryType, attempt: number): number => {
	if (attempt < 1) return 0;
	const doubled = retry.delayMs * 2 ** (attempt - 1);
	return retry.maxDelayMs === undefined
		? doubled
		: Math.min(doubled, retry.maxDelayMs);
};

/** The longest a step can spend waiting across all of its attempts. */
export const retrySpanMs = (retry: RetryType, maxAttempts: number): number => {
	let total = 0;
	for (let attempt = 1; attempt < maxAttempts; attempt += 1)
		total += retryDelayMs(retry, attempt);
	return total;
};
