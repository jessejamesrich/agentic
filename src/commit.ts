/** @format */

/**
 * Saves a run, and tries again when another writer saved first.
 *
 * `saveRun` refuses a write that names a revision the run has moved past.
 * That one check stops two workers advancing the same run and decides which
 * branch of a fan starts the join. On a refusal the write is built again from
 * the run as it now stands. The step's output is already in hand, so giving the
 * step back to the queue would run its work twice.
 */

import { RunWriteConflictError } from "./types.js";

import type { WriteType } from "./transitions.js";
import type { RunEventType, RunnerOptionsType, RunType } from "./types.js";

export type CommitType = (
	runId: string,
	buildWrite: (run: RunType) => WriteType | null,
	/** The run the caller already loaded, used for the first try. */
	loaded?: RunType,
) => Promise<boolean>;

/** Answers whether its own write was the one that landed. */
export const createCommit =
	(
		options: RunnerOptionsType,
		emit: (event: RunEventType) => void,
	): CommitType =>
	async (runId, buildWrite, loaded) => {
		const maxWriteAttempts = options.maxWriteAttempts ?? 16;
		for (let attempt = 0; attempt < maxWriteAttempts; attempt += 1) {
			const run =
				attempt === 0 && loaded ? loaded : await options.loadRun(runId);
			if (!run) return false;
			const write = buildWrite(run);
			if (!write) return false;
			if (!(await options.saveRun(write.run, run.revision))) continue;
			for (const event of write.events ?? []) emit(event);
			for (const dispatch of write.dispatches)
				await options.enqueue(dispatch);
			return true;
		}
		throw new RunWriteConflictError(
			`run ${runId} would not settle in ${maxWriteAttempts} attempts; redeliver`,
		);
	};
