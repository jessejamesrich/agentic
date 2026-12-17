/** @format */

/**
 * Several models in parallel with a review loop. A fan sends one image to
 * three questions, each answered by the model the step picks. The join reads
 * all three answers and reconciles them into one verdict, and a loop sends the
 * verdict round a second time.
 *
 * The records hold each answer and never the image: every step that needs the
 * image reads the file itself, so the bytes are not saved with the run. The
 * last section checks that.
 *
 * It needs Redis, a Gemini key and a PNG: set REDIS_URL and GEMINI_API_KEY in
 * .env.local. It calls a paid API.
 *
 *   npm run example:models -- path/to/image.png
 */

import { readFileSync, statSync } from "node:fs";

import { GoogleGenAI } from "@google/genai";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import { createLedger, createRunner, defineWorkflow } from "../src";

import type {
	DispatchType,
	JsonValueType,
	RunType,
	StepContextType,
} from "../src";

const queueName = "agentic-example-models";

/** The API version the preview models below are served on. */
const apiVersion = process.env["AGENTIC_API_VERSION"] ?? "v1beta";

const proModel = "gemini-3.1-pro-preview";

const flashModel = "gemini-3-flash-preview";

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

type QuestionType = { about: string; model: string; ask: string };

const questions: QuestionType[] = [
	{
		about: "the words",
		model: flashModel,
		ask: "Read every word of text in this image, in reading order. Return the words only, no commentary.",
	},
	{
		about: "the layout",
		model: proModel,
		ask: "Describe this image's layout in at most 40 words: what regions it has and how they are arranged. No praise, no advice.",
	},
	{
		about: "the confusion",
		model: proModel,
		ask: "Name the single thing most likely to confuse someone seeing this image for the first time, in at most 30 words. If nothing would, say so.",
	},
];

const workflow = defineWorkflow({
	name: "look-at-one-image",
	version: "1",
	initialStep: "open",
	steps: [
		{
			name: "open",
			description: "List the questions. No model.",
			flow: {
				kind: "fan",
				branch: "look",
				join: "stitch",
				onFailure: "collect",
			},
			maxAttempts: 2,
		},
		{
			name: "look",
			description: "Ask one model one question about the image.",
			flow: { kind: "end" },
		},
		{
			name: "stitch",
			description: "Reconcile the answers into one verdict, twice.",
			flow: {
				kind: "loop",
				back: "stitch",
				maxPasses: 2,
				exit: "report",
			},
			reads: ["look", "stitch"],
		},
		{
			name: "report",
			description: "The last step.",
			flow: { kind: "end" },
		},
	],
});

type SpendType = { stepKey: string; model: string; tokens: number; ms: number };

type AnswerType = { about: string; answer: string };

const fieldOf = (output: JsonValueType | undefined, name: string): string => {
	if (!output || typeof output !== "object" || Array.isArray(output))
		return "";
	const value = output[name];
	return typeof value === "string" ? value : "";
};

/** Every `look` answer among some outputs, in the order of their keys. */
const answersOf = (outputs: Record<string, JsonValueType>): AnswerType[] =>
	Object.keys(outputs)
		.filter((recordKey) => recordKey.startsWith("look#"))
		.sort()
		.map((recordKey) => ({
			about: fieldOf(outputs[recordKey], "about"),
			answer: fieldOf(outputs[recordKey], "answer"),
		}))
		.filter((one) => one.about && one.answer);

/** The verdict of the latest `stitch` pass among some outputs, or an empty string. */
const lastVerdictOf = (outputs: Record<string, JsonValueType>): string => {
	const recordKey = Object.keys(outputs)
		.filter((one) => one.startsWith("stitch@"))
		.sort()
		.at(-1);
	return recordKey ? fieldOf(outputs[recordKey], "verdict") : "";
};

const outputsOf = (run: RunType | null): Record<string, JsonValueType> =>
	Object.fromEntries(
		Object.entries(run?.records ?? {}).map(([recordKey, record]) => [
			recordKey,
			record.output,
		]),
	);

