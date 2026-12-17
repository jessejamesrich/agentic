/** @format */

/**
 * A ledger that keeps runs in memory.
 *
 * A ledger is where runs are kept: where each one stands and what its steps
 * produced. This one is complete within a single process, which makes it
 * right for tests and for trying the library out.
 *
 * It does not outlive the process, so a run cannot be picked up after a
 * crash, and a second process cannot see it. Anything beyond one process needs
 * a ledger backed by a shared database.
 */

import { RunExistsError } from "./types.js";

import type { LedgerType, RunType } from "./types.js";

export const createLedger = (): LedgerType => {
	const runs = new Map<string, RunType>();

	return {
		loadRun: async (runId) => {
			const run = runs.get(runId);
			return run ? structuredClone(run) : null;
		},
		// Refuses a stale revision. The next one comes from the stored run.
		saveRun: async (run, expectedRevision) => {
			const stored = runs.get(run.id);
			if (!stored || stored.revision !== expectedRevision) return false;
			runs.set(
				run.id,
				structuredClone({ ...run, revision: expectedRevision + 1 }),
			);
			return true;
		},
		// Refuses an id that already has a run.
		createRun: async (run) => {
			if (runs.has(run.id))
				throw new RunExistsError(`run ${run.id} already exists`);
			runs.set(run.id, structuredClone(run));
		},
		listRuns: () => [...runs.values()].map((run) => structuredClone(run)),
	};
};
