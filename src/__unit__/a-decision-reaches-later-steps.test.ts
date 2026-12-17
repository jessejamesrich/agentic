/** @format */

/**
 * What `release` was given is kept on the record of the step that held, and a
 * later step that names that step in `reads` finds it in `context.decisions`.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { JsonValueType, StepContextType, WorkflowType } from "../index";

describe("what a person decided reaches the steps after it", () => {
	const gated = (reads: string[]): WorkflowType =>
		defineWorkflow({
			name: "gated",
			version: "1",
			initialStep: "propose",
			steps: [
				step("propose", { kind: "next", step: "apply" }),
				step("apply", { kind: "end" }, { reads }),
			],
		});

	const proposing = (seen: JsonValueType[]) => (context: StepContextType) => {
		if (context.step === "propose") context.hold("needs a person");
		else seen.push(context.decisions["propose"] ?? "nothing handed");
		return {};
	};

	it("hands the decision to a step that reads the step that held", async () => {
		const seen: JsonValueType[] = [];
		const { runner, drain, run } = createHarness(
			gated(["propose"]),
			proposing(seen),
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		await runner.release("run", { approved: false, note: "too long" });
		await drain();
		expect(seen).toEqual([{ approved: false, note: "too long" }]);
		expect((await run()).status).toBe("succeeded");
	});

	it("fails a step that reaches for a decision it did not declare", async () => {
		const { runner, drain, run } = createHarness(gated([]), proposing([]));
		await runner.start({ runId: "run", input: {} });
		await drain();
		await runner.release("run", "approved");
		await drain();
		const after = await run();
		expect(after.status).toBe("failed");
		expect(after.failure?.reason).toContain(
			"read propose, which it does not declare",
		);
	});

	it("keeps one decision for each pass of a step that holds inside a loop", async () => {
		const seen: JsonValueType[] = [];
		const { runner, drain, run } = createHarness(
			defineWorkflow({
				name: "gated-twice",
				version: "1",
				initialStep: "propose",
				steps: [
					step("propose", { kind: "next", step: "again" }),
					step("again", {
						kind: "loop",
						back: "propose",
						maxPasses: 2,
						exit: "done",
					}),
					step("done", { kind: "end" }, { reads: ["propose"] }),
				],
			}),
			(context) => {
				if (context.step === "propose") context.hold("needs a person");
				if (context.step === "done") seen.push(context.decisions);
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		await runner.release("run", "first");
		await drain();
		await runner.release("run", "second");
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(seen).toEqual([
			{ "propose@again=0": "first", "propose@again=1": "second" },
		]);
	});
});
