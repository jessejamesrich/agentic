/** @format */

/**
 * A child run that fails is a failed attempt of the step that started it. Below
 * the step's `maxAttempts` the step is tried again: its handler runs again and
 * starts a new child, named for how many failed before it.
 */

import { describe, expect, it } from "vitest";

import { ChildRunFailedError, defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type {
	DispatchType,
	JsonValueType,
	RunnerType,
	StepContextType,
	StepType,
} from "../index";

const drafting = defineWorkflow({
	name: "drafting",
	version: "1",
	initialStep: "write",
	steps: [step("write", { kind: "next", step: "check" }), step("check")],
});

const publishingWith = (draft: Partial<StepType>) =>
	defineWorkflow({
		name: "publishing",
		version: "1",
		initialStep: "draft",
		steps: [
			step(
				"draft",
				{ kind: "next", step: "publish" },
				{ workflow: "drafting", maxAttempts: 3, ...draft },
			),
			step("publish", { kind: "end" }, { reads: ["draft"] }),
			...(draft.onError === undefined
				? []
				: [step("report", { kind: "end" }, { reads: ["draft"] })]),
		],
	});

// A handler whose `check` fails in the child runs named.
const failingIn =
	(childIds: string[]) =>
	(context: StepContextType): JsonValueType => {
		if (context.step === "draft") return { attempt: context.attempt };
		if (context.step === "check" && childIds.includes(context.runId))
			throw new Error(`${context.runId} is empty`);
		if (context.step === "check")
			return {
				from: context.runId,
				asked: context.input["attempt"] ?? null,
			};
		if (context.step === "publish") return context.outputs["draft"] ?? null;
		if (context.step === "report") return context.outputs["draft"] ?? null;
		return {};
	};

// Executes the waiting jobs of one run, and the ones they enqueue for it, leaving every other job queued.
const drainRun = async (
	runner: RunnerType,
	queue: DispatchType[],
	runId: string,
): Promise<void> => {
	for (
		let at = queue.findIndex((job) => job.runId === runId);
		at !== -1;
		at = queue.findIndex((job) => job.runId === runId)
	) {
		const [job] = queue.splice(at, 1);
		if (job) await runner.execute(job);
	}
};

describe("a child run that fails", () => {
	it("starts a new child and takes its output when the step has attempts left", async () => {
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			[publishingWith({}), drafting],
			failingIn(["run/draft"]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drainWithRedelivery(5);

		expect((await run("run/draft")).status).toBe("failed");
		expect((await run("run/draft~1")).status).toBe("succeeded");
		const parent = await run();
		expect(parent.status).toBe("succeeded");
		expect(parent.records["draft"]?.output).toEqual({
			from: "run/draft~1",
			asked: 1,
		});
		expect(parent.records["draft"]?.attempt).toBe(1);
		expect(ran.filter((key) => key === "draft")).toHaveLength(2);
	});

	it("hands the step's failure to the queue, so the queue waits as the step declares before trying again", async () => {
		const { runner, take, drain, queue } = createHarness(
			[publishingWith({ retry: { delayMs: 500 } }), drafting],
			failingIn(["run/draft"]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("draft"));
		await drainRun(runner, queue, "run/draft");
		const woken = take("draft");
		await expect(runner.execute(woken)).rejects.toBeInstanceOf(
			ChildRunFailedError,
		);
		expect(runner.retryDelayMs("draft", 1, "publishing")).toBe(500);
		queue.push(woken);
		await drain();
	});

	it("puts the step out of attempts once its last child fails, and the step's onError decides", async () => {
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			[publishingWith({ onError: "report" }), drafting],
			failingIn(["run/draft", "run/draft~1", "run/draft~2"]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drainWithRedelivery(5);

		const parent = await run();
		expect(parent.status).toBe("succeeded");
		expect(parent.records["report"]?.output).toMatchObject({
			failed: true,
			reason: "run run/draft~2 failed: run/draft~2 is empty",
		});
		expect(ran.filter((key) => key === "draft")).toHaveLength(3);
		expect(await runner.requeue("run")).toBe(0);
	});

	it("fails the run once its last child fails, when nothing catches it", async () => {
		const { runner, drainWithRedelivery, run } = createHarness(
			[publishingWith({ maxAttempts: 2 }), drafting],
			failingIn(["run/draft", "run/draft~1"]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drainWithRedelivery(5);
		const parent = await run();
		expect(parent.status).toBe("failed");
		expect(parent.failure?.reason).toBe(
			"run run/draft~1 failed: run/draft~1 is empty",
		);
	});

	it("counts a thrown handler and a failed child against the same attempts, and names the child for the children before it", async () => {
		let thrown = false;
		const failing = failingIn(["run/draft"]);
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			[publishingWith({}), drafting],
			(context) => {
				if (context.step === "draft" && !thrown) {
					thrown = true;
					throw new Error("the model timed out");
				}
				return failing(context);
			},
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drainWithRedelivery(5);
		const parent = await run();
		expect(parent.status).toBe("succeeded");
		expect(parent.records["draft"]?.output).toEqual({
			from: "run/draft~1",
			asked: 2,
		});
		expect(ran.filter((key) => key === "draft")).toHaveLength(3);
	});

	it("is tried again inside a fan's branch, under the branch's own key", async () => {
		const batch = defineWorkflow({
			name: "batch",
			version: "1",
			initialStep: "list",
			steps: [
				step("list", {
					kind: "fan",
					branch: "draft",
					join: "gather",
					onFailure: "failRun",
				}),
				step(
					"draft",
					{ kind: "end" },
					{ workflow: "drafting", maxAttempts: 2 },
				),
				step("gather"),
			],
		});
		const { runner, drainWithRedelivery, run } = createHarness(
			[batch, drafting],
			(context): JsonValueType => {
				if (context.step === "list") return ["a", "b"];
				return failingIn(["run/draft#1"])(context);
			},
		);
		await runner.start({ runId: "run", input: {}, workflow: "batch" });
		await drainWithRedelivery(5);
		expect((await run()).status).toBe("succeeded");
		expect((await run("run/draft#1~1")).parent).toEqual({
			runId: "run",
			stepKey: "draft#1",
			pass: "0",
		});
		expect((await run()).records["draft#1"]?.output).toMatchObject({
			from: "run/draft#1~1",
		});
	});

	it("starts one new child however many times the queue delivers the step that saw the failure", async () => {
		const { ledger, runner, take, queue, drain, run, ran } = createHarness(
			[publishingWith({}), drafting],
			failingIn(["run/draft"]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("draft"));
		await drainRun(runner, queue, "run/draft");
		const woken = take("draft");
		await expect(runner.execute(woken)).rejects.toThrow("run/draft is empty");
		await runner.execute(woken);
		await runner.execute(woken);
		await runner.execute(woken);
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ran.filter((key) => key === "draft")).toHaveLength(2);
		expect(await ledger.loadRun("run/draft~2")).toBeNull();
	});

	it("is not tried again when it was cancelled", async () => {
		const { runner, take, drainWithRedelivery, run, ran } = createHarness(
			[publishingWith({}), drafting],
			failingIn([]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("draft"));
		await runner.cancel("run/draft", "stopped by hand");
		await drainWithRedelivery(5);
		expect(ran.filter((key) => key === "draft")).toHaveLength(1);
		const parent = await run();
		expect(parent.status).toBe("failed");
		expect(parent.failure?.reason).toBe(
			"run run/draft cancelled: stopped by hand",
		);
	});

	it("cancels the child it is waiting on now when the parent is cancelled", async () => {
		const { runner, take, queue, run } = createHarness(
			[publishingWith({}), drafting],
			failingIn(["run/draft"]),
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("draft"));
		await drainRun(runner, queue, "run/draft");
		const woken = take("draft");
		await expect(runner.execute(woken)).rejects.toThrow("run/draft is empty");
		await runner.execute(woken);
		await runner.cancel("run", "stopped by hand");
		expect((await run()).status).toBe("cancelled");
		expect((await run("run/draft~1")).status).toBe("cancelled");
	});
});
