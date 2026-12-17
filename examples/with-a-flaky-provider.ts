/** @format */

/**
 * A step whose provider refuses twice before it answers. The run finishes
 * anyway: the step is tried again, the runner counts each failed attempt in
 * the run, and the steps that had already finished are not run again.
 *
 * The provider is a function in this file that stands in for a model API, so
 * the example calls nothing outside it. The queue does the waiting between
 * attempts and asks the runner how long each wait is.
 *
 * It needs Redis: set REDIS_URL in .env.local.
 *
 *   npm run example:flaky
 */

import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import { createLedger, createRunner, defineWorkflow } from "../src";

import type { DispatchType, JsonValueType, StepContextType } from "../src";

const queueName = "agentic-example-flaky";

const flakyStepKey = "section#1";

const refusalsWanted = 2;

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

type CallType = { stepKey: string; outcome: "answered" | "refused" };

/** Stands in for a model API: it refuses the first calls made for one step key, then answers. */
const createProvider = (refusedStepKey: string, refusals: number) => {
	const calls: CallType[] = [];
	const complete = async (
		stepKey: string,
		answer: string,
	): Promise<string> => {
		await sleep(40);
		const refused = calls.filter(
			(one) => one.stepKey === stepKey && one.outcome === "refused",
		).length;
		if (stepKey === refusedStepKey && refused < refusals) {
			calls.push({ stepKey, outcome: "refused" });
			throw new Error(`503 the provider is overloaded (${refused + 1})`);
		}
		calls.push({ stepKey, outcome: "answered" });
		return answer;
	};
	return { calls, complete };
};

const workflow = defineWorkflow({
	name: "write-with-a-flaky-provider",
	version: "1",
	initialStep: "plan",
	steps: [
		{
			name: "plan",
			description: "Choose two subtopics.",
			flow: {
				kind: "fan",
				branch: "section",
				join: "gather",
				onFailure: "failRun",
			},
		},
		{
			name: "section",
			description: "Write one section. The provider refuses one of them.",
			flow: { kind: "end" },
			maxAttempts: 4,
			retry: { delayMs: 300, maxDelayMs: 1200 },
		},
		{
			name: "gather",
			description: "Count the sections.",
			flow: { kind: "end" },
			reads: ["section"],
		},
	],
});

type DeliveryType = { stepKey: string; delivery: number; outcome: string };

const main = async (): Promise<void> => {
	const redisUrl = process.env.REDIS_URL;
	if (!redisUrl) {
		say("REDIS_URL is not set. Copy .env.example to .env.local first.");
		process.exitCode = 1;
		return;
	}

	const provider = createProvider(flakyStepKey, refusalsWanted);

	const runStep = async (context: StepContextType): Promise<JsonValueType> => {
		if (context.step === "plan") {
			const answer = await provider.complete(
				context.key,
				"what a retry costs\nwhat a retry saves",
			);
			return answer.split("\n");
		}
		if (context.step === "section") {
			const subtopic = String(context.branch?.item);
			const text = await provider.complete(
				context.key,
				`A paragraph about ${subtopic}.`,
			);
			return { subtopic, text };
		}
		return { sections: Object.keys(context.outputs).length };
	};

	const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
	const queue = new Queue<DispatchType>(queueName, { connection });
	await queue.obliterate({ force: true }).catch(() => undefined);

	const ledger = createLedger();
	const runner = createRunner(workflow, {
		...ledger,
		enqueue: async (dispatch) => {
			await queue.add(dispatch.stepKey, dispatch, {
				jobId: `${dispatch.runId}-${dispatch.stepKey}-${dispatch.pass}`,
				attempts: 10,
				backoff: { type: "custom" },
				removeOnComplete: true,
				removeOnFail: true,
			});
		},
		runStep,
	});

	heading(`The provider refuses ${flakyStepKey} ${refusalsWanted} times`);
	say("   plan -> a branch for each of 2 subtopics -> gather");
	say(
		`   section may throw ${workflow.steps[1]?.maxAttempts} times, waiting ${runner.retryDelayMs(flakyStepKey, 1)}ms then ${runner.retryDelayMs(flakyStepKey, 2)}ms`,
	);

	const deliveries: DeliveryType[] = [];
	let finished = false;
	const worker = new Worker<DispatchType>(
		queueName,
		async (job) => {
			const { runId, stepKey } = job.data;
			try {
				await runner.execute(job.data);
				deliveries.push({
					stepKey,
					delivery: job.attemptsMade,
					outcome: "ok",
				});
			} catch (error) {
				deliveries.push({
					stepKey,
					delivery: job.attemptsMade,
					outcome: error instanceof Error ? error.message : "threw",
				});
				throw error;
			}
			const run = await ledger.loadRun(runId);
			if (run && run.status !== "running") finished = true;
		},
		{
			connection,
			concurrency: 2,
			settings: {
				backoffStrategy: (attemptsMade, _type, _error, job) =>
					runner.retryDelayMs(String(job?.data.stepKey), attemptsMade),
			},
		},
	);
	await worker.waitUntilReady();

	await runner.start({ runId: "flaky-1", input: {} });

	const giveUpAt = Date.now() + 30_000;
	while (!finished && Date.now() < giveUpAt) await sleep(100);

	heading("Every delivery the queue made");
	say("   the queue's own count of earlier deliveries is beside each one");
	for (const one of deliveries)
		say(
			`     ${one.stepKey.padEnd(10)} delivery ${one.delivery}  ${one.outcome}`,
		);

	const run = await ledger.loadRun("flaky-1");
	heading("What the run recorded");
	say(`   status: ${run?.status}`);
	say("   `attempt` is how many times the step had thrown before it finished");
	for (const [recordKey, record] of Object.entries(run?.records ?? {}))
		say(
			`     ${recordKey.padEnd(10)} attempt ${record.attempt}  ${JSON.stringify(record.output)}`,
		);

	heading("What the provider was asked");
	const stepKeys = [...new Set(provider.calls.map((one) => one.stepKey))];
	const callsOf = (stepKey: string, outcome: CallType["outcome"]): number =>
		provider.calls.filter(
			(one) => one.stepKey === stepKey && one.outcome === outcome,
		).length;
	for (const stepKey of stepKeys)
		say(
			`     ${stepKey.padEnd(10)} answered ${callsOf(stepKey, "answered")}, refused ${callsOf(stepKey, "refused")}`,
		);

	const kept =
		run?.status === "succeeded" &&
		run.records[flakyStepKey]?.attempt === refusalsWanted &&
		callsOf(flakyStepKey, "refused") === refusalsWanted &&
		stepKeys.every((stepKey) => callsOf(stepKey, "answered") === 1);
	say(
		`\n   the run finished and every step was answered once: ${kept ? "yes" : "NO"}`,
	);
	if (!kept) process.exitCode = 1;

	await worker.close();
	await queue.close();
	connection.disconnect();
	say("");
};

await main();
