/** @format */

/**
 * An in-memory ledger that watches every write.
 *
 * It keeps the one rule a ledger owes the engine: a save naming an older
 * revision is refused. On top of that it records a fault whenever a write
 * removes a record, other than one a later pass of its step replaces in the
 * same write, changes a record's output, or moves a run out of a finished
 * status by anything but a resume. Those are wrong whatever the run
 * looks like at the end, so they are caught as they happen.
 */

import { finishedStatuses, RunExistsError } from "../../src";

import type { LedgerType, RunType } from "../../src";

export type WatchedStoreType = Pick<
	LedgerType,
	"loadRun" | "saveRun" | "createRun"
> & {
	/** Reads a run without going through the runner. */
	peek: (runId: string) => RunType | null;
	/** The id of every run in the store, sorted. */
	runIds: () => string[];
	/** Drops a run's deadline, as a consumer does before it resumes the run. */
	clearDeadline: (runId: string) => void;
	/** Every fault seen so far, as sentences. */
	faults: string[];
};

const shown = (value: unknown): string => JSON.stringify(value).slice(0, 70);

const statusFault = (before: RunType, after: RunType): string | null => {
	if (!finishedStatuses.includes(before.status)) return null;
	if (after.status === before.status) return null;
	const resumed =
		before.status === "failed" &&
		before.failure?.recoverable === true &&
		after.status === "running";
	return resumed
		? null
		: `saveRun: status ${before.status} became ${after.status}`;
};

/** The step key a record key belongs to, without its pass. */
const stepKeyOfRecord = (key: string): string => key.split("@")[0] ?? key;

/** Whether the same write added a later pass of the step, which replaces this record in a loop that keeps only its latest pass. */
const replacedIn = (key: string, before: RunType, after: RunType): boolean =>
	Object.keys(after.records).some(
		(added) =>
			before.records[added] === undefined &&
			stepKeyOfRecord(added) === stepKeyOfRecord(key),
	);

const recordFaults = (before: RunType, after: RunType): string[] => {
	const faults: string[] = [];
	for (const [key, record] of Object.entries(before.records)) {
		const written = after.records[key];
		if (!written) {
			if (!replacedIn(key, before, after))
				faults.push(`saveRun: record ${key} disappeared`);
		} else if (
			JSON.stringify(written.output) !== JSON.stringify(record.output)
		)
			faults.push(
				`saveRun: record ${key} rewritten from ${shown(record.output)} to ${shown(written.output)}`,
			);
	}
	return faults;
};

/** Answers an empty store. */
export const createWatchedStore = (): WatchedStoreType => {
	const runs = new Map<string, RunType>();
	const faults: string[] = [];
	const peek = (runId: string): RunType | null => {
		const run = runs.get(runId);
		return run ? structuredClone(run) : null;
	};
	return {
		faults,
		peek,
		runIds: () => [...runs.keys()].sort(),
		loadRun: async (runId) => peek(runId),
		saveRun: async (run, expectedRevision) => {
			const stored = runs.get(run.id);
			if (!stored || stored.revision !== expectedRevision) return false;
			const status = statusFault(stored, run);
			if (status) faults.push(status);
			faults.push(...recordFaults(stored, run));
			runs.set(
				run.id,
				structuredClone({ ...run, revision: expectedRevision + 1 }),
			);
			return true;
		},
		createRun: async (run) => {
			if (runs.has(run.id))
				throw new RunExistsError(`run ${run.id} already exists`);
			runs.set(run.id, structuredClone(run));
		},
		clearDeadline: (runId) => {
			const run = runs.get(runId);
			if (run)
				runs.set(runId, {
					...run,
					deadlineAt: null,
					revision: run.revision + 1,
				});
		},
	};
};
