/** @format */

/**
 * A run of a steerable workflow takes messages while it runs. Before its next
 * step, or the next branch of a fan that runs in order, the runner's steer
 * reads what arrived and answers continue, skip, stop or goto, in the same
 * write that marks the messages read.
 */

import { describe, expect, it } from "vitest";

import {
	createLedger,
	createRunner,
	defineWorkflow,
	MessageRefusedError,
	WorkflowDefinitionError,
} from "../index";
import { createHarness, step } from "./harness";

import type {
	JsonValueType,
	SteerAnswerType,
	SteerContextType,
	StepContextType,
} from "../index";

const words = ["baa", "baa", "black", "sheep"];

/** Each word of the rhyme in its own branch, one after another, then a title and a publish. */
const rhyme = defineWorkflow({
	name: "rhyme",
	version: "1",
	steerable: true,
	initialStep: "split",
	steps: [
		step("split", {
			kind: "fan",
			branch: "word",
			join: "gather",
			onFailure: "failRun",
			inOrder: true,
		}),
		step("word"),
		step("gather", { kind: "next", step: "title" }),
		step("title", { kind: "next", step: "publish" }),
		step("publish"),
	],
});

const rewriting = (context: StepContextType): JsonValueType => {
	if (context.step === "split") return words;
	if (context.step === "word")
		return { word: String(context.branch?.item ?? "").toUpperCase() };
	if (context.step === "gather")
		return (context.branches ?? []).map((branch) =>
			branch.skipped ? `(${String(branch.item)})` : branch.output,
		);
	return { messages: context.messages };
};

/** A steer that answers from a script keyed by the step it is asked before, and continues elsewhere. */
const scripted = (answers: Record<string, SteerAnswerType>) => {
	const asked: SteerContextType[] = [];
	return {
		asked,
		steer: async (context: SteerContextType): Promise<SteerAnswerType> => {
			asked.push(context);
			return answers[context.key] ?? { action: "continue" };
		},
	};
};

/** Starts the rhyme, runs it to the branch at `index`, and sends `body` before that branch starts. */
const sentBefore = async (
	answers: Record<string, SteerAnswerType>,
	index: number,
	body: JsonValueType,
) => {
	const steering = scripted(answers);
	const harness = createHarness(rhyme, rewriting, { steer: steering.steer });
	await harness.runner.start({ runId: "run", input: {} });
	await harness.runner.execute(harness.take("split"));
	for (let at = 0; at < index; at += 1)
		await harness.runner.execute(harness.take(`word#${at}`));
	expect(await harness.runner.signal("run", { id: "m1", body })).toBe(true);
	await harness.drain();
	return { ...harness, asked: steering.asked };
};

