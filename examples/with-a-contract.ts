/** @format */

/**
 * What a step reads and what it must produce, run four ways: the contract
 * kept, a step reading an output it did not declare, a step returning an
 * output without a key it promised, and a graph whose step reads one that
 * cannot have run yet. It prints what each step was handed on every attempt.
 *
 * It needs no services: an array stands in for the queue.
 *
 *   npm run example:contract
 */

import { createLedger, createRunner, defineWorkflow } from "../src";

import type {
	DispatchType,
	JsonValueType,
	StepContextType,
	StepType,
} from "../src";

const maxAttempts = 3;

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const steps: StepType[] = [
	{
		name: "plan",
		flow: { kind: "next", step: "audit" },
		produces: ["sections"],
	},
	{
		name: "audit",
		flow: { kind: "next", step: "write" },
		reads: ["plan"],
		produces: ["passed", "issues"],
	},
	{
		name: "write",
		flow: { kind: "end" },
		reads: ["plan", "audit"],
		produces: ["page"],
	},
];

const workflow = defineWorkflow({
	name: "contract",
	version: "1",
	initialStep: "plan",
	steps,
});

type HandlerType = (context: StepContextType) => Promise<JsonValueType>;

/** One handler per step, each keeping the contract. A run below replaces one of them. */
const kept: Record<string, HandlerType> = {
	plan: async () => ({ sections: ["hero", "pricing", "call to action"] }),
	audit: async ({ outputs }) => ({
		passed: outputs["plan"] !== undefined,
		issues: [],
	}),
	write: async ({ outputs }) => ({
		page: `a page of ${JSON.stringify(outputs["plan"])}, audited ${JSON.stringify(outputs["audit"])}`,
	}),
};

type ResultType = { status: string; reason: string; attempts: string[] };

/** Runs the workflow to its end, delivering a step that throws again as a queue would. */
const runWith = async (
	runId: string,
	replaced: Record<string, HandlerType>,
): Promise<ResultType> => {
	const ledger = createLedger();
	const queue: DispatchType[] = [];
	const attempts: string[] = [];
	const runner = createRunner(workflow, {
		...ledger,
		enqueue: async (dispatch) => {
			queue.push(dispatch);
		},
		runStep: async (context) => {
			const handed = Object.keys(context.outputs);
			attempts.push(
				`${context.step} attempt ${context.attempt}, handed: ${handed.length > 0 ? handed.join(", ") : "nothing"}`,
			);
			const handler = replaced[context.step] ?? kept[context.step];
			return handler ? handler(context) : null;
		},
		maxAttempts,
	});
	await runner.start({ runId, input: {} });
	for (let job = queue.shift(); job; job = queue.shift())
		for (let delivery = 0; delivery < maxAttempts; delivery += 1) {
			try {
				await runner.execute(job);
				break;
			} catch {
				continue;
			}
		}
	const run = await ledger.loadRun(runId);
	return {
		status: run?.status ?? "missing",
		reason: run?.failure?.reason ?? "",
		attempts,
	};
};

const show = (result: ResultType): void => {
	for (const attempt of result.attempts) say(`     ${attempt}`);
	say(
		`   status: ${result.status}${result.reason ? `, ${result.reason}` : ""}`,
	);
};

const attemptsOf = (result: ResultType, stepName: string): number =>
	result.attempts.filter((one) => one.startsWith(stepName)).length;

const main = async (): Promise<void> => {
	heading("The contract");
	for (const step of steps)
		say(
			`   ${step.name.padEnd(6)} reads ${((step.reads ?? []).join(", ") || "nothing").padEnd(12)} produces ${(step.produces ?? []).join(", ")}`,
		);

	heading("1. Kept: each step is handed what it declared");
	const first = await runWith("kept", {});
	show(first);

	heading("2. A step reads an output it did not declare");
	say("   `audit` declares it reads `plan`, and asks for `write`");
	const second = await runWith("undeclared", {
		audit: async ({ outputs }) => ({
			passed: outputs["write"] === undefined,
			issues: [],
		}),
	});
	show(second);

	heading("3. A step returns an output missing a key it promised");
	say("   `audit` promises `passed` and `issues`, and twice returns only one");
	let asked = 0;
	const third = await runWith("malformed", {
		audit: async (): Promise<JsonValueType> => {
			asked += 1;
			return asked < 3 ? { passed: true } : { passed: true, issues: [] };
		},
	});
	show(third);

	heading("4. A graph that reads a step which cannot have run yet");
	say("   `plan` declares it reads `write`");
	let refusal = "defineWorkflow accepted it";
	try {
		defineWorkflow({
			name: "backwards",
			version: "1",
			initialStep: "plan",
			steps: steps.map((step) =>
				step.name === "plan" ? { ...step, reads: ["write"] } : step,
			),
		});
	} catch (error) {
		refusal = error instanceof Error ? error.message : String(error);
	}
	say(`   ${refusal}`);

	const held =
		first.status === "succeeded" &&
		second.status === "failed" &&
		attemptsOf(second, "audit") === 1 &&
		third.status === "succeeded" &&
		attemptsOf(third, "audit") === 3 &&
		refusal.includes("no path runs before it");
	say(`\n   the contract held in all four: ${held ? "yes" : "NO"}`);
	if (!held) process.exitCode = 1;
	say("");
};

await main();
