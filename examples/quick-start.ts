/** @format */

/**
 * The smallest complete use of the library: a workflow with a fan, run to the
 * end in one process. An array stands in for the queue and the ledger keeps
 * runs in memory, so it needs no services.
 *
 *   npm run example
 */

import { createLedger, createRunner, defineWorkflow } from "../src";

import type { DispatchType, JsonValueType, StepContextType } from "../src";

const workflow = defineWorkflow({
	name: "greetings",
	version: "1",
	initialStep: "listNames",
	steps: [
		{
			name: "listNames",
			flow: {
				kind: "fan",
				branch: "greet",
				join: "collect",
				onFailure: "failRun",
			},
		},
		{ name: "greet", flow: { kind: "end" } },
		{ name: "collect", flow: { kind: "end" }, reads: ["greet"] },
	],
});

/** Does the work of every step, routed on the step's name. */
const runStep = async (context: StepContextType): Promise<JsonValueType> => {
	if (context.step === "listNames") return ["Ada", "Grace", "Katherine"];
	if (context.step === "greet")
		return `Hello, ${String(context.branch?.item)}.`;
	return Object.values(context.outputs);
};

const queue: DispatchType[] = [];
const ledger = createLedger();

const runner = createRunner(workflow, {
	...ledger,
	enqueue: async (dispatch) => {
		queue.push(dispatch);
	},
	runStep,
});

await runner.start({ runId: "run-1", input: {} });

// This loop stands in for a worker taking jobs from a queue.
for (let job = queue.shift(); job; job = queue.shift())
	await runner.execute(job);

const run = await ledger.loadRun("run-1");
process.stdout.write(`${run?.status}\n`);
process.stdout.write(`${JSON.stringify(run?.records["collect"]?.output)}\n`);
