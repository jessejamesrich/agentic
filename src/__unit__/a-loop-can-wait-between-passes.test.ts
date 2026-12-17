/** @format */

/**
 * A loop that declares `waitMs` asks the queue to hold each pass after the
 * first, and a step inside a loop is told which pass it is on.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

const polling = defineWorkflow({
	name: "polling",
	version: "1",
	initialStep: "check",
	steps: [
		step("check", { kind: "choice", steps: ["again", "ready"] }),
		step("again", {
			kind: "loop",
			back: "check",
			maxPasses: 4,
			exit: "gaveUp",
			waitMs: 5000,
		}),
		step("ready"),
		step("gaveUp", { kind: "fail", reason: "never became ready" }),
	],
});

describe("a loop that declares waitMs", () => {
	it("asks for the wait on each dispatch that goes round, and on no other", async () => {
		const { runner, drain, enqueued, run } = createHarness(
			polling,
			(context) => {
				if (context.step === "check" && context.loops["again"]?.pass === 2)
					context.choose("ready");
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(
			enqueued.map((dispatch) => [dispatch.stepKey, dispatch.delayMs]),
		).toEqual([
			["check", undefined],
			["again", undefined],
			["check", 5000],
			["again", undefined],
			["check", 5000],
			["ready", undefined],
		]);
	});

	it("does not wait before the exit, and the exit can fail the run", async () => {
		const { runner, drain, enqueued, run } = createHarness(polling);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("failed");
		expect(after.failure?.reason).toBe("never became ready");
		expect(enqueued.at(-1)).toEqual({
			runId: "run",
			stepKey: "gaveUp",
			pass: "0",
		});
	});

	it("refuses a negative wait", () => {
		expect(() =>
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "a",
				steps: [
					step("a", {
						kind: "loop",
						back: "a",
						maxPasses: 2,
						exit: "b",
						waitMs: -1,
					}),
					step("b"),
				],
			}),
		).toThrow("waits a negative time between passes");
	});
});

describe("a step inside a loop", () => {
	it("is told the pass it is on and the loop's maxPasses", async () => {
		const seen: unknown[] = [];
		const { runner, drain } = createHarness(polling, (context) => {
			if (context.step === "check") seen.push(context.loops);
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(seen).toEqual([
			{ again: { pass: 0, maxPasses: 4 } },
			{ again: { pass: 1, maxPasses: 4 } },
			{ again: { pass: 2, maxPasses: 4 } },
			{ again: { pass: 3, maxPasses: 4 } },
		]);
	});

	it("is told nothing outside every loop", async () => {
		const seen: unknown[] = [];
		const { runner, drain } = createHarness(polling, (context) => {
			if (context.step === "check") context.choose("ready");
			if (context.step === "ready") seen.push(context.loops);
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(seen).toEqual([{}]);
	});
});
