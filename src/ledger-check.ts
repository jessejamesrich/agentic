/** @format */

/**
 * Checks that a ledger behaves the way the engine assumes.
 *
 * The engine keeps no runs itself. A consumer passes `loadRun`, `saveRun` and
 * `createRun`, and what the engine promises about two writers rests on those
 * three doing what their types cannot say: refusing a stale revision, refusing
 * a second create, and returning a copy of the stored run. A ledger that gets
 * one wrong still compiles and still runs a workflow, and loses a record on
 * the day two writes meet.
 *
 * `checkLedger` runs a ledger through each of those and returns every fault it
 * finds as a sentence. Call it from your own tests against your real ledger.
 * It writes a few runs whose ids start with the given prefix and leaves them,
 * since a ledger has no delete.
 */

import type { RunnerOptionsType, RunType } from "./types.js";

type CheckedLedgerType = Pick<
	RunnerOptionsType,
	"loadRun" | "saveRun" | "createRun"
>;

const runWith = (id: string, records: RunType["records"] = {}): RunType => ({
	id,
	workflowName: "ledger-check",
	workflowVersion: "1",
	status: "running",
	currentStep: "first",
	input: { nested: { list: [1, "two", null, true] } },
	internal: { "loop:first:passes": 2 },
	records,
	hold: null,
	revision: 0,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	deadlineAt: null,
	failure: null,
	output: null,
	parent: null,
	messages: [],
});

const sent: RunType["messages"] = [
	{
		id: "first",
		index: 0,
		body: { said: "skip the next one" },
		sentAt: "2026-01-01T00:00:00.000Z",
		readAt: { stepKey: "first", pass: "0" },
		answer: { action: "skip", reason: "asked to" },
	},
];

/** A value with every object's keys sorted, since a ledger on jsonb gives keys back in its own order. */
const sortedKeys = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(sortedKeys);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, inner]) => [key, sortedKeys(inner)]),
	);
};

const same = (left: unknown, right: unknown): boolean =>
	JSON.stringify(sortedKeys(left)) === JSON.stringify(sortedKeys(right));

const threw = async (work: () => Promise<unknown>): Promise<boolean> => {
	try {
		await work();
		return false;
	} catch {
		return true;
	}
};

const checkCreate = async (
	ledger: CheckedLedgerType,
	id: string,
): Promise<string[]> => {
	const faults: string[] = [];
	if ((await ledger.loadRun(`${id}-nobody`)) !== null)
		faults.push("loadRun answered something for a run nobody created");

	const first = runWith(`${id}-create`);
	await ledger.createRun(first);
	const loaded = await ledger.loadRun(first.id);
	if (!loaded)
		return [...faults, "loadRun cannot find a run createRun stored"];
	if (loaded.revision !== 0)
		faults.push(`a new run came back at revision ${loaded.revision}, not 0`);
	if (
		!same(loaded.input, first.input) ||
		!same(loaded.internal, first.internal)
	)
		faults.push(
			"a run's input or internal counters did not survive being stored",
		);
	if (loaded.deadlineAt !== null || loaded.failure !== null)
		faults.push("a null deadline or failure came back as something else");

	const again = { ...first, currentStep: "overwritten" };
	if (!(await threw(() => ledger.createRun(again))))
		faults.push("createRun accepted an id that already has a run");
	if ((await ledger.loadRun(first.id))?.currentStep !== "first")
		faults.push("a second createRun replaced the run that was there");
	return faults;
};

const checkSave = async (
	ledger: CheckedLedgerType,
	id: string,
): Promise<string[]> => {
	const faults: string[] = [];
	const run = runWith(`${id}-save`);
	await ledger.createRun(run);

	if (
		!(await ledger.saveRun(
			{ ...run, currentStep: "second", messages: sent },
			0,
		))
	)
		return ["saveRun refused a write naming the revision the run is at"];
	const after = await ledger.loadRun(run.id);
	if (after?.currentStep !== "second")
		faults.push("saveRun answered true and the change is not there");
	if (!same(after?.messages, sent))
		faults.push("a run's messages did not survive being saved");
	if (after?.revision !== 1)
		faults.push(`a saved run is at revision ${after?.revision}, not 1`);

	const stale = { ...run, currentStep: "stale" };
	if (await ledger.saveRun(stale, 0))
		faults.push("saveRun accepted a write naming a revision already passed");
	if ((await ledger.loadRun(run.id))?.currentStep !== "second")
		faults.push("a stale saveRun changed the run");

	if (await ledger.saveRun(runWith(`${id}-missing`), 0))
		faults.push("saveRun answered true for a run that does not exist");

	const loaded = await ledger.loadRun(run.id);
	if (loaded) loaded.currentStep = "mutated by the caller";
	if ((await ledger.loadRun(run.id))?.currentStep !== "second")
		faults.push("changing a loaded run changed the stored one");
	return faults;
};

/** Every fault found in a ledger, as sentences. `idPrefix` starts the id of each run it writes. */
export const checkLedger = async (
	ledger: CheckedLedgerType,
	idPrefix = `ledger-check-${Date.now()}`,
): Promise<string[]> => [
	...(await checkCreate(ledger, idPrefix)),
	...(await checkSave(ledger, idPrefix)),
];
