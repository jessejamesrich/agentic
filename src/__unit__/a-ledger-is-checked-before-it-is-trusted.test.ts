/** @format */

/**
 * `checkLedger` against a ledger that is right and ledgers that are each wrong
 * in one way. Passing the correct one proves little, so each broken ledger is
 * one the check has to fail, with the sentence that names the fault.
 */

import { describe, expect, it } from "vitest";

import { checkLedger, createLedger } from "../index";

import type { RunnerOptionsType, RunType } from "../index";

type LedgerFunctionsType = Pick<
	RunnerOptionsType,
	"loadRun" | "saveRun" | "createRun"
>;

/** A correct ledger, with switches that each break one promise. */
const ledgerWith = (broken: {
	saveIgnoresRevision?: boolean;
	createOverwrites?: boolean;
	handsOutItsOwnCopy?: boolean;
}): LedgerFunctionsType => {
	const runs = new Map<string, RunType>();
	return {
		loadRun: async (runId) => {
			const run = runs.get(runId);
			if (!run) return null;
			return broken.handsOutItsOwnCopy ? run : structuredClone(run);
		},
		createRun: async (run) => {
			if (runs.has(run.id) && !broken.createOverwrites)
				throw new Error("exists");
			runs.set(run.id, structuredClone(run));
		},
		saveRun: async (run, expectedRevision) => {
			const held = runs.get(run.id);
			if (!held) return false;
			if (held.revision !== expectedRevision && !broken.saveIgnoresRevision)
				return false;
			runs.set(
				run.id,
				structuredClone({ ...run, revision: held.revision + 1 }),
			);
			return true;
		},
	};
};

describe("checkLedger", () => {
	it("finds nothing wrong with the ledger this package ships", async () => {
		expect(await checkLedger(createLedger())).toEqual([]);
	});

	it("finds nothing wrong with a correct ledger", async () => {
		expect(await checkLedger(ledgerWith({}))).toEqual([]);
	});

	it("catches a save that ignores the revision", async () => {
		const faults = await checkLedger(
			ledgerWith({ saveIgnoresRevision: true }),
		);
		expect(faults.join("\n")).toContain("a revision already passed");
	});

	it("catches a create that overwrites", async () => {
		const faults = await checkLedger(ledgerWith({ createOverwrites: true }));
		expect(faults.join("\n")).toContain("already has a run");
		expect(faults.join("\n")).toContain("replaced the run");
	});

	it("catches a ledger that hands out its own copy of a run", async () => {
		const faults = await checkLedger(
			ledgerWith({ handsOutItsOwnCopy: true }),
		);
		expect(faults.join("\n")).toContain(
			"changing a loaded run changed the stored one",
		);
	});
});
