/** @format */

/**
 * `progressOf` counts the step runs a run has recorded against the step runs
 * it is expected to make, and names what it is waiting on.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow, progressOf } from "../index";

import { createHarness, step } from "./harness";

const line = defineWorkflow({
	name: "line",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", { kind: "next", step: "write" }),
		step("write", { kind: "next", step: "publish" }),
		step("publish"),
	],
});

const fanned = defineWorkflow({
	name: "fanned",
	version: "1",
	initialStep: "list",
	steps: [
		step("list", {
			kind: "fan",
			branch: "write",
			join: "gather",
			onFailure: "failRun",
		}),
		step("write", { kind: "next", step: "check" }),
		step("check"),
		step("gather", { kind: "next", step: "publish" }),
		step("publish"),
	],
});

describe("the progress of a run", () => {
	it("counts a line of steps from none of three to three of three", async () => {
		const { runner, take, run } = createHarness(line);
		await runner.start({ runId: "run", input: {} });
		expect(progressOf(line, await run())).toEqual({
			done: 0,
			expected: 3,
			waitingOn: ["plan"],
		});
		await runner.execute(take("plan"));
		expect(progressOf(line, await run())).toEqual({
			done: 1,
			expected: 3,
			waitingOn: ["write"],
		});
		await runner.execute(take("write"));
		await runner.execute(take("publish"));
		expect(progressOf(line, await run())).toEqual({
			done: 3,
			expected: 3,
			waitingOn: [],
		});
	});

	it("knows a fan's size once its step has run, and counts each branch as it goes", async () => {
		const { runner, take, run } = createHarness(fanned, (context) =>
			context.step === "list" ? ["a", "b", "c"] : {},
		);
		await runner.start({ runId: "run", input: {} });
		// Before the fan runs its size is unknown: the fan, its join and what follows.
		expect(progressOf(fanned, await run()).expected).toBe(3);

		await runner.execute(take("list"));
		// The fan, three branches of two steps, the join and the step after it.
		expect(progressOf(fanned, await run())).toEqual({
			done: 1,
			expected: 9,
			waitingOn: ["write#0", "write#1", "write#2"],
		});

		await runner.execute(take("write#1"));
		await runner.execute(take("check#1"));
		expect(progressOf(fanned, await run())).toEqual({
			done: 3,
			expected: 9,
			waitingOn: ["write#0", "write#2"],
		});
	});

	it("never reports more done than expected, through to the end", async () => {
		const { runner, queue, run } = createHarness(fanned, (context) =>
			context.step === "list" ? ["a", "b", "c", "d"] : {},
		);
		await runner.start({ runId: "run", input: {} });
		for (let job = queue.shift(); job; job = queue.shift()) {
			await runner.execute(job);
			const { done, expected } = progressOf(fanned, await run());
			expect(done).toBeLessThanOrEqual(expected);
		}
		expect(progressOf(fanned, await run())).toEqual({
			done: 11,
			expected: 11,
			waitingOn: [],
		});
	});

	it("expects the longest way while a choice is still to be made, then the way taken", async () => {
		const chosen = defineWorkflow({
			name: "chosen",
			version: "1",
			initialStep: "review",
			steps: [
				step("review", { kind: "choice", steps: ["publish", "revise"] }),
				step("revise", { kind: "next", step: "publish" }),
				step("publish"),
			],
		});
		const { runner, take, run } = createHarness(chosen);
		await runner.start({ runId: "run", input: {} });
		expect(progressOf(chosen, await run()).expected).toBe(3);
		await runner.execute(take("review"));
		expect(progressOf(chosen, await run())).toEqual({
			done: 1,
			expected: 2,
			waitingOn: ["publish"],
		});
	});

	it("waits on nothing while a run is held, and still expects what follows", async () => {
		const { runner, drain, run } = createHarness(line, (context) => {
			if (context.step === "plan") context.hold("needs approval");
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(progressOf(line, await run())).toEqual({
			done: 1,
			expected: 3,
			waitingOn: [],
		});
	});
});
