/** @format */

/**
 * A run that says `running` with no job anywhere can be put back to work.
 *
 * Saving a run and enqueueing its next job are two operations, and a process
 * can die between them. A redelivery of the step that was saved dispatches what
 * it dispatched before, `requeue` enqueues whatever a run is waiting on, and
 * `resume` restarts a run whose failure is recoverable.
 */

import { describe, expect, it } from "vitest";

import { createLedger, createRunner, defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { DispatchType, RunEventType } from "../index";

const twoSteps = defineWorkflow({
	name: "two-steps",
	version: "1",
	initialStep: "work",
	steps: [step("work", { kind: "next", step: "last" }), step("last")],
});

const fanned = defineWorkflow({
	name: "fanned",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", {
			kind: "fan",
			branch: "each",
			join: "gather",
			onFailure: "failRun",
		}),
		step("each", { kind: "next", step: "polish" }),
		step("polish"),
		step("gather"),
	],
});

describe("a dispatch lost between the write and the enqueue", () => {
	it("is re-derived when the step is delivered again", async () => {
		const ledger = createLedger();
		const enqueued: DispatchType[] = [];
		const events: RunEventType[] = [];
		let dropNext = false;
		const runner = createRunner(twoSteps, {
			...ledger,
			enqueue: async (dispatch) => {
				if (dropNext) {
					dropNext = false;
					throw new Error("redis blinked");
				}
				enqueued.push(dispatch);
			},
			runStep: async () => null,
			onEvent: (event) => events.push(event),
			maxAttempts: 1,
		});
		await runner.start({ runId: "lost-1", input: {} });

		dropNext = true;
		await expect(
			runner.execute({
				runId: "lost-1",
				stepKey: "work",
				pass: "0",
			}),
		).rejects.toThrow("redis blinked");

		const stuck = await ledger.loadRun("lost-1");
		expect(stuck?.currentStep).toBe("last");
		expect(enqueued.filter((one) => one.stepKey === "last")).toHaveLength(0);

		await runner.execute({
			runId: "lost-1",
			stepKey: "work",
			pass: "0",
		});

		expect(enqueued.filter((one) => one.stepKey === "last")).toHaveLength(1);
		expect(events.some((one) => one.type === "stepRequeued")).toBe(true);
	});
});

