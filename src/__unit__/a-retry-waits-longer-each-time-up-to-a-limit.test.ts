/** @format */

/**
 * The wait between attempts, and what the waits add up to.
 *
 * `maxAttempts` says how many tries a step gets. It says nothing about how
 * long those tries span, and the span is what decides whether a run outlives
 * an outage. These assert each wait, the limit `maxDelayMs` puts on it, and
 * the span.
 */

import { describe, expect, it } from "vitest";

import {
	createLedger,
	createRunner,
	defineWorkflow,
	retryDelayMs,
	retrySpanMs,
	WorkflowDefinitionError,
} from "../index";
import { step } from "./harness";

import type { RetryType } from "../index";

const oneStep = (retry?: RetryType) =>
	defineWorkflow({
		name: "one-step",
		version: "1",
		initialStep: "work",
		steps: [
			step(
				"work",
				{ kind: "end" },
				{ maxAttempts: 6, ...(retry ? { retry } : {}) },
			),
		],
	});

describe("the wait between attempts", () => {
	it("waits for nothing before the first try", () => {
		expect(retryDelayMs({ delayMs: 2000 }, 0)).toBe(0);
	});

	it("doubles with each attempt when no maxDelayMs is set", () => {
		const retry = { delayMs: 2000 };
		expect([1, 2, 3, 4, 5].map((n) => retryDelayMs(retry, n))).toEqual([
			2000, 4000, 8000, 16_000, 32_000,
		]);
	});

	it("holds at maxDelayMs instead of doubling past it", () => {
		const retry = { delayMs: 2000, maxDelayMs: 8000 };
		expect([1, 2, 3, 4, 5].map((n) => retryDelayMs(retry, n))).toEqual([
			2000, 4000, 8000, 8000, 8000,
		]);
	});

	it("adds up to the span maxAttempts buys", () => {
		expect(retrySpanMs({ delayMs: 200 }, 3)).toBe(600);
		expect(retrySpanMs({ delayMs: 2000 }, 6)).toBe(62_000);
		// With maxDelayMs the same six attempts span 2 + 4 + 8 + 8 + 8 seconds,
		// and without it 2 + 4 + 8 + 16 + 32.
		expect(retrySpanMs({ delayMs: 2000, maxDelayMs: 8000 }, 6)).toBe(30_000);
	});

	it("spans nothing when a step gets one attempt", () => {
		expect(retrySpanMs({ delayMs: 2000 }, 1)).toBe(0);
	});
});

describe("a runner asked about a step", () => {
	const options = {
		...createLedger(),
		enqueue: async () => {},
		runStep: async () => null,
	};

	it("answers from the step's own retry", () => {
		const runner = createRunner(
			oneStep({ delayMs: 1000, maxDelayMs: 4000 }),
			{
				...options,
				retry: { delayMs: 50 },
			},
		);
		expect(runner.retryDelayMs("work", 3)).toBe(4000);
		// 1 + 2 + 4 + 4 + 4 seconds across this step's six attempts.
		expect(runner.retrySpanMs("work")).toBe(15_000);
	});

	it("falls back to the runner's default", () => {
		const runner = createRunner(oneStep(), {
			...options,
			retry: { delayMs: 500 },
		});
		expect(runner.retryDelayMs("work", 2)).toBe(1000);
	});

	it("waits for nothing when neither declares a retry", () => {
		const runner = createRunner(oneStep(), options);
		expect(runner.retryDelayMs("work", 4)).toBe(0);
		expect(runner.retrySpanMs("work")).toBe(0);
	});

	it("answers for a step inside a branch, asked about by its step key", () => {
		const workflow = defineWorkflow({
			name: "fanning",
			version: "1",
			initialStep: "plan",
			steps: [
				step("plan", {
					kind: "fan",
					branch: "each",
					join: "gather",
					onFailure: "failRun",
				}),
				step("each", { kind: "end" }, { retry: { delayMs: 3000 } }),
				step("gather"),
			],
		});
		const runner = createRunner(workflow, options);
		expect(runner.retryDelayMs("each#2", 2)).toBe(6000);
	});
});

describe("defineWorkflow", () => {
	it("refuses a maxDelayMs below the first wait", () => {
		expect(() => oneStep({ delayMs: 5000, maxDelayMs: 1000 })).toThrow(
			WorkflowDefinitionError,
		);
	});

	it("refuses a negative wait", () => {
		expect(() => oneStep({ delayMs: -1 })).toThrow(WorkflowDefinitionError);
	});

	it("accepts a maxDelayMs equal to the first wait", () => {
		expect(() => oneStep({ delayMs: 1000, maxDelayMs: 1000 })).not.toThrow();
	});
});