describe("a message sent to a run", () => {
	it("is kept on the run, unread, until a steer reads it", async () => {
		const { runner, take, run } = createHarness(rhyme, rewriting, {
			steer: async () => ({ action: "continue" }),
		});
		await runner.start({ runId: "run", input: {} });
		expect(await runner.signal("run", { id: "m1", body: "skip" })).toBe(true);
		const kept = await run();
		expect(kept.messages).toEqual([
			{
				id: "m1",
				index: 0,
				body: "skip",
				sentAt: expect.any(String),
				readAt: null,
				answer: null,
			},
		]);
		await runner.execute(take("split"));
		expect((await run()).messages[0]?.readAt).toEqual({
			stepKey: "split",
			pass: "0",
		});
	});

	it("is read once, by the first boundary after it arrives", async () => {
		const { asked, run } = await sentBefore({}, 1, "faster please");
		expect(asked).toHaveLength(1);
		expect(asked[0]?.key).toBe("word#1");
		expect(asked[0]?.messages.map((message) => message.body)).toEqual([
			"faster please",
		]);
		expect((await run()).messages[0]?.answer).toEqual({ action: "continue" });
	});

	it("reaches every later step through `messages` once it is read", async () => {
		const { run } = await sentBefore({}, 2, "make the rest about the sea");
		expect((await run()).records["publish"]?.output).toEqual({
			messages: ["make the rest about the sea"],
		});
	});

	it("is refused by a run that has finished, or that does not exist", async () => {
		const { runner, drain } = createHarness(rhyme, rewriting, {
			steer: async () => ({ action: "continue" }),
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(await runner.signal("run", { id: "m3", body: "stop" })).toBe(
			false,
		);
		expect(await runner.signal("nobody", { id: "m4", body: "stop" })).toBe(
			false,
		);
	});

	it("is refused when it is sent to a workflow that is not steerable", async () => {
		const plain = defineWorkflow({
			name: "plain",
			version: "1",
			initialStep: "only",
			steps: [step("only")],
		});
		const { runner } = createHarness(plain);
		await runner.start({ runId: "run", input: {} });
		await expect(
			runner.signal("run", { id: "m5", body: "stop" }),
		).rejects.toBeInstanceOf(MessageRefusedError);
	});

	it("needs a steer for a workflow that is steerable", () => {
		expect(() =>
			createRunner(rhyme, {
				loadRun: async () => null,
				saveRun: async () => false,
				createRun: async () => undefined,
				enqueue: async () => undefined,
				runStep: async () => ({}),
			}),
		).toThrow(WorkflowDefinitionError);
	});
});

describe("between the branches of a fan that runs in order", () => {
	it("skip leaves that branch's work undone and runs the rest", async () => {
		const { ran, run } = await sentBefore(
			{ "word#2": { action: "skip", reason: "leave black alone" } },
			2,
			"skip the next word",
		);
		expect(ran).not.toContain("word#2");
		const done = await run();
		expect(done.status).toBe("succeeded");
		expect(done.records["word#2"]?.output).toEqual({
			skipped: true,
			reason: "leave black alone",
		});
		expect(done.records["gather"]?.output).toEqual([
			{ word: "BAA" },
			{ word: "BAA" },
			"(black)",
			{ word: "SHEEP" },
		]);
	});

	it("stop ends the fan and runs its join with the branches already finished", async () => {
		const { ran, run } = await sentBefore(
			{ "word#1": { action: "stop", reason: "that is enough" } },
			1,
			"stop",
		);
		expect(ran.filter((key) => key.startsWith("word"))).toEqual(["word#0"]);
		const done = await run();
		expect(done.status).toBe("succeeded");
		expect(done.records["gather"]?.output).toEqual([
			{ word: "BAA" },
			"(baa)",
			"(black)",
			"(sheep)",
		]);
	});

	it("goto is refused inside a fan, and fails the run", async () => {
		const { run } = await sentBefore(
			{ "word#1": { action: "goto", step: "publish" } },
			1,
			"jump",
		);
		const done = await run();
		expect(done.status).toBe("failed");
		expect(done.failure?.reason).toMatch(/inside a fan/);
	});
});

describe("before a step outside every fan", () => {
	/** Runs the rhyme up to `title`, sending `body` before it. */
	const beforeTitle = async (answer: SteerAnswerType) => {
		const steering = scripted({ title: answer });
		const harness = createHarness(rhyme, rewriting, {
			steer: steering.steer,
		});
		await harness.runner.start({ runId: "run", input: {} });
		await harness.runner.execute(harness.take("split"));
		for (const [at] of words.entries())
			await harness.runner.execute(harness.take(`word#${at}`));
		await harness.runner.execute(harness.take("gather"));
		await harness.runner.signal("run", { id: "m6", body: "a message" });
		await harness.drain();
		return { ...harness, asked: steering.asked };
	};

	it("continue runs the step", async () => {
		const { ran, run } = await beforeTitle({ action: "continue" });
		expect(ran).toContain("title");
		expect((await run()).status).toBe("succeeded");
	});

	it("skip records the step as skipped and follows its flow", async () => {
		const { ran, run } = await beforeTitle({ action: "skip" });
		expect(ran).not.toContain("title");
		expect(ran).toContain("publish");
		expect((await run()).records["title"]?.output).toEqual({
			skipped: true,
			reason: "skipped",
		});
	});

	it("stop cancels the run with the steer's reason", async () => {
		const { ran, run } = await beforeTitle({
			action: "stop",
			reason: "asked to stop",
		});
		expect(ran).not.toContain("title");
		const done = await run();
		expect(done.status).toBe("cancelled");
		expect(done.failure?.reason).toBe("asked to stop");
	});

	it("goto moves the run forward to the step named", async () => {
		const { ran, run } = await beforeTitle({
			action: "goto",
			step: "publish",
		});
		expect(ran).not.toContain("title");
		expect(ran.at(-1)).toBe("publish");
		const done = await run();
		expect(done.status).toBe("succeeded");
		expect(done.records["title"]?.output).toEqual({
			skipped: true,
			reason: "went to publish",
		});
	});

	it("goto back runs every step from there again, on a new pass", async () => {
		const { ran, run } = await beforeTitle({ action: "goto", step: "split" });
		expect(ran.filter((key) => key === "word#0")).toHaveLength(2);
		const done = await run();
		expect(done.status).toBe("succeeded");
		expect(done.records["title"]?.output).toEqual({
			skipped: true,
			reason: "went to split",
		});
		expect(done.records["word#2@@goto=1"]?.output).toEqual({ word: "BLACK" });
		expect(done.records["title@@goto=1"]?.output).toEqual({
			messages: ["a message"],
		});
		expect(done.records["word#2"]?.output).toEqual({ word: "BLACK" });
	});

	it("an answer that is not one of the four fails the run", async () => {
		// A steer written in plain JavaScript can answer anything.
		const unknownAnswer: SteerAnswerType = JSON.parse('{"action":"pause"}');
		const { run } = await beforeTitle(unknownAnswer);
		expect((await run()).failure?.reason).toMatch(/not continue, skip/);
	});
});

describe("a run steered ahead and then back", () => {
	const line = defineWorkflow({
		name: "line",
		version: "1",
		steerable: true,
		initialStep: "a",
		steps: [
			step("a", { kind: "next", step: "b" }),
			step("b", { kind: "next", step: "c" }),
			step("c", { kind: "next", step: "d" }),
			step("d", { kind: "next", step: "e" }),
			step("e"),
		],
	});

	it("runs the step it passed over, and every step after it again", async () => {
		const { runner, take, ran, run, drain } = createHarness(
			line,
			(context) => ({ at: context.key, pass: context.pass }),
			{
				steer: async (context) => {
					const body = context.messages.at(-1)?.body;
					return typeof body === "string"
						? { action: "goto", step: body }
						: { action: "continue" };
				},
			},
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("a"));
		await runner.signal("run", { id: "ahead", body: "d" });
		await runner.execute(take("b"));
		await runner.execute(take("d"));
		await runner.signal("run", { id: "back", body: "c" });
		await drain();
		expect(ran).toEqual(["a", "d", "c", "d", "e"]);
		const done = await run();
		expect(done.status).toBe("succeeded");
		expect(Object.keys(done.records)).toEqual([
			"a",
			"b",
			"d@@goto=1",
			"e@@goto=1",
			"c@@goto=2",
			"d@@goto=2",
			"e@@goto=2",
		]);
	});
});

describe("a message sent again under its id", () => {
	it("is kept once, and the second send still answers true", async () => {
		const { runner, run } = createHarness(rhyme, rewriting, {
			steer: async () => ({ action: "continue" }),
		});
		await runner.start({ runId: "run", input: {} });
		const message = { id: "only", body: "stop" };
		expect(await runner.signal("run", message)).toBe(true);
		expect(await runner.signal("run", message)).toBe(true);
		expect((await run()).messages.map((one) => one.id)).toEqual(["only"]);
	});
});

describe("a steer that asks a model", () => {
	/** A ledger whose next save of a run that read a message throws, before or after it lands. */
	const crashingOnRead = (when: "before" | "after") => {
		const ledger = createLedger();
		let armed = true;
		return {
			...ledger,
			saveRun: async (
				...args: Parameters<typeof ledger.saveRun>
			): Promise<boolean> => {
				const reads = args[0].messages.some((one) => one.readAt !== null);
				if (!armed || !reads) return ledger.saveRun(...args);
				armed = false;
				if (when === "before") throw new Error("the process died");
				await ledger.saveRun(...args);
				throw new Error("the process died");
			},
		};
	};

	const crashed = async (when: "before" | "after") => {
		let calls = 0;
		const ledger = crashingOnRead(when);
		const harness = createHarness(rhyme, rewriting, {
			...ledger,
			steer: async () => {
				calls += 1;
				return { action: "skip", reason: "asked" };
			},
		});
		await harness.runner.start({ runId: "run", input: {} });
		await harness.runner.signal("run", { id: "skip", body: "skip" });
		const split = harness.take("split");
		await expect(harness.runner.execute(split)).rejects.toThrow("died");
		await harness.runner.execute(split);
		await harness.drain();
		const done = await ledger.loadRun("run");
		return { calls, done, ran: harness.ran };
	};

	it("is asked again when the process died before its answer was saved", async () => {
		const { calls, done, ran } = await crashed("before");
		expect(calls).toBe(2);
		expect(ran).not.toContain("split");
		expect(done?.records["split"]?.output).toEqual({
			skipped: true,
			reason: "asked",
		});
	});

	it("is not asked again once its answer was saved", async () => {
		const { calls, done } = await crashed("after");
		expect(calls).toBe(1);
		expect(done?.messages[0]?.answer).toEqual({
			action: "skip",
			reason: "asked",
		});
	});
});

describe("a delivery of a steered step", () => {
	it("that comes again after a skip is a replay, and the step never runs", async () => {
		const steering = scripted({ title: { action: "skip" } });
		const { runner, take, ran, run, drain, enqueued } = createHarness(
			rhyme,
			rewriting,
			{ steer: steering.steer },
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("split"));
		for (const [at] of words.entries())
			await runner.execute(take(`word#${at}`));
		await runner.execute(take("gather"));
		await runner.signal("run", { id: "m7", body: "skip the title" });
		const title = take("title");
		await runner.execute(title);
		await runner.execute(title);
		await drain();
		expect(ran).not.toContain("title");
		expect(steering.asked).toHaveLength(1);
		expect(
			enqueued.filter((job) => job.stepKey === "publish"),
		).not.toHaveLength(0);
		expect((await run()).status).toBe("succeeded");
	});

	it("that races another reads the messages once", async () => {
		let release = (): void => undefined;
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const answered: string[] = [];
		const { runner, take, run, drain } = createHarness(rhyme, rewriting, {
			steer: async (context) => {
				answered.push(context.key);
				await gate;
				return { action: "skip", reason: "raced" };
			},
		});
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("split"));
		await runner.signal("run", { id: "m8", body: "skip" });
		const first = take("word#0");
		const both = Promise.all([runner.execute(first), runner.execute(first)]);
		release();
		await both;
		await drain();
		const done = await run();
		expect(answered).toEqual(["word#0", "word#0"]);
		expect(done.messages).toHaveLength(1);
		expect(done.messages[0]?.readAt).toEqual({
			stepKey: "word#0",
			pass: "0",
		});
		expect(done.records["gather"]?.output).toEqual([
			"(baa)",
			{ word: "BAA" },
			{ word: "BLACK" },
			{ word: "SHEEP" },
		]);
	});
});

describe("a steer that throws", () => {
	it("counts as a failed attempt of the step, and the queue tries again", async () => {
		let calls = 0;
		const { runner, take, ran, run, drainWithRedelivery } = createHarness(
			rhyme,
			rewriting,
			{
				maxAttempts: 3,
				steer: async () => {
					calls += 1;
					if (calls === 1) throw new Error("the model timed out");
					return { action: "continue" };
				},
			},
		);
		await runner.start({ runId: "run", input: {} });
		await runner.signal("run", { id: "m9", body: "go on" });
		await expect(runner.execute(take("split"))).rejects.toThrow(
			"the model timed out",
		);
		expect(ran).toEqual([]);
		await runner.requeue("run");
		await drainWithRedelivery(3);
		expect(calls).toBe(2);
		expect((await run()).status).toBe("succeeded");
	});
});
