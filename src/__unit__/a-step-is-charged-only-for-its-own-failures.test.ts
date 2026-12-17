/** @format */

/**
 * An attempt is spent when the step itself throws. A delivery lost for any
 * other reason, such as a write that would not settle, costs the step nothing.
 */

import { describe, expect, it } from "vitest";

import { createLedger, createRunner, defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { DispatchType, JsonValueType } from "../index";

const twoSteps = defineWorkflow({
	name: "two-steps",
	version: "1",
	initialStep: "work",
	steps: [step("work", { kind: "next", step: "last" }), step("last")],
});

describe("a step is charged only for its own failures", () => {
	it("keeps every try when deliveries are lost to writes that gave up", async () => {
		const ledger = createLedger();
		const queue: DispatchType[] = [];
		let refuse = 2;
		let calls = 0;
		const runner = createRunner(twoSteps, {
			...ledger,
			saveRun: async (run, expected) => {
				if (run.records["work"] && refuse > 0) {
					refuse -= 1;
					return false;
				}
				return ledger.saveRun(run, expected);
			},
			enqueue: async (dispatch) => {
				queue.push(dispatch);
			},
			runStep: async ({ step: name, attempt }): Promise<JsonValueType> => {
				if (name !== "work") return {};
				calls += 1;
				if (calls === 3) throw new Error("the provider timed out");
				return { attempt };
			},
			maxAttempts: 2,
			maxWriteAttempts: 1,
		});
		await runner.start({ runId: "run", input: {} });
		const work = queue.shift() as DispatchType;
		// Two deliveries whose write gave up, one that threw, one that landed.
		await expect(runner.execute(work)).rejects.toThrow("would not settle");
		await expect(runner.execute(work)).rejects.toThrow("would not settle");
		await expect(runner.execute(work)).rejects.toThrow("timed out");
		await runner.execute(work);
		const run = await ledger.loadRun("run");
		expect(run?.status).toBe("running");
		expect(run?.records["work"]).toMatchObject({
			attempt: 1,
			output: { attempt: 1 },
		});
	});

	it("fails the run when the step itself has thrown maxAttempts times", async () => {
		const { runner, take, run } = createHarness(
			twoSteps,
			() => {
				throw new Error("the provider timed out");
			},
			{ maxAttempts: 3 },
		);
		await runner.start({ runId: "run", input: {} });
		const work = take("work");
		await expect(runner.execute(work)).rejects.toThrow("timed out");
		await expect(runner.execute(work)).rejects.toThrow("timed out");
		expect((await run()).status).toBe("running");
		await runner.execute(work);
		const after = await run();
		expect(after.status).toBe("failed");
		expect(after.internal["tries:work"]).toBe(2);
	});
});
