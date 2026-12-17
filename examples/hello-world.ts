/** @format */

/**
 * Every flow kind on a real queue. BullMQ carries the dispatches, a worker
 * hands each job to the runner, and the ledger keeps the run in memory. One
 * run goes through a fan, its join, a choice and a loop.
 *
 * It then shows three things: a graph with a mistyped step name refuses to
 * build, a step the queue delivers twice does its work once, and a step cannot
 * use a tool it did not declare.
 *
 * It needs Redis: set REDIS_URL in .env.local.
 *
 *   npm run example:queue
 */

import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import {
	createLedger,
	createRunner,
	defineWorkflow,
	StepRefusedError,
	WorkflowDefinitionError,
} from "../src";

import type {
	DispatchType,
	JsonValueType,
	RunEventType,
	StepContextType,
} from "../src";

const queueName = "agentic-example-queue";

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const workflow = defineWorkflow({
	name: "hello-world",
	version: "1",
	initialStep: "plan",
	steps: [
		{
			name: "plan",
			description: "Choose who to greet.",
			flow: {
				kind: "fan",
				branch: "greet",
				join: "gather",
				onFailure: "collect",
			},
			tools: ["readRoster"],
		},
		{
			name: "greet",
			description: "Write one greeting.",
			flow: { kind: "end" },
		},
		{
			name: "gather",
			description:
				"Put the greetings together, and decide whether to polish.",
			flow: { kind: "choice", steps: ["polish", "finish"] },
			reads: ["greet"],
		},
		{
			name: "polish",
			description: "Read it back and tidy it, twice.",
			flow: {
				kind: "loop",
				back: "polish",
				maxPasses: 2,
				exit: "finish",
			},
		},
		{
			name: "finish",
			description: "The last step.",
			flow: { kind: "end" },
		},
	],
});

const refusals: string[] = [];

const runStep = async (context: StepContextType): Promise<JsonValueType> => {
	if (context.step === "plan") {
		try {
			context.assertToolAllowed("sendEmail");
		} catch (error) {
			if (error instanceof StepRefusedError) refusals.push(error.message);
		}
		return ["Ada", "Grace", "Katherine"];
	}
	if (context.step === "greet")
		return `Hello, ${String(context.branch?.item)}.`;
	if (context.step === "gather") {
		context.choose("polish");
		return { greetings: Object.keys(context.outputs).length };
	}
	if (context.step === "polish") return { tidied: true, pass: context.pass };
	return { finished: true, topic: context.input["topic"] ?? null };
};

const main = async (): Promise<void> => {
	const url = process.env.REDIS_URL;
	if (!url) {
		say("REDIS_URL is not set. Copy .env.example to .env.local first.");
		process.exitCode = 1;
		return;
	}

	heading("1. A graph with a mistyped step name refuses to build");
	try {
		defineWorkflow({
			name: "broken",
			version: "1",
			initialStep: "one",
			steps: [{ name: "one", flow: { kind: "next", step: "tpyo" } }],
		});
		say("   it built, which is wrong");
	} catch (error) {
		if (error instanceof WorkflowDefinitionError)
			say(`   refused: ${error.message}`);
	}

	const connection = new IORedis(url, { maxRetriesPerRequest: null });
	const queue = new Queue<DispatchType>(queueName, { connection });
	await queue.obliterate({ force: true }).catch(() => undefined);

	const ledger = createLedger();
	const events: RunEventType[] = [];
	const runner = createRunner(workflow, {
		...ledger,
		enqueue: async (dispatch) => {
			await queue.add(dispatch.stepKey, dispatch, {
				jobId: `${dispatch.runId}-${dispatch.stepKey}-${dispatch.pass}`,
				attempts: 10,
				backoff: { type: "exponential", delay: 200 },
				removeOnComplete: { count: 100 },
			});
		},
		runStep,
		onEvent: (event) => events.push(event),
	});

	heading("2. A run over a real queue, through every flow kind");
	let finished = false;
	const worker = new Worker<DispatchType>(
		queueName,
		async (job) => {
			await runner.execute(job.data);
			const run = await ledger.loadRun(job.data.runId);
			if (run && run.status !== "running") finished = true;
		},
		{ connection, concurrency: 4 },
	);
	await worker.waitUntilReady();

	await runner.start({ runId: "hello-1", input: { topic: "a greeting" } });

	const giveUpAt = Date.now() + 20_000;
	while (!finished && Date.now() < giveUpAt) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}

	const run = await ledger.loadRun("hello-1");
	if (run?.status !== "succeeded") process.exitCode = 1;
	say(`   status: ${run?.status}`);
	say(`   revision: ${run?.revision} (it goes up by one on every save)`);
	say("   records, in the order the steps finished:");
	for (const [recordKey, record] of Object.entries(run?.records ?? {}))
		say(`     ${recordKey.padEnd(16)} ${JSON.stringify(record.output)}`);

	heading("3. A step the queue delivers twice does its work once");
	const before = events.filter((one) => one.type === "stepFinished").length;
	await runner.execute({ runId: "hello-1", stepKey: "gather", pass: "0" });
	const replays = events.filter((one) => one.type === "stepReplayed").length;
	const after = events.filter((one) => one.type === "stepFinished").length;
	say(`   steps finished before: ${before}, after: ${after}`);
	say(`   replays reported: ${replays}`);

	heading("4. A step cannot use what it did not declare");
	say("   `plan` declares the tool `readRoster` and asked for `sendEmail`:");
	for (const refusal of refusals) say(`     ${refusal}`);

	heading("5. Every event the runner reported");
	for (const event of events)
		say(`     ${event.type.padEnd(14)} ${event.stepKey}`);

	await worker.close();
	await queue.close();
	connection.disconnect();
	say("");
};

await main();