const main = async (): Promise<void> => {
	const apiKey = process.env.GEMINI_API_KEY;
	const redisUrl = process.env.REDIS_URL;
	if (!apiKey || !redisUrl) {
		say("Set GEMINI_API_KEY and REDIS_URL in .env.local.");
		process.exitCode = 1;
		return;
	}

	const imagePath = process.argv[2];
	if (!imagePath || !statSync(imagePath, { throwIfNoEntry: false })) {
		say("Pass a PNG: npm run example:models -- path/to/image.png");
		process.exitCode = 1;
		return;
	}
	const imageBytes = statSync(imagePath).size;

	const genai = new GoogleGenAI({ apiKey, apiVersion });
	const spend: SpendType[] = [];

	const ask = async (
		stepKey: string,
		model: string,
		prompt: string,
		withImage: boolean,
	): Promise<string> => {
		const startedAt = Date.now();
		const parts: Record<string, unknown>[] = [{ text: prompt }];
		if (withImage)
			parts.push({
				inlineData: {
					mimeType: "image/png",
					data: readFileSync(imagePath).toString("base64"),
				},
			});
		const response = await genai.models.generateContent({
			model,
			contents: [{ role: "user", parts }],
		});
		const usage = response.usageMetadata;
		spend.push({
			stepKey,
			model,
			tokens:
				(usage?.promptTokenCount ?? 0) + (usage?.candidatesTokenCount ?? 0),
			ms: Date.now() - startedAt,
		});
		return (response.text ?? "").trim();
	};

	const runStep = async (context: StepContextType): Promise<JsonValueType> => {
		if (context.step === "open") return questions.map((one) => one.about);

		if (context.step === "look") {
			const question = questions[context.branch?.index ?? -1];
			if (!question) throw new Error("no question for this branch");
			const answer = await ask(
				context.key,
				question.model,
				question.ask,
				true,
			);
			return { about: question.about, model: question.model, answer };
		}

		if (context.step === "stitch") {
			const answers = answersOf(context.outputs);
			const earlier = lastVerdictOf(context.outputs);
			const verdict = await ask(
				context.key,
				proModel,
				[
					"Three models looked at one image and answered three questions.",
					"Write one paragraph, at most 70 words, that reconciles them into a",
					"single account of what the image shows and its one weakness. Where",
					"they disagree, say which you trust and why, in the same paragraph.",
					earlier
						? `\nAn earlier pass said:\n${earlier}\nBe more specific.`
						: "",
					`\n${answers.map((one) => `About ${one.about}:\n${one.answer}`).join("\n\n")}`,
				].join(" "),
				false,
			);
			return { verdict, reconciled: answers.length };
		}

		return { finished: true };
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
				backoff: { type: "exponential", delay: 400 },
				removeOnComplete: { count: 100 },
			});
		},
		runStep,
		maxAttempts: 3,
	});

	heading("One image, three questions, in parallel");
	say(`   image: ${imagePath}, ${(imageBytes / 1024).toFixed(0)} KB`);
	say("   open -> a branch for each of 3 questions -> stitch x2 -> report");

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
	await runner.start({ runId: "models-1", input: { image: imagePath } });

	const giveUpAt = Date.now() + 240_000;
	while (!finished && Date.now() < giveUpAt) {
		await new Promise((resolve) => setTimeout(resolve, 250));
	}

	const run = await ledger.loadRun("models-1");
	const outputs = outputsOf(run);
	heading("What the run recorded");
	say(
		`   status: ${run?.status} in ${Math.round((Date.now() - startedAt) / 1000)}s`,
	);
	say(`   revision: ${run?.revision}`);
	say(`   records: ${Object.keys(outputs).join(", ")}`);
	if (run?.status !== "succeeded") process.exitCode = 1;
	if (run?.failure)
		say(`   failure: ${run.failure.stepKey}, ${run.failure.reason}`);
	for (const [recordKey, output] of Object.entries(outputs)) {
		const reason = fieldOf(output, "reason");
		if (reason) say(`   ${recordKey} failed: ${reason.slice(0, 180)}`);
	}

	heading("What each model said");
	for (const one of answersOf(outputs))
		say(
			`\n   ${one.about}:\n     ${one.answer.replaceAll("\n", "\n     ").slice(0, 420)}`,
		);

	heading("The verdict they were reconciled into");
	say(`\n   ${lastVerdictOf(outputs).replaceAll("\n", "\n   ")}`);

	heading("What it cost, by model");
	const byModel = new Map<
		string,
		{ calls: number; tokens: number; ms: number }
	>();
	for (const one of spend) {
		const held = byModel.get(one.model) ?? { calls: 0, tokens: 0, ms: 0 };
		byModel.set(one.model, {
			calls: held.calls + 1,
			tokens: held.tokens + one.tokens,
			ms: held.ms + one.ms,
		});
	}
	for (const [model, totals] of byModel)
		say(
			`   ${model.padEnd(24)} ${totals.calls} call(s)  ${totals.tokens} tokens  ${totals.ms}ms`,
		);
	say(`   ${spend.length} calls in total across ${byModel.size} models`);

	heading("The image is not in the records");
	const encoded = /[A-Za-z0-9+/]{400,}={0,2}/;
	const serialised = JSON.stringify(run?.records ?? {});
	say(`   the records are ${(serialised.length / 1024).toFixed(1)} KB`);
	say(`   the image is ${(imageBytes / 1024).toFixed(0)} KB`);
	say(
		encoded.test(serialised)
			? "   FOUND a long run of base64 in a record"
			: "   no long run of base64 in any record",
	);
	// The same test on a record that does carry the image, to show it can fail.
	const withImage = JSON.stringify({
		answer: readFileSync(imagePath).toString("base64"),
	});
	say(
		encoded.test(withImage)
			? "   the same test finds one in a record that carries the image"
			: "   the same test misses a record that carries the image, so it shows nothing",
	);
	if (encoded.test(serialised) || !encoded.test(withImage))
		process.exitCode = 1;

	await worker.close();
	await queue.close();
	connection.disconnect();
	say("");
};

await main();
