/** @format */

/**
 * A service that is away for a minute, and the arithmetic that decides whether
 * a run outlives it. The same workflow runs twice against one outage. The
 * first run gives its step 3 attempts, which span less than the outage, and
 * fails. The second gives it 11, which span more, and finishes. The work done
 * before the outage is not done again by either.
 *
 * The service is a function in this file that throws until a timer says it is
 * back, so the example calls nothing outside it. AGENTIC_OUTAGE_SECONDS
 * changes how long it stays away.
 *
 * It needs Redis: set REDIS_URL in .env.local. It takes over a minute.
 *
 *   npm run example:outage
 */

import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import {
	createLedger,
	createRunner,
	defineWorkflow,
	retrySpanMs,
} from "../src";

import type {
	DispatchType,
	JsonValueType,
	RetryType,
	StepContextType,
} from "../src";

const queueName = "agentic-example-outage";

const fetchRetry: RetryType = { delayMs: 2000, maxDelayMs: 8000 };

const fewAttempts = 3;

const enoughAttempts = 11;

const outageSeconds = Number(process.env["AGENTIC_OUTAGE_SECONDS"] ?? 60);

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

const seconds = (ms: number): string => (ms / 1000).toFixed(0);

/** Stands in for a remote service: every call throws until `backAt`. */
const createService = (backAt: number) => ({
	fetch: async (): Promise<string> => {
		await sleep(20);
		const left = Math.ceil((backAt - Date.now()) / 1000);
		if (left > 0)
			throw new Error(`503 service unavailable, back in ${left}s`);
		return "the service answered";
	},
});

const workflow = defineWorkflow({
	name: "write-through-an-outage",
	version: "1",
	initialStep: "plan",
	steps: [
		{
			name: "plan",
			description: "Work that needs no service, done before fetch is tried.",
			flow: { kind: "next", step: "fetch" },
		},
		{
			name: "fetch",
			description: "The step that needs the service that is away.",
			flow: { kind: "next", step: "report" },
			retry: fetchRetry,
		},
		{
			name: "report",
			description: "The last step.",
			flow: { kind: "end" },
			reads: ["plan", "fetch"],
		},
	],
});

type AttemptType = {
	runId: string;
	step: string;
	attempt: number;
	atSeconds: number;
	outcome: string;
};