describe("a run with nothing in flight can be put back to work", () => {
	it("resumes every unfinished branch of an open fan, each where it stopped", async () => {
		let now = new Date("2026-01-01T00:00:00Z");
		const { runner, take, queue, drain, run, ran } = createHarness(
			fanned,
			(context) => (context.step === "plan" ? ["x", "y", "z"] : {}),
			{ now: () => now },
		);
		await runner.start({
			runId: "run",
			input: {},
			deadlineAt: "2026-01-01T00:00:05Z",
		});
		await runner.execute(take("plan"));
		await runner.execute(take("each#0"));
		await runner.execute(take("polish#0"));
		await runner.execute(take("each#1"));
		now = new Date("2026-01-01T00:00:10Z");
		await runner.execute(take("polish#1"));
		expect((await run()).status).toBe("failed");
		queue.length = 0;

		expect(await runner.resume("run")).toBe(true);
		expect((await run()).deadlineAt).toBeNull();
		expect(queue.map((one) => one.stepKey).sort()).toEqual([
			"each#2",
			"polish#1",
		]);
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ran.filter((one) => one.startsWith("each#0"))).toHaveLength(1);
	});

	it("starts the join when the last branch's ending lost its dispatch", async () => {
		const { runner, take, queue, drain, run } = createHarness(
			fanned,
			(context) => (context.step === "plan" ? ["x"] : {}),
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		await runner.execute(take("each#0"));
		const last = take("polish#0");
		await runner.execute(last);
		queue.length = 0;
		await runner.execute(last);
		expect(queue.map((one) => one.stepKey)).toEqual(["gather"]);
		await drain();
		expect((await run()).status).toBe("succeeded");
	});

	it("keeps a deadline that has not passed, and takes a new one", async () => {
		let now = new Date("2026-01-01T00:00:10Z");
		const { runner, take, run } = createHarness(twoSteps, () => ({}), {
			now: () => now,
		});
		await runner.start({
			runId: "run",
			input: {},
			deadlineAt: "2026-01-01T00:00:05Z",
		});
		await runner.execute(take("work"));
		now = new Date("2026-01-01T00:00:11Z");
		await runner.resume("run", { deadlineAt: "2026-01-01T01:00:00Z" });
		expect((await run()).deadlineAt).toBe("2026-01-01T01:00:00Z");
	});

	it("enqueues a started run's first job again when the enqueue was lost", async () => {
		let lose = true;
		const queue: DispatchType[] = [];
		const ledger = createLedger();
		const runner = createRunner(twoSteps, {
			...ledger,
			enqueue: async (dispatch) => {
				if (lose) throw new Error("the queue is down");
				queue.push(dispatch);
			},
			runStep: async () => ({}),
		});
		await expect(runner.start({ runId: "run", input: {} })).rejects.toThrow(
			"the queue is down",
		);
		lose = false;
		expect(await runner.requeue("run")).toBe(1);
		expect(queue).toEqual([{ runId: "run", stepKey: "work", pass: "0" }]);
	});

	it("enqueues a released run's next job again when the enqueue was lost", async () => {
		const { runner, drain, queue, run } = createHarness(
			twoSteps,
			(context) => {
				if (context.step === "work") context.hold("needs a person");
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(await runner.release("run")).toBe(true);
		queue.length = 0;
		expect(await runner.release("run")).toBe(false);
		expect(await runner.requeue("run")).toBe(1);
		await drain();
		expect((await run()).status).toBe("succeeded");
	});

	it("dispatches nothing for a run that is held or finished", async () => {
		const { runner, drain, queue } = createHarness(twoSteps, (context) => {
			if (context.step === "work") context.hold("needs a person");
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(await runner.requeue("run")).toBe(0);
		await runner.release("run");
		await drain();
		expect(await runner.requeue("run")).toBe(0);
		expect(queue).toHaveLength(0);
	});

	it("carries a loop back to itself on when its dispatch was lost", async () => {
		const { runner, take, queue, drain, run } = createHarness(
			defineWorkflow({
				name: "polling",
				version: "1",
				initialStep: "poll",
				steps: [
					step("poll", {
						kind: "loop",
						back: "poll",
						maxPasses: 3,
						exit: "done",
					}),
					step("done"),
				],
			}),
		);
		await runner.start({ runId: "run", input: {} });
		const first = take("poll");
		await runner.execute(first);
		queue.length = 0;
		await runner.execute(first);
		await drain();
		expect((await run()).status).toBe("succeeded");
	});
});

describe("a fan whose dispatches were lost after its record was written", () => {
	const written = defineWorkflow({
		name: "written",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", {
				kind: "fan",
				branch: "write",
				join: "gather",
				onFailure: "failRun",
			}),
			step("write", { kind: "next", step: "check" }),
			step("check", { kind: "end" }, { reads: ["write"] }),
			step("gather", { kind: "end" }, { reads: ["write", "check"] }),
		],
	});

	it("starts its branches again when the fan step is redelivered", async () => {
		const { run, runner, queue, take, ran, drain } = createHarness(
			written,
			(context) => (context.step === "plan" ? ["a", "b"] : context.key),
		);
		await runner.start({ runId: "run", input: {} });
		const plan = take("plan");
		await runner.execute(plan);
		queue.length = 0;
		await runner.execute(plan);
		expect(queue.map((one) => one.stepKey)).toEqual(["write#0", "write#1"]);
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ran.filter((one) => one.startsWith("plan"))).toHaveLength(1);
	});

	it("does not start them again once the run has moved past the fan", async () => {
		const { runner, queue, enqueued, drain } = createHarness(
			written,
			(context) => (context.step === "plan" ? ["a"] : context.key),
		);
		await runner.start({ runId: "run", input: {} });
		const plan = enqueued[0];
		await drain();
		if (plan) await runner.execute(plan);
		expect(queue).toEqual([]);
	});
});

describe("a failed run", () => {
	it("can be resumed when its failure says it may be", async () => {
		const { runner, enqueued, ledger } = createHarness(
			twoSteps,
			() => "done",
		);
		await runner.start({ runId: "res-1", input: {} });
		await runner.cancel("res-1", "stopped by hand");
		expect(await runner.resume("res-1")).toBe(false);

		await runner.start({
			runId: "res-2",
			input: {},
			deadlineAt: "2000-01-01T00:00:00.000Z",
		});
		for (const next of enqueued.filter((one) => one.runId === "res-2"))
			await runner.execute(next);
		expect((await ledger.loadRun("res-2"))?.failure?.recoverable).toBe(true);
		expect(await runner.resume("res-2")).toBe(true);
		expect((await ledger.loadRun("res-2"))?.status).toBe("running");
	});

	it("cannot be resumed when a step ran out of attempts", async () => {
		const { runner, drain, ledger } = createHarness(twoSteps, () => {
			throw new Error("out of attempts");
		});
		await runner.start({ runId: "res-3", input: {} });
		await drain();

		expect((await ledger.loadRun("res-3"))?.failure?.recoverable).toBe(false);
		expect(await runner.resume("res-3")).toBe(false);
	});
});
