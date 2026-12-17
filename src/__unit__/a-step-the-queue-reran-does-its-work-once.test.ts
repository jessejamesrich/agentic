/** @format */

/**
 * A step the queue delivers twice does its work once.
 *
 * A worker can die after a step's record is saved and before the queue hears
 * the job finished, so the queue delivers the job again. The record is what
 * stops the repeat. These tests count calls to the handler, since a call is
 * what costs something.
 */

import { describe, expect, it, vi } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { JsonObjectType } from "../index";

const twoSteps = defineWorkflow({
	name: "two-steps",
	version: "1",
	initialStep: "first",
	steps: [step("first", { kind: "next", step: "last" }), step("last")],
});

const workThenLast = defineWorkflow({
	name: "work-then-last",
	version: "1",
	initialStep: "work",
	steps: [step("work", { kind: "next", step: "last" }), step("last")],
});

describe("a step the queue re-ran", () => {
	it("runs its work once and records what it produced", async () => {
		const work = vi.fn(async () => "done");
		const { runner, drain, ledger } = createHarness(twoSteps, work);
		await runner.start({ runId: "run-1", input: {} });
		await drain();

		expect(work).toHaveBeenCalledTimes(2);
		const run = await ledger.loadRun("run-1");
		expect(run?.status).toBe("succeeded");
		expect(Object.keys(run?.records ?? {})).toEqual(["first", "last"]);
	});

	it("does no work the second time the same dispatch arrives", async () => {
		const work = vi.fn(async () => "done");
		const { runner, drain, enqueued } = createHarness(twoSteps, work);
		await runner.start({ runId: "run-2", input: {} });
		await drain();
		const calls = work.mock.calls.length;

		for (const dispatch of enqueued) await runner.execute(dispatch);

		expect(work.mock.calls.length).toBe(calls);
	});

	it("says a step was replayed rather than pretending it ran", async () => {
		const { runner, drain, events } = createHarness(twoSteps);
		await runner.start({ runId: "run-3", input: {} });
		await drain();
		events.length = 0;

		await runner.execute({
			runId: "run-3",
			stepKey: "first",
			pass: "0",
		});

		expect(events.map((event) => event.type)).toEqual(["stepReplayed"]);
	});

	it("fails the run once a step is out of attempts, naming the step", async () => {
		const { runner, drain, ledger } = createHarness(twoSteps, () => {
			throw new Error("the model refused");
		});
		await runner.start({ runId: "run-4", input: {} });
		await drain();

		const run = await ledger.loadRun("run-4");
		expect(run?.status).toBe("failed");
		expect(run?.failure).toEqual({
			stepKey: "first",
			reason: "the model refused",
			recoverable: false,
		});
	});

	it("retries a step that has thrown fewer than maxAttempts times, then carries on", async () => {
		const tries: string[] = [];
		const { runner, drainWithRedelivery, ledger } = createHarness(
			twoSteps,
			(context) => {
				tries.push(context.step);
				if (
					context.step === "first" &&
					tries.filter((one) => one === "first").length < 3
				)
					throw new Error("503 from the provider");
				return "done";
			},
			{ maxAttempts: 3 },
		);
		await runner.start({ runId: "run-7", input: {} });
		await drainWithRedelivery(3);

		const run = await ledger.loadRun("run-7");
		expect(tries.filter((one) => one === "first")).toHaveLength(3);
		expect(run?.status).toBe("succeeded");
		expect(run?.records["first"]?.attempt).toBe(2);
	});

	it("refuses a step whose deadline has passed rather than starting it", async () => {
		const work = vi.fn(async () => "done");
		const { runner, drain, ledger } = createHarness(twoSteps, work);
		await runner.start({
			runId: "run-5",
			input: {},
			deadlineAt: "2000-01-01T00:00:00.000Z",
		});
		await drain();

		expect(work).not.toHaveBeenCalled();
		const run = await ledger.loadRun("run-5");
		expect(run?.failure?.reason).toBe("the deadline passed");
	});

	it("hands a step the run's input", async () => {
		const seen: JsonObjectType[] = [];
		const { runner, drain } = createHarness(twoSteps, ({ input }) => {
			seen.push(input);
			return null;
		});
		await runner.start({ runId: "run-6", input: { topic: "pricing" } });
		await drain();

		expect(seen[0]).toEqual({ topic: "pricing" });
	});
});

describe("a loop step delivered twice on one pass", () => {
	const looping = defineWorkflow({
		name: "looping",
		version: "1",
		initialStep: "judge",
		steps: [
			step("judge", {
				kind: "loop",
				back: "judge",
				maxPasses: 3,
				exit: "done",
			}),
			step("done"),
		],
	});

	it("replays rather than spending another pass", async () => {
		const work = vi.fn(async () => "again");
		const { runner, enqueued, ledger } = createHarness(looping, work);
		await runner.start({ runId: "loop-2", input: {} });
		await runner.execute({
			runId: "loop-2",
			stepKey: "judge",
			pass: "judge=0",
		});
		const after = await ledger.loadRun("loop-2");

		await runner.execute({
			runId: "loop-2",
			stepKey: "judge",
			pass: "judge=0",
		});

		const run = await ledger.loadRun("loop-2");
		expect(run?.internal["loop:judge:passes"]).toBe(
			after?.internal["loop:judge:passes"],
		);
		expect(work).toHaveBeenCalledTimes(1);
		// The start, the first delivery's dispatch of pass one, and the redelivery's
		// dispatch of the same pass, which a queue takes as one job.
		expect(
			enqueued
				.filter((one) => one.stepKey === "judge")
				.map((one) => one.pass),
		).toEqual(["judge=0", "judge=1", "judge=1"]);
	});
});

describe("one decision moves a run once", () => {
	it("answers true to one of two releases that arrive together", async () => {
		const { runner, drain, events, queue } = createHarness(
			workThenLast,
			(context) => {
				if (context.step === "work") context.hold("needs a person");
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const answers = await Promise.all([
			runner.release("run", "first"),
			runner.release("run", "second"),
		]);
		expect(answers.sort()).toEqual([false, true]);
		expect(events.filter((one) => one.type === "runReleased")).toHaveLength(
			1,
		);
		expect(queue).toHaveLength(1);
	});

	it("says a run finished once when its last step is delivered twice at once", async () => {
		const { runner, take, events } = createHarness(workThenLast);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("work"));
		const last = take("last");
		await Promise.all([runner.execute(last), runner.execute(last)]);
		expect(events.filter((one) => one.type === "runFinished")).toHaveLength(
			1,
		);
	});
});
