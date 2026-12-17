/** @format */

/**
 * A step whose flow is `fail` ends the run as failed, or its branch when it is
 * inside one.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

const reviewed = defineWorkflow({
	name: "reviewed",
	version: "1",
	initialStep: "review",
	steps: [
		step("review", { kind: "choice", steps: ["publish", "rejected"] }),
		step("publish"),
		step("rejected", { kind: "fail", reason: "the review did not pass" }),
	],
});

const fanned = (onFailure: "failRun" | "collect") =>
	defineWorkflow({
		name: "fanned",
		version: "1",
		initialStep: "list",
		steps: [
			step("list", {
				kind: "fan",
				branch: "check",
				join: "gather",
				onFailure,
			}),
			step("check", { kind: "choice", steps: ["kept", "dropped"] }),
			step("kept"),
			step("dropped", { kind: "fail", reason: "not worth keeping" }),
			step("gather"),
		],
	});

const droppingTheSecond = (context: { step: string; branch: unknown }) => {
	if (context.step === "list") return ["a", "b", "c"];
	return {};
};

describe("a step whose flow is fail", () => {
	it("ends the run as failed with its reason, after doing its work", async () => {
		const { runner, drain, run, ran, events } = createHarness(
			reviewed,
			(context) => {
				if (context.step === "review") context.choose("rejected");
				return { seen: true };
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("failed");
		expect(after.failure).toEqual({
			stepKey: "rejected",
			reason: "the review did not pass",
			recoverable: false,
		});
		expect(after.records["rejected"]?.output).toEqual({ seen: true });
		expect(ran).toEqual(["review", "rejected"]);
		expect(events.map((event) => event.type)).toContain("runFailed");
	});

	it("fails the run from inside a branch of a fan that fails the run", async () => {
		const { runner, drain, run } = createHarness(
			fanned("failRun"),
			(context) => {
				if (context.step === "check" && context.branch?.index === 1)
					context.choose("dropped");
				return droppingTheSecond(context);
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("failed");
		expect(after.failure?.stepKey).toBe("dropped#1");
		expect(after.records["gather"]).toBeUndefined();
	});

	it("ends only its branch in a fan that collects, and the join still runs", async () => {
		const { runner, drain, run } = createHarness(
			fanned("collect"),
			(context) => {
				if (context.step === "check" && context.branch?.index === 1)
					context.choose("dropped");
				return droppingTheSecond(context);
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("succeeded");
		expect(after.records["dropped#1"]?.output).toMatchObject({
			failed: true,
			reason: "not worth keeping",
		});
		expect(after.records["gather"]).toBeDefined();
	});
});
