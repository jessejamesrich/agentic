/** @format */

/**
 * A HOLD NAMES WHAT A PERSON DECIDES. A host showing a held run can then point
 * the person at that one thing, a plan by its id say, instead of at the run.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { StepContextType, WorkflowType } from "../index";

const gated: WorkflowType = defineWorkflow({
	name: "gated",
	version: "1",
	initialStep: "propose",
	steps: [
		step("propose", { kind: "next", step: "apply" }),
		step("apply", { kind: "end" }),
	],
});

describe("a held run", () => {
	it("keeps the subject its step named, and drops it on release", async () => {
		const { runner, drain, run } = createHarness(
			gated,
			(context: StepContextType) => {
				if (context.step === "propose")
					context.hold("a person reviews the plan", {
						type: "plan",
						id: "plan-1",
					});
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const held = await run();
		expect(held.status).toBe("held");
		expect(held.hold).toMatchObject({
			stepKey: "propose",
			reason: "a person reviews the plan",
			subject: { type: "plan", id: "plan-1" },
		});
		await runner.release("run", { approved: true });
		await drain();
		const after = await run();
		expect(after.status).toBe("succeeded");
		expect(after.hold).toBeNull();
	});

	it("names no subject when its step named none", async () => {
		const { runner, drain, run } = createHarness(
			gated,
			(context: StepContextType) => {
				if (context.step === "propose") context.hold("needs a person");
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const held = await run();
		expect(held.hold?.reason).toBe("needs a person");
		expect(held.hold && "subject" in held.hold).toBe(false);
	});
});
