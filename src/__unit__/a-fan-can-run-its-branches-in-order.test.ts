/** @format */

/**
 * A fan that declares `inOrder` starts each branch when the one before has
 * ended, and hands a branch how the previous one ended.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { JsonValueType } from "../index";

const scheduling = (onFailure: "failRun" | "collect") =>
	defineWorkflow({
		name: "scheduling",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", {
				kind: "fan",
				branch: "delay",
				join: "gather",
				onFailure,
				inOrder: true,
			}),
			step("delay", { kind: "next", step: "place" }),
			step("place"),
			step("gather"),
		],
	});

/** Each send lands its own hours after the one before it. */
const placing = (context: {
	step: string;
	branch: {
		item: JsonValueType;
		previous: { output: JsonValueType } | null;
	} | null;
}): JsonValueType => {
	if (context.step === "plan") return [0, 48, 72];
	if (context.step !== "place") return {};
	const before = context.branch?.previous?.output;
	const landed =
		before !== null &&
		before !== undefined &&
		typeof before === "object" &&
		!Array.isArray(before) &&
		typeof before["at"] === "number"
			? before["at"]
			: 0;
	return { at: landed + Number(context.branch?.item ?? 0) };
};

describe("a fan that runs in order", () => {
	it("starts one branch at a time, each after the one before has ended", async () => {
		const { runner, queue, ran, run } = createHarness(
			scheduling("failRun"),
			placing,
		);
		await runner.start({ runId: "run", input: {} });
		const waiting: string[][] = [];
		for (let job = queue.shift(); job; job = queue.shift()) {
			await runner.execute(job);
			waiting.push(queue.map((next) => next.stepKey));
		}
		expect(waiting.every((keys) => keys.length <= 1)).toBe(true);
		expect(ran).toEqual([
			"plan",
			"delay#0",
			"place#0",
			"delay#1",
			"place#1",
			"delay#2",
			"place#2",
			"gather",
		]);
		expect((await run()).status).toBe("succeeded");
	});

	it("hands each branch how the one before it ended", async () => {
		const { runner, drain, run } = createHarness(
			scheduling("failRun"),
			placing,
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.records["place#0"]?.output).toEqual({ at: 0 });
		expect(after.records["place#1"]?.output).toEqual({ at: 48 });
		expect(after.records["place#2"]?.output).toEqual({ at: 120 });
	});

	it("stops at the first branch that fails when the fan fails the run", async () => {
		const { runner, drain, run, ran } = createHarness(
			scheduling("failRun"),
			(context) => {
				if (context.step === "delay" && context.branch?.index === 1)
					throw new Error("no markup came back");
				return placing(context);
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("failed");
		expect(ran).not.toContain("delay#2");
	});

	it("carries on past a branch that fails when the fan collects, and tells the next one", async () => {
		const seen: unknown[] = [];
		const { runner, drain, run } = createHarness(
			scheduling("collect"),
			(context) => {
				if (context.step === "delay" && context.branch?.index === 1)
					throw new Error("no markup came back");
				if (context.step === "delay" && context.branch?.index === 2)
					seen.push(context.branch.previous?.failed);
				return placing(context);
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(seen).toEqual([true]);
	});

	it("picks up where it stopped when the next branch's dispatch was lost", async () => {
		const { runner, take, queue, drain, run } = createHarness(
			scheduling("failRun"),
			placing,
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		await runner.execute(take("delay#0"));
		await runner.execute(take("place#0"));
		queue.length = 0;
		expect(await runner.requeue("run")).toBe(1);
		expect(queue.map((job) => job.stepKey)).toEqual(["delay#1"]);
		await drain();
		expect((await run()).status).toBe("succeeded");
	});
});
