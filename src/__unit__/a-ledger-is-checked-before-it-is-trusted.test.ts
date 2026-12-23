/** @format */

/**
 * `checkLedger` against a ledger that is right and ledgers that are each wrong
 * in one way. Passing the correct one proves little, so each broken ledger is
 * one the check has to fail, with the sentence that names the fault. A ledger
 * on Postgres jsonb gives an object's keys back in its own order, which is not
 * a fault.
 */

import { describe, expect, it } from "vitest";

import { checkLedger, createLedger } from "../index";

import type { RunnerOptionsType, RunType } from "../index";

type LedgerFunctionsType = Pick<
	RunnerOptionsType,
	"loadRun" | "saveRun" | "createRun"
>;

/** A value with every object's keys sorted, as Postgres gives back jsonb. */
const sortedKeys = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(sortedKeys);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, inner]) => [key, sortedKeys(inner)]),
	);
};

/** A correct ledger, with switches that each break one promise. */
const ledgerWith = (broken: {
	saveIgnoresRevision?: boolean;
	createOverwrites?: boolean;
	handsOutItsOwnCopy?: boolean;
	savesWithoutMessages?: boolean;
	sortsKeys?: boolean;
}): LedgerFunctionsType => {
	const runs = new Map<string, RunType>();
	return {
		loadRun: async (runId) => {
			const run = runs.get(runId);
			if (!run) return null;
			if (broken.sortsKeys) return sortedKeys(run) as RunType;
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
			const messages = broken.savesWithoutMessages
				? held.messages
				: run.messages;
			runs.set(
				run.id,
				structuredClone({ ...run, messages, revision: held.revision + 1 }),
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

	it("catches a save that loses the run's messages", async () => {
		const faults = await checkLedger(
			ledgerWith({ savesWithoutMessages: true }),
		);
		expect(faults.join("\n")).toContain(
			"a run's messages did not survive being saved",
		);
	});

	it("finds nothing wrong with a ledger that gives keys back in its own order", async () => {
		expect(await checkLedger(ledgerWith({ sortsKeys: true }))).toEqual([]);
	});
});
