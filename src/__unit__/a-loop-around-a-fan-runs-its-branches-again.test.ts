/** @format */

/**
 * A loop that goes back to a fan. Each pass starts the fan's branches again,
 * and a loop inside a branch gets its full count of passes on each of them.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

describe("a loop that contains a fan", () => {
	const nested = defineWorkflow({
		name: "nested",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", {
				kind: "fan",
				branch: "each",
				join: "gather",
				onFailure: "failRun",
			}),
			step("each"),
			step("gather", {
				kind: "loop",
				back: "plan",
				maxPasses: 2,
				exit: "done",
			}),
			step("done"),
		],
	});

	it("runs its branches again on the second pass and still finishes", async () => {
		const { runner, drain, ledger, ran } = createHarness(nested, (context) =>
			context.step === "plan" ? ["a", "b"] : null,
		);
		await runner.start({ runId: "nest-1", input: {} });
		await drain();

		const run = await ledger.loadRun("nest-1");
		expect(run?.status).toBe("succeeded");
		expect(ran.filter((one) => one.startsWith("each#"))).toHaveLength(4);
		expect(Object.keys(run?.records ?? {})).toContain("each#0@gather=1");
	});
});

describe("a loop around a fan whose branches loop", () => {
	const loops = defineWorkflow({
		name: "loops",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", {
				kind: "fan",
				branch: "write",
				join: "review",
				onFailure: "failRun",
			}),
			step("write", { kind: "next", step: "polish" }),
			step("polish", {
				kind: "loop",
				back: "write",
				maxPasses: 2,
				exit: "kept",
			}),
			step("kept"),
			step("review", {
				kind: "loop",
				back: "plan",
				maxPasses: 2,
				exit: "finish",
			}),
			step("finish"),
		],
	});

	it("gives every branch its full count again on the outer loop's next pass", async () => {
		const { ledger, runner, ranOnPass, drain } = createHarness(
			loops,
			(context) => (context.step === "plan" ? ["a", "b"] : null),
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await ledger.loadRun("run"))?.status).toBe("succeeded");
		// Two outer passes, two branches, two inner passes each.
		expect(ranOnPass.filter((one) => one.startsWith("write#"))).toHaveLength(
			8,
		);
		expect(ranOnPass).toContain("write#1@polish=1,review=1");
		expect(ranOnPass).toContain("write#0@polish=0,review=1");
	});
});
