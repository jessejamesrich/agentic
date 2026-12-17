/** @format */

/**
 * The fan, the join and the loop.
 *
 * The join is the part most easily got wrong. If each branch counts the others
 * to decide whether it is the last, two branches ending together can both
 * decide they are and both enqueue the join. The revision check on every write
 * is what makes exactly one of them right, and one test here ends two branches
 * concurrently to force that race.
 */

import { describe, expect, it, vi } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { WorkflowType } from "../index";

const fanning = (onFailure: "failRun" | "collect"): WorkflowType =>
	defineWorkflow({
		name: "fanning",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", {
				kind: "fan",
				branch: "each",
				join: "gather",
				onFailure,
			}),
			step("each"),
			step("gather"),
		],
	});

const looping = defineWorkflow({
	name: "looping",
	version: "1",
	initialStep: "try",
	steps: [
		step("try", { kind: "loop", back: "try", maxPasses: 3, exit: "done" }),
		step("done"),
	],
});

describe("a fan", () => {
	it("starts one branch per item and joins once every branch has ended", async () => {
		const { runner, drain, enqueued, ledger } = createHarness(
			fanning("failRun"),
			(context) =>
				context.step === "plan" ? ["a", "b", "c"] : "branch done",
		);
		await runner.start({ runId: "fan-1", input: {} });
		await drain();

		const steps = Object.keys((await ledger.loadRun("fan-1"))?.records ?? {});
		expect(steps).toEqual(["plan", "each#0", "each#1", "each#2", "gather"]);
		expect(enqueued.filter((one) => one.stepKey === "gather")).toHaveLength(
			1,
		);
	});

	it("keeps both branches and joins once when they end together", async () => {
		const { runner, take, queue, enqueued, ran, ledger } = createHarness(
			fanning("failRun"),
			(context) => (context.step === "plan" ? ["a", "b"] : "branch done"),
		);
		await runner.start({ runId: "fan-2", input: {} });
		await runner.execute(take("plan"));

		const branches = queue.filter((one) => one.stepKey.startsWith("each#"));
		await Promise.all(branches.map((branch) => runner.execute(branch)));

		expect(enqueued.filter((one) => one.stepKey === "gather")).toHaveLength(
			1,
		);
		const run = await ledger.loadRun("fan-2");
		expect(Object.keys(run?.records ?? {})).toEqual([
			"plan",
			"each#0",
			"each#1",
		]);
		// The write that lost was built again from the saved run, not run again.
		expect(ran.filter((one) => one === "each#0")).toHaveLength(1);
		expect(ran.filter((one) => one === "each#1")).toHaveLength(1);
	});

	it("runs the join with no branches when it fans over nothing", async () => {
		const { runner, drain, ledger } = createHarness(
			fanning("failRun"),
			(context) => (context.step === "plan" ? [] : "branch done"),
		);
		await runner.start({ runId: "fan-3", input: {} });
		await drain();

		const run = await ledger.loadRun("fan-3");
		expect(Object.keys(run?.records ?? {})).toEqual(["plan", "gather"]);
		expect(run?.status).toBe("succeeded");
	});

	it("fails the run on a branch that throws under failRun", async () => {
		const { runner, drain, ledger } = createHarness(
			fanning("failRun"),
			(context) => {
				if (context.step === "plan") return ["a", "b"];
				if (context.step === "each") throw new Error("branch broke");
				return "joined";
			},
		);
		await runner.start({ runId: "fan-4", input: {} });
		await drain();

		const run = await ledger.loadRun("fan-4");
		expect(run?.status).toBe("failed");
		expect(run?.failure?.reason).toBe("branch broke");
	});

	it("carries a failed branch through to the join under collect", async () => {
		const { runner, drain, ledger } = createHarness(
			fanning("collect"),
			(context) => {
				if (context.step === "plan") return ["a"];
				if (context.step === "each") throw new Error("branch broke");
				return "joined";
			},
		);
		await runner.start({ runId: "fan-5", input: {} });
		await drain();

		const run = await ledger.loadRun("fan-5");
		expect(run?.status).toBe("succeeded");
		expect(run?.records["each#0"]?.output).toMatchObject({
			failed: true,
			reason: "branch broke",
		});
	});
});

describe("a loop", () => {
	it("goes round until maxPasses, then takes the exit", async () => {
		const work = vi.fn(async () => "again");
		const { runner, drain, ledger } = createHarness(looping, work);
		await runner.start({ runId: "loop-1", input: {} });
		await drain();

		const run = await ledger.loadRun("loop-1");
		expect(run?.internal["loop:try:passes"]).toBe(3);
		expect(work).toHaveBeenCalledTimes(4);
		expect(run?.status).toBe("succeeded");
	});
});
