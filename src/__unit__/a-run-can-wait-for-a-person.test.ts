/** @format */

/**
 * A step that waits for a decision nobody in the process can make.
 *
 * The step decides whether to hold, and the engine only has to be told. A held
 * run is neither failed nor finished: it has a record for the step that held,
 * no job in flight, and `release` as its one way on.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { JsonValueType } from "../index";

const gated = defineWorkflow({
	name: "gated",
	version: "1",
	initialStep: "propose",
	steps: [step("propose", { kind: "next", step: "apply" }), step("apply")],
});

/** A harness whose `propose` step holds unless `approved` is true. */
const proposing = (approved: boolean) =>
	createHarness(gated, (context): JsonValueType => {
		if (context.step === "apply") return { applied: true };
		if (!approved) context.hold("a person approves this one");
		return { proposed: true };
	});

describe("a step that holds", () => {
	it("records its work, stops the run, and queues nothing", async () => {
		const { runner, take, queue, ran, ledger } = proposing(false);
		await runner.start({ runId: "held-1", input: {} });
		await runner.execute(take("propose"));

		const run = await ledger.loadRun("held-1");
		expect(run?.status).toBe("held");
		expect(run?.records["propose"]?.output).toEqual({ proposed: true });
		expect(queue).toHaveLength(0);
		expect(ran).toEqual(["propose"]);
	});

	it("says why, and which step is waiting", async () => {
		const { runner, take, ledger } = proposing(false);
		await runner.start({ runId: "held-2", input: {} });
		await runner.execute(take("propose"));
		const run = await ledger.loadRun("held-2");
		expect(run?.hold).toEqual({
			stepKey: "propose",
			pass: "0",
			reason: "a person approves this one",
			chosen: null,
		});
	});

	it("does not hold when the step does not ask", async () => {
		const { runner, drain, ran, ledger } = proposing(true);
		await runner.start({ runId: "open-1", input: {} });
		await drain();
		const run = await ledger.loadRun("open-1");
		expect(run?.status).toBe("succeeded");
		expect(ran).toEqual(["propose", "apply"]);
	});
});

describe("release", () => {
	const held = async () => {
		const harness = proposing(false);
		await harness.runner.start({ runId: "release-1", input: {} });
		await harness.runner.execute(harness.take("propose"));
		return harness;
	};

	it("moves the run on without running the held step again", async () => {
		const { ledger, drain, ran, runner } = await held();
		expect(
			await runner.release("release-1", { approvedBy: "an editor" }),
		).toBe(true);
		await drain();
		const run = await ledger.loadRun("release-1");
		expect(run?.status).toBe("succeeded");
		expect(ran).toEqual(["propose", "apply"]);
		expect(run?.records["propose"]?.decision).toEqual({
			approvedBy: "an editor",
		});
	});

	it("answers false the second time, so one approval advances once", async () => {
		const { enqueued, runner } = await held();
		expect(await runner.release("release-1")).toBe(true);
		expect(await runner.release("release-1")).toBe(false);
		expect(enqueued.filter((one) => one.stepKey === "apply")).toHaveLength(1);
	});

	it("answers false for a run that is not held", async () => {
		const { runner } = proposing(true);
		await runner.start({ runId: "running-1", input: {} });
		expect(await runner.release("running-1")).toBe(false);
	});
});

describe("a job delivered for a held run", () => {
	it("does not run the step again", async () => {
		const { runner, take, ran, ledger } = proposing(false);
		await runner.start({ runId: "redeliver-1", input: {} });
		const propose = take("propose");
		await runner.execute(propose);
		await runner.execute(propose);
		expect(ran).toEqual(["propose"]);
		expect((await ledger.loadRun("redeliver-1"))?.status).toBe("held");
	});
});

describe("a hold on the last step", () => {
	it("finishes the run on release rather than dispatching nothing", async () => {
		const workflow = defineWorkflow({
			name: "last-step-holds",
			version: "1",
			initialStep: "publish",
			steps: [step("publish")],
		});
		const { runner, take, ledger } = createHarness(workflow, (context) => {
			context.hold("publishing waits for a person");
			return { ready: true };
		});
		await runner.start({ runId: "last-1", input: {} });
		await runner.execute(take("publish"));
		expect((await ledger.loadRun("last-1"))?.status).toBe("held");
		expect(await runner.release("last-1", "accepted")).toBe(true);
		expect((await ledger.loadRun("last-1"))?.status).toBe("succeeded");
	});
});
