/** @format */

/**
 * A step is told the workflow its run follows. A parent and the child it starts
 * may each declare a step of the same name, and one handler serves both, so the
 * name alone cannot say whose step is running.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { JsonValueType, StepContextType } from "../index";

const drafting = defineWorkflow({
	name: "drafting",
	version: "1",
	initialStep: "write",
	steps: [step("write", { kind: "next", step: "check" }), step("check")],
});

const publishing = defineWorkflow({
	name: "publishing",
	version: "1",
	initialStep: "draft",
	steps: [
		step("draft", { kind: "next", step: "check" }, { workflow: "drafting" }),
		step("check", { kind: "end" }),
	],
});

describe("a step's workflow", () => {
	it("is the child's for a step of the child, and the parent's for a step of the same name in the parent", async () => {
		const seen: { runId: string; step: string; workflow: string }[] = [];
		const { runner, drainWithRedelivery } = createHarness(
			[publishing, drafting],
			(context: StepContextType): JsonValueType => {
				seen.push({
					runId: context.runId,
					step: context.step,
					workflow: context.workflow,
				});
				return {};
			},
		);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drainWithRedelivery(5);

		expect(seen.filter((one) => one.step === "check")).toEqual([
			{ runId: "run/draft", step: "check", workflow: "drafting" },
			{ runId: "run", step: "check", workflow: "publishing" },
		]);
		expect(seen.find((one) => one.step === "draft")?.workflow).toBe(
			"publishing",
		);
	});
});
