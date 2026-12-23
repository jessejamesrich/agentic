/** @format */

/**
 * A run steered while it runs, by messages a model reads.
 *
 * The workflow rewrites a nursery rhyme one word at a time: a fan that runs
 * in order, one model call per word. While it runs, three messages are sent
 * to it from outside, as a person would type them. Before each word the
 * runner hands any new message to the steer, which asks a model whether to
 * carry on, leave the next word alone, or stop. The words already read reach
 * every later step, so an instruction in plain words changes the words still
 * to come.
 *
 * It needs a Gemini key: set GEMINI_API_KEY in .env.local. It calls a paid
 * API, about twenty short requests.
 *
 *   npm run example:steer
 */

import { GoogleGenAI } from "@google/genai";

import { createLedger, createRunner, defineWorkflow } from "../src";

import type {
	DispatchType,
	JsonValueType,
	SteerAnswerType,
	SteerContextType,
	StepContextType,
} from "../src";

const modelName = "gemini-2.5-flash";

const rhyme =
	"Baa baa black sheep have you any wool yes sir yes sir three bags full";

/** What is sent to the run, and after which word. */
const messages: Record<number, string> = {
	2: "leave the next word exactly as it is",
	6: "from now on, make every word about the sea",
	11: "that is enough, stop here",
};

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const workflow = defineWorkflow({
	name: "rewrite-a-rhyme",
	version: "1",
	steerable: true,
	initialStep: "split",
	steps: [
		{
			name: "split",
			description: "Split the rhyme into its words.",
			flow: {
				kind: "fan",
				branch: "word",
				join: "gather",
				onFailure: "failRun",
				inOrder: true,
			},
		},
		{
			name: "word",
			description: "Replace one word with a synonym.",
			flow: { kind: "end" },
		},
		{
			name: "gather",
			description: "Put the rhyme back together. No model.",
			flow: { kind: "end" },
		},
	],
});

const firstLine = (text: string): string =>
	(text.split("\n")[0] ?? "").trim().replaceAll(/[^a-zA-Z'-]/g, "");

/** The answer a model gave, read from its first word, with the rest as the reason. */
const answerOf = (text: string): SteerAnswerType => {
	const [first = "", ...rest] = text.trim().split(/\s+/);
	const reason = rest.join(" ") || "the model said so";
	const word = first.toLowerCase().replaceAll(/[^a-z]/g, "");
	if (word === "skip") return { action: "skip", reason };
	if (word === "stop") return { action: "stop", reason };
	return { action: "continue" };
};

const main = async (): Promise<void> => {
	const apiKey = process.env.GEMINI_API_KEY;
	if (!apiKey) {
		say("Set GEMINI_API_KEY in .env.local.");
		process.exitCode = 1;
		return;
	}
	const genai = new GoogleGenAI({ apiKey });
	const ask = async (prompt: string): Promise<string> => {
		const response = await genai.models.generateContent({
			model: modelName,
			contents: prompt,
		});
		return (response.text ?? "").trim();
	};

	const runStep = async (context: StepContextType): Promise<JsonValueType> => {
		if (context.step === "split") return rhyme.split(" ");
		if (context.step === "word") {
			const word = String(context.branch?.item ?? "");
			const told = context.messages.map(String);
			const replaced = firstLine(
				await ask(
					[
						`Give one synonym for the word "${word}" as it is used in the line "${rhyme}".`,
						...(told.length > 0
							? [`Follow these instructions too: ${told.join("; ")}.`]
							: []),
						"Answer with the single word and nothing else.",
					].join("\n"),
				),
			);
			say(`  ${word.padEnd(6)} -> ${replaced}`);
			return { word: replaced || word };
		}
		const words = (context.branches ?? []).map((branch) => {
			const output = branch.output;
			const written =
				output !== null &&
				typeof output === "object" &&
				!Array.isArray(output)
					? output["word"]
					: undefined;
			return branch.skipped || typeof written !== "string"
				? String(branch.item)
				: written;
		});
		return { rhyme: words.join(" ") };
	};

	const steer = async (
		context: SteerContextType,
	): Promise<SteerAnswerType> => {
		const said = context.messages.map((message) => String(message.body));
		const text = await ask(
			[
				"You steer a job that replaces each word of a rhyme with a synonym, one word at a time.",
				`The next word to replace is "${String(context.branch?.item)}", word ${(context.branch?.index ?? 0) + 1} of ${context.branch?.of ?? "?"}.`,
				`Someone has just written: ${said.map((one) => `"${one}"`).join(", ")}.`,
				"Answer with one word first, then a few words saying why:",
				"skip if it asks to leave the next word alone, unchanged or skipped;",
				"stop if it asks to end the job;",
				"continue for anything else, such as how the words should be written.",
			].join("\n"),
		);
		const answer = answerOf(text);
		say(`  steer: ${said.join(" / ")} => ${answer.action}`);
		return answer;
	};

	const queue: DispatchType[] = [];
	const ledger = createLedger();
	const runner = createRunner(workflow, {
		...ledger,
		enqueue: async (dispatch) => {
			queue.push(dispatch);
		},
		runStep,
		steer,
	});

	const runId = "rhyme-1";
	say(`\n${rhyme}\n`);
	await runner.start({ runId, input: {} });
	for (let job = queue.shift(); job; job = queue.shift()) {
		await runner.execute(job);
		// A message from outside, as a person would send it while the run goes on.
		const index = Number(job.stepKey.split("#")[1]);
		const message = job.stepKey.startsWith("word#")
			? messages[index]
			: undefined;
		if (message) {
			say(`  >> sent: "${message}"`);
			await runner.signal(runId, {
				id: `after-word-${index}`,
				body: message,
			});
		}
	}

	const run = await ledger.loadRun(runId);
	const gathered = run?.records["gather"]?.output;
	const written =
		gathered !== null &&
		typeof gathered === "object" &&
		!Array.isArray(gathered)
			? gathered["rhyme"]
			: undefined;
	say(`\n${String(written ?? "(no rhyme)")}\n`);
	say(`status: ${run?.status}`);
	for (const message of run?.messages ?? [])
		say(
			`  "${String(message.body)}" read before ${message.readAt?.stepKey ?? "nothing"}: ${message.answer?.action ?? "unread"}`,
		);
};

void main();
