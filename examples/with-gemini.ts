/** @format */

/**
 * A fan of model calls joined into one answer. `plan` asks a model for three
 * subtopics, a branch writes a section for each at the same time, `gather`
 * joins them without a model, and `critique` reads the draft back twice.
 *
 * It then delivers a finished step again and shows the token count does not
 * move: a step with a record is replayed from the record, not run.
 *
 * It needs Redis and a Gemini key: set REDIS_URL and GEMINI_API_KEY in
 * .env.local. It calls a paid API.
 *
 *   npm run example:gemini
 */

import { GoogleGenAI } from "@google/genai";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import { createLedger, createRunner, defineWorkflow } from "../src";

import type { DispatchType, JsonValueType, StepContextType } from "../src";

const queueName = "agentic-example-gemini";

const modelName = "gemini-2.5-flash";

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const workflow = defineWorkflow({
	name: "write-a-short-piece",
	version: "1",
	initialStep: "plan",
	steps: [
		{
			name: "plan",
			description: "Choose three subtopics to cover.",
			flow: {
				kind: "fan",
				branch: "section",
				join: "gather",
				onFailure: "collect",
			},
		},
		{
			name: "section",
			description: "Write one section from one subtopic.",
			flow: { kind: "end" },
		},
		{
			name: "gather",
			description: "Count the sections. No model.",
			flow: { kind: "next", step: "critique" },
			reads: ["section"],
		},
		{
			name: "critique",
			description: "Read the draft back and name its weakest sentence.",
			flow: {
				kind: "loop",
				back: "critique",
				maxPasses: 2,
				exit: "finish",
			},
			reads: ["section"],
		},
		{
			name: "finish",
			description: "The last step.",
			flow: { kind: "end" },
		},
	],
});

type SpendType = { stepKey: string; tokens: number };

/** The text of each section among some outputs, in the order of their keys. */
const textsOf = (outputs: Record<string, JsonValueType>): string[] =>
	Object.keys(outputs)
		.sort()
		.map((recordKey) => {
			const output = outputs[recordKey];
			return output &&
				typeof output === "object" &&
				!Array.isArray(output) &&
				typeof output["text"] === "string"
				? output["text"]
				: "";
		})
		.filter(Boolean);

const main = async (): Promise<void> => {
	const apiKey = process.env.GEMINI_API_KEY;
	const redisUrl = process.env.REDIS_URL;
	if (!apiKey || !redisUrl) {
		say("Set GEMINI_API_KEY and REDIS_URL in .env.local.");
		process.exitCode = 1;
		return;
	}

	const genai = new GoogleGenAI({ apiKey });
	const spend: SpendType[] = [];

	const ask = async (stepKey: string, prompt: string): Promise<string> => {
		const response = await genai.models.generateContent({
			model: modelName,
			contents: prompt,
		});
		const usage = response.usageMetadata;
		spend.push({
			stepKey,
			tokens:
				(usage?.promptTokenCount ?? 0) + (usage?.candidatesTokenCount ?? 0),
		});
		return (response.text ?? "").trim();
	};

	const runStep = async (context: StepContextType): Promise<JsonValueType> => {
		const topic = String(context.input["topic"] ?? "a topic");

		if (context.step === "plan") {
			const answer = await ask(
				context.key,
				`List exactly three short subtopics for a piece about ${topic}. One per line, no numbering, no commentary.`,
			);
			return answer
				.split("\n")
				.map((line) => line.replace(/^[-*\d.\s]+/, "").trim())
				.filter(Boolean)
				.slice(0, 3);
		}

		if (context.step === "section") {
			const subtopic = String(context.branch?.item ?? topic);
			const text = await ask(
				context.key,
				`Write one paragraph, at most 60 words, about "${subtopic}" as part of a piece on ${topic}. Plain prose, no heading.`,
			);
			return { subtopic, text, words: text.split(/\s+/).length };
		}

		if (context.step === "gather")
			return { sections: textsOf(context.outputs).length };

		if (context.step === "critique") {
			const draft = textsOf(context.outputs).join("\n\n");
			const note = await ask(
				context.key,
				`Here is a draft:\n\n${draft}\n\nName the single weakest sentence and say in one line why. Do not rewrite it.`,
			);
			return { note: note.slice(0, 160) };
		}

		return { finished: true, topic };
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
				backoff: { type: "exponential", delay: 500 },
				removeOnComplete: { count: 100 },
			});
		},
		runStep,
	});

	heading(`A workflow whose steps call ${modelName}`);
	say("   plan -> a branch for each of 3 subtopics -> gather -> critique x2");

	let finished = false;
	const worker = new Worker<DispatchType>(
		queueName,
		async (job) => {
			await runner.execute(job.data);
			const run = await ledger.loadRun(job.data.runId);
			if (run && run.status !== "running") finished = true;
		},
		{ connection, concurrency: 3 },
	);
	await worker.waitUntilReady();

	const startedAt = Date.now();
	await runner.start({
		runId: "gemini-1",
		input: { topic: "why durable execution matters for AI pipelines" },
	});

	const giveUpAt = Date.now() + 180_000;
	while (!finished && Date.now() < giveUpAt) {
		await new Promise((resolve) => setTimeout(resolve, 200));
	}

	const run = await ledger.loadRun("gemini-1");
	if (run?.status !== "succeeded") process.exitCode = 1;
	heading("What the run recorded");
	say(
		`   status: ${run?.status} in ${Math.round((Date.now() - startedAt) / 1000)}s`,
	);
	say(`   revision: ${run?.revision}`);
	for (const [recordKey, record] of Object.entries(run?.records ?? {}))
		say(
			`     ${recordKey.padEnd(20)} ${JSON.stringify(record.output).slice(0, 96)}`,
		);

	heading("What it cost, by step");
	const total = spend.reduce((sum, one) => sum + one.tokens, 0);
	for (const one of spend)
		say(`     ${one.stepKey.padEnd(11)} ${one.tokens} tokens`);
	say(`   ${spend.length} model calls, ${total} tokens`);

	heading("A step delivered again costs nothing");
	await runner.execute({ runId: "gemini-1", stepKey: "plan", pass: "0" });
	const after = spend.reduce((sum, one) => sum + one.tokens, 0);
	say(`   tokens before: ${total}, after delivering plan again: ${after}`);
	say(
		after === total
			? "   unchanged: the step was replayed from its record, not run"
			: "   CHANGED: the step ran again",
	);
	if (after !== total) process.exitCode = 1;

	heading("The piece it wrote");
	const sections = Object.fromEntries(
		Object.entries(run?.records ?? {})
			.filter(([recordKey]) => recordKey.startsWith("section#"))
			.map(([recordKey, record]) => [recordKey, record.output]),
	);
	for (const text of textsOf(sections)) say(`\n   ${text}`);

	await worker.close();
	await queue.close();
	connection.disconnect();
	say("");
};

await main();
