/** @format */

/**
 * A step the queue can deliver no more is given up, and fails as a step out of
 * attempts would: the workflow's onError step runs with the reason, or the run
 * fails with it. A step done by a child run gives up the child's step, so the
 * child fails and its parent handles that as any failed child. A run that
 * waits on nothing has nothing to give up.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { JsonValueType, StepContextType } from "../index";

const reason = "its worker died 3 times while running it";

const writing = (onError?: string) =>
	defineWorkflow({
		name: "writing",
		version: "1",
		initialStep: "write",
		...(onError ? { onError } : {}),
		steps: [
			step("write"),
			...(onError ? [step(onError, { kind: "end" }, { reads: ["*"] })] : []),
		],
	});

const undoing = (context: StepContextType): JsonValueType => {
	if (context.step !== "undone") return { written: true };
	context.fail(`undone: ${context.failures.at(-1)?.reason ?? "no reason"}`);
	return { undone: true };
};

describe("a step the queue cannot deliver", () => {
	it("runs the workflow's onError step with the reason", async () => {
		const { runner, queue, take, drain, ran, run } = createHarness(
			writing("undone"),
			undoing,
		);
		await runner.start({ runId: "run", input: {} });
		take("write");

		expect(await runner.giveUp("run", reason)).toBe(1);
		expect(queue.map((job) => job.stepKey)).toEqual(["undone"]);
		await drain();

		expect(ran).toEqual(["undone"]);
		expect(await run()).toMatchObject({
			status: "failed",
			failure: { reason: `undone: ${reason}` },
		});
	});

	it("fails a run with no onError step, with the reason", async () => {
		const { runner, take, ran, run } = createHarness(writing());
		await runner.start({ runId: "run", input: {} });
		take("write");

		expect(await runner.giveUp("run", reason)).toBe(1);

		expect(ran).toEqual([]);
		expect(await run()).toMatchObject({
			status: "failed",
			failure: { stepKey: "write", reason },
		});
	});

	it("gives up a child run's step, so the child fails and its parent's onError runs", async () => {
		const publishing = defineWorkflow({
			name: "publishing",
			version: "1",
			initialStep: "draft",
			onError: "undone",
			steps: [
				step("draft", { kind: "end" }, { workflow: "writing" }),
				step("undone", { kind: "end" }, { reads: ["*"] }),
			],
		});
		const { runner, queue, drain, ran, run } = createHarness(
			[publishing, writing()],
			undoing,
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		for (let job = queue[0]; job?.runId === "run"; job = queue[0]) {
			queue.shift();
			await runner.execute(job);
		}
		const child = queue.shift();
		expect(child).toMatchObject({ stepKey: "write" });
		expect(queue).toEqual([]);

		expect(await runner.giveUp("run", reason)).toBe(1);
		await drain();

		expect(await run(child?.runId)).toMatchObject({
			status: "failed",
			failure: { stepKey: "write", reason },
		});
		expect(ran).toEqual(["draft", "undone"]);
		expect((await run()).status).toBe("failed");
		expect((await run()).failure?.reason).toContain(reason);
	});

	it("gives up nothing in a run that waits on nothing", async () => {
		const { runner, drain, run } = createHarness(writing());
		await runner.start({ runId: "run", input: {} });
		await drain();

		expect(await runner.giveUp("run", reason)).toBe(0);
		expect((await run()).status).toBe("succeeded");
	});
});