const main = async (): Promise<void> => {
	const redisUrl = process.env.REDIS_URL;
	if (!redisUrl) {
		say("REDIS_URL is not set. Copy .env.example to .env.local first.");
		process.exitCode = 1;
		return;
	}

	const startedAt = Date.now();
	const service = createService(startedAt + outageSeconds * 1000);
	const elapsed = (): number => (Date.now() - startedAt) / 1000;

	const attempts: AttemptType[] = [];

	const runStep = async (context: StepContextType): Promise<JsonValueType> => {
		const { step, runId, attempt } = context;
		const note = (outcome: string): void => {
			attempts.push({ runId, step, attempt, atSeconds: elapsed(), outcome });
		};

		if (step === "plan") {
			note("ok");
			return { plannedAtSeconds: Math.round(elapsed()) };
		}

		if (step === "fetch") {
			try {
				const answer = await service.fetch();
				note(`ok, ${answer}`);
				return { fetchedAtSeconds: Math.round(elapsed()) };
			} catch (error) {
				note(error instanceof Error ? error.message : "threw");
				throw error;
			}
		}

		return { reported: Object.keys(context.outputs) };
	};

	const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
	const queue = new Queue<DispatchType>(queueName, { connection });
	await queue.obliterate({ force: true }).catch(() => undefined);

	const ledger = createLedger();

	/** Runs the workflow once, with `maxAttempts` for every step, and waits for it to finish. */
	const runWith = async (
		runId: string,
		maxAttempts: number,
	): Promise<void> => {
		const runner = createRunner(workflow, {
			...ledger,
			enqueue: async (dispatch) => {
				await queue.add(dispatch.stepKey, dispatch, {
					jobId: `${dispatch.runId}-${dispatch.stepKey}-${dispatch.pass}`,
					attempts: maxAttempts + 5,
					backoff: { type: "custom" },
					removeOnComplete: true,
					removeOnFail: true,
				});
			},
			runStep,
			maxAttempts,
		});

		let finished = false;
		const worker = new Worker<DispatchType>(
			queueName,
			async (job) => {
				await runner.execute(job.data);
				const run = await ledger.loadRun(job.data.runId);
				if (run && run.status !== "running") finished = true;
			},
			{
				connection,
				concurrency: 1,
				settings: {
					backoffStrategy: (attemptsMade, _type, _error, job) =>
						runner.retryDelayMs(String(job?.data.stepKey), attemptsMade),
				},
			},
		);
		await worker.waitUntilReady();
		await runner.start({ runId, input: {} });

		const giveUpAt = Date.now() + (outageSeconds + 90) * 1000;
		while (!finished && Date.now() < giveUpAt) await sleep(250);
		await worker.close();
	};

	heading(`The service is away for ${outageSeconds} seconds`);
	say("   plan -> fetch (needs the service) -> report");
	say(
		`   fetch waits ${seconds(fetchRetry.delayMs)}s, doubling, up to ${seconds(fetchRetry.maxDelayMs ?? 0)}s`,
	);
	say(
		`   ${String(fewAttempts).padStart(2)} attempts span ${seconds(retrySpanMs(fetchRetry, fewAttempts))}s`,
	);
	say(
		`   ${String(enoughAttempts).padStart(2)} attempts span ${seconds(retrySpanMs(fetchRetry, enoughAttempts))}s`,
	);
	say(
		`   without maxDelayMs, ${enoughAttempts} attempts would span ${seconds(retrySpanMs({ delayMs: fetchRetry.delayMs }, enoughAttempts))}s`,
	);

	heading(`Run one: ${fewAttempts} attempts`);
	await runWith("gives-up", fewAttempts);
	const first = await ledger.loadRun("gives-up");
	say(`   status: ${first?.status} after ${elapsed().toFixed(1)}s`);
	say(`   failure: ${first?.failure?.reason ?? "none"}`);
	say(`   recoverable: ${String(first?.failure?.recoverable)}`);

	heading(`Run two: ${enoughAttempts} attempts`);
	say("   waiting for the service to come back");
	await runWith("waits", enoughAttempts);
	const second = await ledger.loadRun("waits");
	say(`   status: ${second?.status} after ${elapsed().toFixed(1)}s`);
	say(`   revision: ${second?.revision}`);
	say(`   records: ${Object.keys(second?.records ?? {}).join(", ")}`);

	heading("Every attempt, and when it happened");
	for (const one of attempts)
		say(
			`   ${one.runId.padEnd(9)} ${one.step.padEnd(6)} attempt ${String(one.attempt).padStart(2)}  at ${one.atSeconds.toFixed(1).padStart(5)}s  ${one.outcome}`,
		);

	heading("What the outage cost");
	const waited = attempts.filter((one) => one.runId === "waits");
	const refused = waited.filter((one) => one.outcome.startsWith("503"));
	const planned = waited.filter((one) => one.step === "plan");
	say(`   the run that waited was refused ${refused.length} times`);
	say(
		`   its plan step ran ${planned.length} time(s) across ${waited.length} attempts`,
	);
	const answered = waited.find((one) => one.outcome.startsWith("ok, "));
	if (answered)
		say(
			`   the service came back at ${outageSeconds}s and fetch finished at ${answered.atSeconds.toFixed(1)}s, ${(answered.atSeconds - outageSeconds).toFixed(1)}s later`,
		);

	const kept =
		first?.status === "failed" &&
		second?.status === "succeeded" &&
		planned.length === 1;
	say(
		`\n   run one failed, run two finished, and plan ran once: ${kept ? "yes" : "NO"}`,
	);
	if (!kept) process.exitCode = 1;

	await queue.close();
	connection.disconnect();
	say("");
};

await main();
