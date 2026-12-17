/** @format */

/**
 * A run that has succeeded or been cancelled is not moved by work that was
 * already under way when it finished.
 */

import { describe, expect, it } from "vitest";

import { createRunner, defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

const twoSteps = defineWorkflow({
	name: "two-steps",
	version: "1",
	initialStep: "work",
	steps: [step("work", { kind: "next", step: "last" }), step("last")],
});

describe("a run that already settled", () => {
	it("is not reopened by a late failure", async () => {
		const single = defineWorkflow({
			name: "single",
			version: "1",
			initialStep: "only",
			steps: [step("only")],
		});
		const { runner, take, ledger } = createHarness(single, () => "done");
		await runner.start({ runId: "late-1", input: {} });
		const only = take("only");
		await runner.execute(only);
		expect((await ledger.loadRun("late-1"))?.status).toBe("succeeded");

		const slow = createRunner(single, {
			...ledger,
			enqueue: async () => {},
			runStep: async () => {
				throw new Error("the model timed out");
			},
			maxAttempts: 1,
		});
		await slow.execute(only);

		const run = await ledger.loadRun("late-1");
		expect(run?.status).toBe("succeeded");
		expect(run?.failure).toBeNull();
	});
});

describe("a cancel is not undone by work already under way", () => {
	it("stays cancelled when the last step finishes after it", async () => {
		let cancel = async (): Promise<void> => {};
		const { runner, drain, run } = createHarness(
			twoSteps,
			async (context) => {
				if (context.step === "last") await cancel();
				return {};
			},
		);
		cancel = () => runner.cancel("run", "stopped by hand");
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("cancelled");
		expect(after.records["last"]).toBeUndefined();
	});

	it("stays cancelled when the step asks to hold", async () => {
		let cancel = async (): Promise<void> => {};
		const { runner, drain, run } = createHarness(
			twoSteps,
			async (context) => {
				if (context.step === "work") {
					await cancel();
					context.hold("needs a person");
				}
				return {};
			},
		);
		cancel = () => runner.cancel("run", "stopped by hand");
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("cancelled");
		expect(await runner.release("run")).toBe(false);
	});
});
